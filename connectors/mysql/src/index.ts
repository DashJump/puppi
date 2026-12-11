import { createHash } from "node:crypto";

import {
  baseType,
  commitStorageRef,
  isPageKey,
  PAGE_MARK,
  pageIndexRef,
  pageStorageRef,
  RowDigest,
} from "@puppi/adapter-storage";
import { type Column, type Destination, read, type Row, write, type WriteResult } from "@puppi/sdk";

import connector from "./define.js";
import { isMissing, openPool, type Pool } from "./driver.js";

export default connector;

/** The row, column and result shapes are the storage base's, so every storage adapter reports one thing. */
export type { Column, Row, WriteResult };

/**
 * Chunked so one INSERT stays within a fixed placeholder count. MySQL's
 * text protocol has no bind-parameter cap; the packet size is the limit.
 */
const MAX_PARAMS = 65_535;

/**
 * Auto-increment primary key. PlanetScale rejects a table that has none.
 * `read` omits it. A materialization column of this name is refused.
 */
const ROW_ID = "_puppi_row";

interface StorageRef {
  schema: string;
  table: string;
}

function parseStorageRef(ref: string): StorageRef {
  const parts = ref.split(".");

  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`malformed mysql storage_ref: ${ref} (want "<schema>.<table>")`);
  }

  return { schema: parts[0], table: parts[1] };
}

function quote(identifier: string): string {
  return `\`${identifier.replaceAll("`", "``")}\``;
}

function sqlType(declared: string): string {
  switch (baseType(declared)) {
    case "integer":
      return "bigint";
    case "float":
      return "double";
    case "boolean":
      return "boolean";
    case "json":
      return "json";
    default:
      return "longtext";
  }
}

function toParam(column: Column, value: unknown): unknown {
  if (value === undefined || value === null) return null;

  return column.type.startsWith("json") ? JSON.stringify(value) : value;
}

/**
 * MySQL commits CREATE TABLE and DROP TABLE on their own, and an identifier
 * is at most 64 characters. The new rows land in a shadow table whose name
 * is a hash, then RENAME TABLE swaps it into place. A failure before the
 * rename leaves the previous table.
 */
function shadowName(kind: "s" | "r", schema: string, table: string): string {
  const hash = createHash("sha256").update(`${schema}.${table}`).digest("hex").slice(0, 63);

  return `${kind}${hash}`;
}

function tableBody(observed: Column[]): string {
  if (observed.some((column) => column.name === ROW_ID)) {
    throw new Error(`mysql column ${ROW_ID} is reserved`);
  }

  const columns =
    observed.length > 0
      ? observed.map((column) => `${quote(column.name)} ${sqlType(column.type)}`)
      : [`${quote("_empty")} boolean`];

  columns.push(`${quote(ROW_ID)} bigint unsigned auto_increment primary key`);

  return columns.join(", ");
}

async function insertRows(
  pool: Pool,
  target: string,
  columns: Column[],
  rows: Row[],
): Promise<void> {
  const names = columns.map((column) => quote(column.name)).join(", ");
  const perStatement = Math.max(1, Math.floor(MAX_PARAMS / columns.length));

  for (let start = 0; start < rows.length; start += perStatement) {
    const chunk = rows.slice(start, start + perStatement);
    const tuples: string[] = [];
    const params: unknown[] = [];

    for (const row of chunk) {
      const placeholders = columns.map((column) => {
        params.push(toParam(column, row[column.name]));
        return "?";
      });

      tuples.push(`(${placeholders.join(", ")})`);
    }

    await pool.query(`INSERT INTO ${target} (${names}) VALUES ${tuples.join(", ")}`, params);
  }
}

function withoutRowId(row: Row): Row {
  if (!(ROW_ID in row)) return row;

  const copy: Row = {};

  for (const [key, value] of Object.entries(row)) {
    if (key !== ROW_ID) copy[key] = value;
  }

  return copy;
}

function isAsyncBatches(rows: Row[] | AsyncIterable<Row[]>): rows is AsyncIterable<Row[]> {
  return !Array.isArray(rows);
}

/** MySQL storage adapter. One materialization is one table. */
class MysqlAdapter implements Destination {
  private readonly pool: Pool;
  private readonly database: string | undefined;

  constructor(config: Record<string, unknown>, secrets: Record<string, string>) {
    const connection = openPool(config, secrets);

    this.database = connection.database;
    this.pool = connection.pool;
  }

  /**
   * Creates `storage_ref` from `rows`, replacing any table of that name.
   * The new table is filled, then renamed over the previous one, so a crash
   * before the rename leaves the previous table. An async iterable is read
   * twice: once for the schema, then again for the inserts.
   */
  @write
  async write(storageRef: string, rows: Row[] | AsyncIterable<Row[]>): Promise<WriteResult> {
    if (isAsyncBatches(rows)) return this.writeStream(storageRef, rows);

    const digest = new RowDigest();
    digest.add(rows);

    return this.replace(storageRef, digest, (target) =>
      digest.schema().length > 0
        ? insertRows(this.pool, target, digest.schema(), rows)
        : Promise.resolve(),
    );
  }

  /** Runs the caller's SQL, which may read or write. Placeholders are `?`. Backs `ctx.query()`. */
  @read
  @write
  async query(sql: string, params: unknown[] = []): Promise<Row[]> {
    const [rows] = await this.pool.query(sql, params);

    return Array.isArray(rows) ? (rows as Row[]) : [];
  }

  /** Reads a table back, without `_puppi_row`. How a destination re-emits its upstream. */
  @read
  async read(storageRef: string): Promise<Row[]> {
    const { schema, table } = parseStorageRef(storageRef);
    const rows = await this.query(`SELECT * FROM ${quote(schema)}.${quote(table)}`);

    return rows.map(withoutRowId);
  }

  /**
   * Deletes one materialization, its swap tables, a leftover commit marker, and its append pages.
   * Pages named by the index are included even when the name was hashed.
   * Idempotent: dropping a missing table is a no-op.
   */
  @write
  async drop(storageRef: string, options?: { pages?: boolean }): Promise<void> {
    const { schema, table } = parseStorageRef(storageRef);
    const commit = parseStorageRef(commitStorageRef(storageRef));
    const names = new Set<string>([table]);

    if (options?.pages !== false) {
      const pages = await this.pageTables(schema, table);
      const siblings = await this.siblingNames(schema, table);
      const index = parseStorageRef(pageIndexRef(storageRef)).table;

      for (const name of [index, ...siblings, ...pages.map((page) => page.name)]) names.add(name);
    }

    for (const name of names) await this.dropTable(schema, name);

    await this.dropTable(commit.schema, commit.table);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  /** Schema pass is done. The swap commits the new table over the previous one. */
  private async writeStream(storageRef: string, rows: AsyncIterable<Row[]>): Promise<WriteResult> {
    const digest = new RowDigest();

    for await (const batch of rows) digest.add(batch);

    return this.replace(storageRef, digest, (target) =>
      digest.schema().length > 0
        ? this.insertBatches(target, digest.schema(), rows)
        : Promise.resolve(),
    );
  }

  private async replace(
    storageRef: string,
    digest: RowDigest,
    insert: (target: string) => Promise<void>,
  ): Promise<WriteResult> {
    const { schema, table } = parseStorageRef(storageRef);
    const observed = digest.schema();
    const target = `${quote(schema)}.${quote(table)}`;
    const stage = `${quote(schema)}.${quote(shadowName("s", schema, table))}`;
    const retired = `${quote(schema)}.${quote(shadowName("r", schema, table))}`;

    await this.ensureDatabase(schema);
    await this.pool.query(`DROP TABLE IF EXISTS ${stage}`);
    await this.pool.query(`DROP TABLE IF EXISTS ${retired}`);
    await this.pool.query(`CREATE TABLE ${stage} (${tableBody(observed)})`);

    try {
      await insert(stage);

      if (await this.tableExists(schema, table)) {
        await this.pool.query(`RENAME TABLE ${target} TO ${retired}, ${stage} TO ${target}`);
        await this.pool.query(`DROP TABLE IF EXISTS ${retired}`);
      } else {
        await this.pool.query(`RENAME TABLE ${stage} TO ${target}`);
      }
    } catch (error) {
      await this.pool.query(`DROP TABLE IF EXISTS ${stage}`).catch(() => undefined);
      throw error;
    }

    return {
      storage_ref: storageRef,
      observed_schema: observed,
      stats: {
        row_count: digest.count,
        bytes: await this.relationBytes(schema, table),
        content_hash: digest.hash(),
      },
    };
  }

  /** PlanetScale rejects CREATE DATABASE. A prefix equal to the connected database is already there. */
  private async ensureDatabase(schema: string): Promise<void> {
    if (schema === this.database) return;

    await this.pool.query(`CREATE DATABASE IF NOT EXISTS ${quote(schema)}`);
  }

  private async dropTable(schema: string, table: string): Promise<void> {
    await this.pool.query(`DROP TABLE IF EXISTS ${quote(schema)}.${quote(table)}`);
    await this.pool.query(
      `DROP TABLE IF EXISTS ${quote(schema)}.${quote(shadowName("s", schema, table))}`,
    );
    await this.pool.query(
      `DROP TABLE IF EXISTS ${quote(schema)}.${quote(shadowName("r", schema, table))}`,
    );
  }

  private async tableExists(schema: string, table: string): Promise<boolean> {
    const rows = await this.query(
      `SELECT 1 AS present FROM information_schema.tables WHERE table_schema = ? AND table_name = ? LIMIT 1`,
      [schema, table],
    );

    return rows.length > 0;
  }

  private async relationBytes(schema: string, table: string): Promise<number | null> {
    const rows = await this.query(
      `SELECT COALESCE(data_length + index_length, 0) AS bytes FROM information_schema.tables WHERE table_schema = ? AND table_name = ?`,
      [schema, table],
    );
    const bytes = rows[0]?.["bytes"];

    if (bytes === undefined || bytes === null) return null;

    const size = Number(bytes);

    return Number.isFinite(size) ? size : null;
  }

  private async insertBatches(
    target: string,
    observed: Column[],
    rows: AsyncIterable<Row[]>,
  ): Promise<void> {
    for await (const batch of rows) {
      if (batch.length > 0) await insertRows(this.pool, target, observed, batch);
    }
  }

  private async siblingNames(schema: string, table: string): Promise<string[]> {
    const prefix = `${table}${PAGE_MARK}`;
    const found = await this.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = ? AND LEFT(table_name, CHAR_LENGTH(?)) = ?`,
      [schema, prefix, prefix],
    );

    return found.map((row) => String(row["table_name"]));
  }

  private async pageTables(
    schema: string,
    table: string,
  ): Promise<{ key: string; name: string }[]> {
    const storageRef = `${schema}.${table}`;
    const indexed = await this.indexedPageKeys(storageRef);

    if (indexed.length > 0) {
      return indexed.map((key) => ({
        key,
        name: parseStorageRef(pageStorageRef(storageRef, key)).table,
      }));
    }

    const prefix = `${table}${PAGE_MARK}`;
    const pages = (await this.siblingNames(schema, table))
      .map((name) => ({ key: name.slice(prefix.length), name }))
      .filter((page) => isPageKey(page.key));

    pages.sort((left, right) => left.key.localeCompare(right.key));

    return pages;
  }

  private async indexedPageKeys(storageRef: string): Promise<string[]> {
    try {
      const raw = (await this.read(pageIndexRef(storageRef)))[0]?.["keys"];

      return typeof raw === "string" && raw !== "" ? raw.split(",").filter(isPageKey) : [];
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  }
}

/** Every adapter exports its client under this name; the executor's registry and the generated types rely on it. */
export { MysqlAdapter as Client };
