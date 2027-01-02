import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { constants, DatabaseSync, type SQLInputValue } from "node:sqlite";

import {
  baseType,
  isPageKey,
  PAGE_MARK,
  parseStorageRef,
  RowDigest,
  typeName,
  withColumns,
} from "@puppi/adapter-storage";
import {
  type Column,
  type Destination,
  read,
  type Row,
  type Rows,
  write,
  type WriteOptions,
  type WriteResult,
} from "@puppi/sdk";

export { default } from "./define.js";

function quote(name: string): string {
  if (name.includes("\0")) throw new Error("SQLite identifiers cannot contain NUL");
  return `"${name.replaceAll('"', '""')}"`;
}

function columnType(column: Column): string {
  const type = baseType(column.type);

  switch (type) {
    case "integer":
      return "INTEGER";
    case "float":
      return "REAL";
    case "boolean":
      return "BOOLEAN";
    // TEXT affinity keeps JSON numbers and quoted strings distinct until read.
    case "json":
      return "JSON TEXT";
    // SQLite has no exact type for these. The name keeps the type for a read,
    // and TEXT affinity keeps every digit.
    case "decimal":
    case "timestamptz":
    case "timestamp":
    case "date":
    case "uuid":
      // SQLite takes a size only at the end of a type: `DECIMAL TEXT(12,2)`.
      return typeName(column).toUpperCase().replace(/^\w+/, "$& TEXT");
    default:
      return "TEXT";
  }
}

function parameter(value: unknown): SQLInputValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "number" || typeof value === "string" || typeof value === "bigint")
    return value;
  if (value instanceof Uint8Array) return value;
  throw new TypeError("Expected a SQLite scalar or byte array");
}

const reads = new Set([
  constants.SQLITE_SELECT,
  constants.SQLITE_READ,
  constants.SQLITE_FUNCTION,
  constants.SQLITE_RECURSIVE,
]);

export class Client implements Destination {
  private readonly db: DatabaseSync;
  private readonly prefix: string;

  constructor(config: Record<string, unknown>, _secrets: Record<string, string> = {}) {
    const { root, prefix } = config;
    if (typeof root !== "string" || !root) throw new Error('sqlite needs a directory in "root"');
    if (
      typeof prefix !== "string" ||
      !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(prefix) ||
      /^(main|temp)$/i.test(prefix)
    ) {
      throw new Error('Set "prefix" to the environment storage prefix');
    }
    this.prefix = prefix;
    mkdirSync(root, { recursive: true });
    this.db = new DatabaseSync(":memory:", { timeout: 5000 });
    // ctx.input() returns prefix.table even in a fresh worker process.
    try {
      this.db
        .prepare(`ATTACH DATABASE ? AS ${quote(prefix)}`)
        .run(resolve(root, `${prefix}.sqlite`));
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private table(ref: string): string {
    const { prefix, name } = parseStorageRef(ref);
    if (prefix !== this.prefix) throw new Error(`${ref} is outside SQLite prefix ${this.prefix}`);
    return `${quote(prefix)}.${quote(name)}`;
  }

  @write
  async write(
    storageRef: string,
    rows: Row[] | AsyncIterable<Row[]>,
    options: WriteOptions = {},
  ): Promise<WriteResult> {
    const target = this.table(storageRef);
    const digest = new RowDigest(options.columns);
    if (Array.isArray(rows)) {
      digest.add(rows);
      this.replace(target, digest, rows);
    } else {
      // Stage one-shot streams before taking the write lock. Later batches can add columns.
      const staging = new DatabaseSync("");
      try {
        staging.exec("CREATE TEMP TABLE batches (body TEXT)");
        const add = staging.prepare("INSERT INTO batches VALUES (?)");
        for await (const batch of rows) {
          digest.add(batch);
          add.run(JSON.stringify(batch));
        }
        function* replay() {
          for (const { body } of staging
            .prepare("SELECT body FROM batches ORDER BY rowid")
            .iterate()) {
            yield* JSON.parse(String(body)) as Row[];
          }
        }
        this.replace(target, digest, replay());
      } finally {
        staging.close();
      }
    }
    return {
      storage_ref: storageRef,
      observed_schema: digest.schema(),
      stats: { row_count: digest.count, bytes: null, content_hash: digest.hash() },
    };
  }

  private replace(target: string, digest: RowDigest, rows: Iterable<Row>): void {
    const columns = digest
      .schema()
      .map((column) => ({ name: column.name, type: columnType(column) }));
    const fields =
      columns.map(({ name, type }) => `${quote(name)} ${type}`).join(", ") || "_empty PUPPI_EMPTY";
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(`DROP TABLE IF EXISTS ${target}; CREATE TABLE ${target} (${fields})`);
      const params = columns.map(() => "?").join(", ") || "NULL";
      const insert = this.db.prepare(`INSERT INTO ${target} VALUES (${params})`);
      for (const row of rows) {
        insert.run(
          ...columns.map(({ name, type }) => {
            const value = Object.hasOwn(row, name) ? (row[name] ?? null) : null;
            return type === "JSON TEXT" && value !== null
              ? JSON.stringify(value)
              : parameter(value);
          }),
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  @read
  async query(sql: string, params: unknown[] = []): Promise<Rows> {
    this.db.setAuthorizer((action) =>
      reads.has(action) ? constants.SQLITE_OK : constants.SQLITE_DENY,
    );
    try {
      const statement = this.db.prepare(sql);
      const columns = statement.columns();
      const rows = statement.all(...params.map(parameter)).map((row): Row => {
        const result: Row = row;
        for (const { name, type } of columns) {
          const value = row[name];
          if (type === "PUPPI_EMPTY") delete result[name];
          else if (type === "BOOLEAN" && value !== null) result[name] = Boolean(value);
          else if (type === "JSON TEXT" && typeof value === "string")
            result[name] = JSON.parse(value);
        }
        return result;
      });
      return withColumns(
        rows,
        columns.flatMap(({ name, type }) =>
          type && / TEXT\b/.test(type) ? [{ name, type: type.replace(" TEXT", "") }] : [],
        ),
      );
    } finally {
      this.db.setAuthorizer(null);
    }
  }

  @read
  async read(storageRef: string): Promise<Rows> {
    return this.query(`SELECT * FROM ${this.table(storageRef)}`);
  }

  @write
  async drop(storageRef: string, options?: { pages?: boolean }): Promise<void> {
    this.db.exec(`DROP TABLE IF EXISTS ${this.table(storageRef)}`);
    if (options?.pages === false) return;
    const start = parseStorageRef(storageRef).name + PAGE_MARK;
    const tables = this.db
      .prepare(
        `SELECT name FROM ${quote(this.prefix)}.sqlite_schema WHERE type='table' AND instr(name, ?) = 1`,
      )
      .all(start);
    for (const { name } of tables) {
      if (typeof name === "string" && isPageKey(name.slice(start.length)))
        this.db.exec(`DROP TABLE IF EXISTS ${quote(this.prefix)}.${quote(name)}`);
    }
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
