/** Storage adapter for Snowflake. One materialization is one table. */

import {
  baseType,
  commitStorageRef,
  isPageKey,
  PAGE_MARK,
  pageIndexRef,
  pageStorageRef,
  RowDigest,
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
// CJS package: Node exposes the driver as the default export, not as named exports.
import snowflake, { type Binds, type Connection } from "snowflake-sdk";

import connector from "./define.js";

export default connector;

export type { Column, Row, WriteResult };

/** The options passed to `snowflake-sdk`. `privateKey` and `password` are the secrets. */
export interface SnowflakeConnectionOptions {
  account: string;
  username: string;
  warehouse?: string;
  database?: string;
  schema?: string;
  role?: string;
  password?: string;
  authenticator?: "SNOWFLAKE_JWT";
  privateKey?: string;
  jsTreatIntegerAsBigInt: true;
}

/** A connection that runs one statement at a time. */
export interface SnowflakeSession {
  /** Runs one statement and returns its rows. */
  execute(sql: string, binds?: readonly unknown[]): Promise<Record<string, unknown>[]>;
  /** Closes the session. */
  close(): Promise<void>;
}

/** A replacement for the driver connection. Tests pass `connect`. */
export interface SnowflakeClientOptions {
  connect?: (options: SnowflakeConnectionOptions) => Promise<SnowflakeSession>;
}

/** Snowflake rejects a list of more than 16384 expressions. One bind is one expression. */
const MAX_EXPRESSIONS = 16_384;

const STAGING_SUFFIX = "__staging";

/** Object does not exist, or the role cannot see it. */
const MISSING = "002003";

// The driver writes a log file at INFO once a connection is created.
// OFF keeps the PEM and the password out of that file.
snowflake.configure({ logLevel: "OFF" });

/** Reads and writes Snowflake tables. `private_key` and `password` go only to the driver. */
export class Client implements Destination {
  private readonly connection: SnowflakeConnectionOptions;
  private readonly database: string | undefined;
  private readonly connect: SnowflakeClientOptions["connect"];
  private pending: Promise<SnowflakeSession> | undefined;

  constructor(
    config: Record<string, unknown>,
    secrets: Record<string, string> = {},
    options: SnowflakeClientOptions = {},
  ) {
    this.connection = connectionOptions(config, secrets);
    this.database = this.connection.database;
    this.connect = options.connect;
  }

  /**
   * Replaces the table `storageRef` names. An async iterable is read twice,
   * once for the schema and once for the inserts.
   */
  @write
  async write(
    storageRef: string,
    rows: Row[] | AsyncIterable<Row[]>,
    options: WriteOptions = {},
  ): Promise<WriteResult> {
    const digest = new RowDigest(options.columns);

    if (isAsyncBatches(rows)) return this.writeStream(storageRef, rows, digest);

    digest.add(rows);

    return this.replace(storageRef, digest, (target) =>
      digest.schema().length > 0
        ? this.insertRows(target, digest.schema(), rows)
        : Promise.resolve(),
    );
  }

  /** Runs a statement. Bind placeholders are `?`. */
  @read
  @write
  async query(sql: string, params: unknown[] = []): Promise<Row[]> {
    return this.execute(sql, params);
  }

  /** Reads the table `storageRef` names. */
  @read
  async read(storageRef: string): Promise<Rows> {
    const { schema, table } = parseStorageRef(storageRef);

    const rows = await this.execute(`select * from ${qualify(this.database, schema, table)}`);
    const columns = await this.execute(
      `select column_name as "name", comment as "type" from ${informationSchema(this.database, "COLUMNS")} where table_schema = ? and table_name = ? and comment is not null order by ordinal_position`,
      [schema, table],
    );

    return withColumns(rows, columns as unknown as Column[]);
  }

  /**
   * Deletes one materialization, a leftover staging table, a commit marker, and its pages.
   * Pages named by the index are included even when the name was hashed.
   * Dropping a missing table does nothing.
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

  /** Closes the driver connection. */
  async close(): Promise<void> {
    const pending = this.pending;
    this.pending = undefined;

    if (!pending) return;

    const session = await pending.catch(() => undefined);

    if (session) await session.close();
  }

  private async writeStream(
    storageRef: string,
    rows: AsyncIterable<Row[]>,
    digest: RowDigest,
  ): Promise<WriteResult> {
    for await (const batch of rows) digest.add(batch);

    return this.replace(storageRef, digest, (target) =>
      digest.schema().length > 0
        ? this.insertBatches(target, digest.schema(), rows)
        : Promise.resolve(),
    );
  }

  /**
   * Snowflake commits each DDL statement on its own, so a drop and create
   * cannot roll the previous table back. Rows land in a staging table and
   * replace the target by rename, or by swap when the target already exists.
   * A failure before that replace leaves the previous table in place.
   */
  private async replace(
    storageRef: string,
    digest: RowDigest,
    insert: (target: string) => Promise<void>,
  ): Promise<WriteResult> {
    const { schema, table } = parseStorageRef(storageRef);
    const staging = `${table}${STAGING_SUFFIX}`;
    const stagingName = qualify(this.database, schema, staging);
    const observed = digest.schema();
    const columns =
      observed.length > 0
        ? observed.map((column) => `${quote(column.name)} ${sqlType(column.type)}`).join(", ")
        : `${quote("_empty")} BOOLEAN`;

    try {
      await this.execute(`create schema if not exists ${qualifySchema(this.database, schema)}`);
      await this.execute(`create or replace table ${stagingName} (${columns})`);
      await insert(stagingName);
      await this.publish(schema, table, staging);
    } catch (error) {
      await this.execute(`drop table if exists ${stagingName}`).catch(() => undefined);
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

  private async publish(schema: string, table: string, staging: string): Promise<void> {
    const targetName = qualify(this.database, schema, table);
    const stagingName = qualify(this.database, schema, staging);

    if (await this.tableExists(schema, table)) {
      await this.execute(`alter table ${targetName} swap with ${stagingName}`);
      await this.execute(`drop table if exists ${stagingName}`);
      return;
    }

    await this.execute(`alter table ${stagingName} rename to ${quote(table)}`);
  }

  private async insertBatches(
    target: string,
    columns: Column[],
    rows: AsyncIterable<Row[]>,
  ): Promise<void> {
    for await (const batch of rows) {
      if (batch.length > 0) await this.insertRows(target, columns, batch);
    }
  }

  private async insertRows(target: string, columns: Column[], rows: readonly Row[]): Promise<void> {
    const names = columns.map((column) => quote(column.name)).join(", ");
    const projected = columns
      .map((column, index) =>
        baseType(column.type) === "json" ? `PARSE_JSON(COLUMN${index + 1})` : `COLUMN${index + 1}`,
      )
      .join(", ");
    const width = columns.length;
    const perStatement = Math.max(1, Math.floor(MAX_EXPRESSIONS / width));

    for (let start = 0; start < rows.length; start += perStatement) {
      const chunk = rows.slice(start, start + perStatement);
      const tuples: string[] = [];
      const binds: unknown[] = [];

      for (const row of chunk) {
        tuples.push(`(${columns.map(() => "?").join(", ")})`);

        for (const column of columns) binds.push(toParam(column, row[column.name]));
      }

      await this.execute(
        `insert into ${target} (${names}) select ${projected} from values ${tuples.join(", ")}`,
        binds,
      );
    }
  }

  private async tableExists(schema: string, table: string): Promise<boolean> {
    const rows = await this.execute(
      `select table_name as "name" from ${informationSchema(this.database, "TABLES")} where table_schema = ? and table_name = ?`,
      [schema, table],
    );

    return rows.length > 0;
  }

  private async relationBytes(schema: string, table: string): Promise<number | null> {
    const rows = await this.execute(
      `select bytes as "bytes" from ${informationSchema(this.database, "TABLES")} where table_schema = ? and table_name = ?`,
      [schema, table],
    );
    const bytes = rows[0]?.["bytes"];

    return typeof bytes === "number" ? bytes : null;
  }

  private async siblingNames(schema: string, table: string): Promise<string[]> {
    const prefix = `${table}${PAGE_MARK}`;
    const found = await this.execute(
      `select table_name as "name" from ${informationSchema(this.database, "TABLES")} where table_schema = ? and startswith(table_name, ?)`,
      [schema, prefix],
    );

    return found.map((row) => String(row["name"]));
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
      if (errorCode(error) === MISSING) return [];

      throw error;
    }
  }

  private async dropTable(schema: string, table: string): Promise<void> {
    await this.execute(`drop table if exists ${qualify(this.database, schema, table)}`);
    await this.execute(
      `drop table if exists ${qualify(this.database, schema, `${table}${STAGING_SUFFIX}`)}`,
    );
  }

  private async execute(sql: string, binds: readonly unknown[] = []): Promise<Row[]> {
    const session = await this.session();
    const rows = await session.execute(sql, binds);

    return rows.map(normalizeRow);
  }

  private session(): Promise<SnowflakeSession> {
    if (this.pending) return this.pending;

    const current = this.open().then(
      (session) => session,
      (error: unknown) => {
        if (this.pending === current) this.pending = undefined;

        throw error;
      },
    );

    this.pending = current;

    return current;
  }

  private open(): Promise<SnowflakeSession> {
    return this.connect ? this.connect(this.connection) : openSnowflake(this.connection);
  }
}

/**
 * `jsTreatIntegerAsBigInt` makes NUMBER(38,0) a bigint. A safe bigint becomes
 * a number so an integer column round-trips; a larger one keeps its digits
 * as a decimal string.
 */
function normalizeRow(row: Record<string, unknown>): Row {
  const normalized: Row = {};

  for (const [key, value] of Object.entries(row)) normalized[key] = normalizeValue(value);

  return normalized;
}

function normalizeValue(value: unknown): unknown {
  if (typeof value !== "bigint") return value;

  const asNumber = Number(value);

  return Number.isSafeInteger(asNumber) ? asNumber : value.toString();
}

function connectionOptions(
  config: Record<string, unknown>,
  secrets: Record<string, string>,
): SnowflakeConnectionOptions {
  rejectConfigSecret(config, "password");
  rejectConfigSecret(config, "private_key");

  const privateKey = secret(secrets, "private_key");
  const password = secret(secrets, "password");
  const options: SnowflakeConnectionOptions = {
    account: requiredString(config, "account"),
    username: requiredString(config, "user"),
    jsTreatIntegerAsBigInt: true,
  };
  const warehouse = optionalString(config, "warehouse");
  const database = optionalString(config, "database");
  const schema = optionalString(config, "schema");
  const role = optionalString(config, "role");

  if (warehouse !== undefined) options.warehouse = warehouse;
  if (database !== undefined) options.database = database;
  if (schema !== undefined) options.schema = schema;
  if (role !== undefined) options.role = role;

  // Key-pair auth when a private key is set. The password is not sent with it.
  if (privateKey !== undefined) {
    options.authenticator = "SNOWFLAKE_JWT";
    options.privateKey = privateKey;

    return options;
  }

  if (password === undefined) {
    throw new Error('a snowflake connection needs "private_key" or "password" in its secrets');
  }

  options.password = password;

  return options;
}

function rejectConfigSecret(config: Record<string, unknown>, key: string): void {
  const value = config[key];

  if (typeof value === "string" && value !== "") {
    throw new Error(`snowflake ${key} is a secret; set secret_refs.${key}, not config.${key}`);
  }
}

function requiredString(config: Record<string, unknown>, key: string): string {
  const value = optionalString(config, key);

  if (value === undefined) throw new Error(`a snowflake connection needs "${key}" in its config`);

  return value;
}

function optionalString(config: Record<string, unknown>, key: string): string | undefined {
  const value = config[key];

  return typeof value === "string" && value !== "" ? value : undefined;
}

function secret(secrets: Record<string, string>, key: string): string | undefined {
  const value = secrets[key];

  if (value === undefined || value.trim() === "") return undefined;

  return value;
}

function parseStorageRef(ref: string): { schema: string; table: string } {
  const parts = ref.split(".");

  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`malformed snowflake storage_ref: ${ref} (want "<schema>.<table>")`);
  }

  return { schema: parts[0], table: parts[1] };
}

function quote(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function qualifySchema(database: string | undefined, schema: string): string {
  return database === undefined ? quote(schema) : `${quote(database)}.${quote(schema)}`;
}

function qualify(database: string | undefined, schema: string, table: string): string {
  return `${qualifySchema(database, schema)}.${quote(table)}`;
}

function informationSchema(database: string | undefined, view: "COLUMNS" | "TABLES"): string {
  return database === undefined
    ? `INFORMATION_SCHEMA.${view}`
    : `${quote(database)}.INFORMATION_SCHEMA.${view}`;
}

function sqlType(declared: string): string {
  switch (baseType(declared)) {
    case "integer":
      return "NUMBER(38,0)";
    case "float":
      return "FLOAT";
    case "boolean":
      return "BOOLEAN";
    case "json":
      return "VARIANT";
    // NUMBER and the timestamp types round or reject some values, so the text is
    // stored as it is. The comment keeps the type for `read`.
    case "decimal":
    case "timestamptz":
    case "timestamp":
    case "date":
    case "uuid":
      return `VARCHAR COMMENT '${baseType(declared)}'`;
    default:
      return "VARCHAR";
  }
}

function toParam(column: Column, value: unknown): unknown {
  if (value === undefined || value === null) return null;

  return baseType(column.type) === "json" ? JSON.stringify(value) : value;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;

  const code = error.code;

  if (typeof code === "string" && code !== "") return code.padStart(6, "0");
  if (typeof code === "number" && Number.isInteger(code)) return String(code).padStart(6, "0");

  return undefined;
}

function isAsyncBatches(rows: Row[] | AsyncIterable<Row[]>): rows is AsyncIterable<Row[]> {
  return !Array.isArray(rows);
}

async function openSnowflake(options: SnowflakeConnectionOptions): Promise<SnowflakeSession> {
  const connection = snowflake.createConnection(options);

  await connection.connectAsync();

  return {
    execute: (sql, binds = []) => runStatement(connection, sql, binds),
    close: () => destroy(connection),
  };
}

function runStatement(
  connection: Connection,
  sql: string,
  binds: readonly unknown[],
): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    connection.execute({
      sqlText: sql,
      ...(binds.length > 0 ? { binds: binds as Binds } : {}),
      complete(error, _statement, rows) {
        if (error) {
          reject(error);
          return;
        }

        resolve((rows ?? []) as Record<string, unknown>[]);
      },
    });
  });
}

function destroy(connection: Connection): Promise<void> {
  return new Promise((resolve, reject) => {
    connection.destroy((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}
