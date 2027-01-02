import { createHash } from "node:crypto";

import {
  baseType,
  commitStorageRef,
  fitsNative,
  isPageKey,
  nativeRows,
  PAGE_MARK,
  pageIndexRef,
  pageStorageRef,
  RowDigest,
  typeName,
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
import { createPool, type FieldPacket, type Pool, type PoolOptions } from "mysql2/promise";

import connector from "./define.js";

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

/**
 * BIGINT comes back as digits. A value past `Number.MAX_SAFE_INTEGER` would
 * round if it became a number, so it stays a string. TINYINT(1) is MySQL's
 * boolean, and a 0/1 would change the column type on read. JSON is left to
 * the driver: MariaDB reports it as LONG_BLOB with `extendedFormat` `json`,
 * and `next()` parses that and MySQL's JSON type. A DATE or DATETIME stays
 * text, because a `Date` drops microseconds and reads it in the worker's time
 * zone. A zero date is not a date, so it is null.
 */
const typeCast: PoolOptions["typeCast"] = (field, next) => {
  if (field.type === "TINY" && field.length === 1) {
    const value = field.string();

    return value === null ? null : value === "1";
  }

  if (field.type === "LONGLONG") {
    const value = field.string();

    if (value === null) return null;

    const parsed = Number(value);

    return Number.isSafeInteger(parsed) ? parsed : value;
  }

  if (field.type === "DATE" || field.type === "DATETIME") {
    const value = field.string();

    return value === null || /^0000|-00/.test(value) ? null : value;
  }

  return next();
};

/** Protocol type codes of the columns whose JavaScript values do not say what they were. */
const FIELD_TYPES = new Map([
  [10, "date"],
  [12, "timestamp"],
  [246, "decimal"],
]);

const UNSIGNED = 32;

const ZONED = "timestamptz";

/** A decimal's display length counts its sign and its point. */
function fieldColumn({ name, columnType, columnLength, decimals, flags }: FieldPacket): Column[] {
  const type = FIELD_TYPES.get(columnType ?? -1);

  if (type === undefined) return [];
  if (type !== "decimal" || columnLength === undefined) return [{ name, type }];

  const scale = decimals ?? 0;
  const sign = (Number(flags) & UNSIGNED) === 0 ? 1 : 0;

  return [{ name, type, precision: columnLength - sign - (scale > 0 ? 1 : 0), scale }];
}

interface StorageRef {
  schema: string;
  table: string;
}

interface MysqlConnection {
  options: PoolOptions;
  /** Database selected by the url or by `config.database`. Unset when neither sets one. */
  database: string | undefined;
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

/** `DECIMAL(65,30)` is the widest. A decimal of a larger or unknown size stays text. */
function isNative({ type, precision, scale = 0 }: Column): boolean {
  switch (baseType(type)) {
    case "decimal":
      return precision !== undefined && precision <= 65 && scale <= 30;
    case "timestamptz":
    case "timestamp":
    case "date":
      return true;
    default:
      return false;
  }
}

function holds(column: Column, value: string): boolean {
  return !isNative(column) || fitsNative(column, value, 6);
}

/**
 * The comment keeps the type for `read`. MySQL has no zoned type without
 * TIMESTAMP's 2038 limit, so a `timestamptz` is a DATETIME in UTC.
 */
function sqlType(column: Column): string {
  const type = baseType(column.type);
  const comment = `COMMENT '${typeName(column)}'`;

  switch (type) {
    case "integer":
      return "bigint";
    case "float":
      return "double";
    case "boolean":
      return "boolean";
    case "json":
      return "json";
    case "decimal":
      return `${isNative(column) ? typeName(column) : "longtext"} ${comment}`;
    case "timestamptz":
    case "timestamp":
      return `datetime(6) ${comment}`;
    case "date":
      return `date ${comment}`;
    case "uuid":
      return `longtext ${comment}`;
    default:
      return "longtext";
  }
}

function toParam(column: Column, value: unknown): unknown {
  if (value === undefined || value === null) return null;

  if (column.type.startsWith("json")) return JSON.stringify(value);

  return baseType(column.type) === "timestamptz" ? (value as string).replace("+00", "") : value;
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
      ? observed.map((column) => `${quote(column.name)} ${sqlType(column)}`)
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

const SSL_KEYS = ["ssl", "sslmode", "ssl-mode"] as const;

interface SslSpec {
  key: string;
  value: string;
}

/**
 * What `mysql2` is given. `secrets.url` is `uri` when it is non-empty, and
 * then host, port, database, user, and password have to be absent.
 * `secrets.ca` is a PEM. The pool gets `ssl: { ca, rejectUnauthorized: true,
 * verifyIdentity: true }`. mysql2 keeps that object and ignores an `ssl`
 * query on the uri, and it checks the server name only when `verifyIdentity`
 * is set. `ssl: false`, `ssl=false`, and `sslmode=disable` are refused when
 * `ca` is set. `ssl` is refused when the url sets `ssl`, `sslmode`, or
 * `ssl-mode` and `ca` is absent. An empty string is unset, because
 * `puppi init` writes one where it has no local default.
 */
function connectionConfig(
  config: Record<string, unknown>,
  secrets: Record<string, string>,
): MysqlConnection {
  if (typeof config["url"] === "string" && config["url"] !== "") {
    throw new Error("mysql url is a secret; set secret_refs.url, not config.url");
  }

  const url = secrets["url"] ?? "";
  const mixed = ["host", "port", "database", "user"].filter((key) => present(config[key]));
  const passwordSet = nonEmpty(secrets["password"]) || nonEmpty(config["password"]);

  if (url !== "" && (mixed.length > 0 || passwordSet)) {
    const names = passwordSet ? [...mixed, "password"] : mixed;

    throw new Error(`mysql url is the whole connection; remove ${names.join(", ")}`);
  }

  const ca = caPem(config, secrets);
  const database = configuredDatabase(config, url);
  const options: PoolOptions = {
    connectionLimit: 2,
    typeCast,
  };

  if (url !== "") {
    options.uri = ca === undefined ? url : withoutSslParams(url);
  } else {
    options.host = (config["host"] as string) ?? "127.0.0.1";
    options.port = Number(config["port"] ?? 3306);
    options.user = (config["user"] as string) ?? "root";

    const password = nonEmpty(secrets["password"])
      ? secrets["password"]
      : nonEmpty(config["password"])
        ? config["password"]
        : undefined;

    if (password !== undefined) options.password = password;
    if (database !== undefined) options.database = database;
  }

  if (ca !== undefined) {
    options.ssl = { ca, rejectUnauthorized: true, verifyIdentity: true };
  } else if (typeof config["ssl"] === "boolean") {
    const label = sslLabel(url);

    if (label !== null) {
      throw new Error(`mysql ssl is ${String(config["ssl"])} but the url sets ${label}`);
    }

    if (config["ssl"]) options.ssl = { rejectUnauthorized: true, verifyIdentity: true };
  }

  return { options, database };
}

/**
 * `secrets.ca` is the CA PEM. An empty string is unset. A CA in config
 * would be stored on the binding, so it is refused.
 */
function caPem(
  config: Record<string, unknown>,
  secrets: Record<string, string>,
): string | undefined {
  if (typeof config["ca"] === "string" && config["ca"].trim() !== "") {
    throw new Error("mysql ca is a secret; set secret_refs.ca, not config.ca");
  }

  const value = secrets["ca"];

  if (value === undefined || value.trim() === "") return undefined;

  if (config["ssl"] === false) {
    throw new Error("mysql ca verifies the server; remove ssl: false");
  }

  return value;
}

function configuredDatabase(config: Record<string, unknown>, url: string): string | undefined {
  if (url !== "") {
    const name = databaseName(parseMysqlUrl(url));

    return name === "" ? undefined : name;
  }

  return nonEmpty(config["database"]) ? config["database"] : undefined;
}

function parseMysqlUrl(url: string): URL {
  let parsed: URL;

  try {
    parsed = new URL(url);
  } catch {
    throw new Error("mysql url is not a valid URL");
  }

  if (parsed.protocol !== "mysql:") {
    throw new Error("mysql url must use the mysql scheme");
  }

  return parsed;
}

function databaseName(url: URL): string {
  const path = url.pathname.replace(/^\//, "");

  return path === "" ? "" : decodeURIComponent(path);
}

function sslSpecs(url: string): SslSpec[] {
  if (url === "") return [];

  const params = parseMysqlUrl(url).searchParams;
  const found: SslSpec[] = [];

  for (const key of SSL_KEYS) {
    const value = params.get(key);

    if (value !== null && value !== "") found.push({ key, value });
  }

  return found;
}

function sslLabel(url: string): string | null {
  const spec = sslSpecs(url)[0];

  if (!spec) return null;
  if (spec.key === "ssl" && spec.value.startsWith("{")) return "ssl";

  return `${spec.key}=${spec.value}`;
}

function sslDisabled(spec: SslSpec): boolean {
  if (spec.key === "ssl") {
    try {
      return JSON.parse(spec.value) === false;
    } catch {
      return /^(false|0|disable|disabled)$/i.test(spec.value);
    }
  }

  return /^(disable|disabled)$/i.test(spec.value);
}

/**
 * The url without the SSL parameters mysql2 would copy onto `ssl`.
 * `ssl=false` and `sslmode=disable` cannot sit next to a CA: the CA means
 * the connection checks the server certificate.
 */
function withoutSslParams(url: string): string {
  const disabled = sslSpecs(url).find(sslDisabled);

  if (disabled) {
    const label =
      disabled.key === "ssl" && disabled.value.startsWith("{")
        ? "ssl"
        : `${disabled.key}=${disabled.value}`;

    throw new Error(`mysql ca verifies the server, but the url sets ${label}`);
  }

  const parsed = parseMysqlUrl(url);

  for (const key of SSL_KEYS) parsed.searchParams.delete(key);

  return parsed.toString();
}

function present(value: unknown): boolean {
  return value !== undefined && value !== "";
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function withoutRowId(row: Row): Row {
  if (!(ROW_ID in row)) return row;

  const copy: Row = {};

  for (const [key, value] of Object.entries(row)) {
    if (key !== ROW_ID) copy[key] = value;
  }

  return copy;
}

function isMissing(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;

  return code === "ER_NO_SUCH_TABLE" || code === "ER_BAD_DB_ERROR";
}

function isAsyncBatches(rows: Row[] | AsyncIterable<Row[]>): rows is AsyncIterable<Row[]> {
  return !Array.isArray(rows);
}

/** MySQL storage adapter. One materialization is one table. */
class MysqlAdapter implements Destination {
  private readonly pool: Pool;
  private readonly database: string | undefined;

  constructor(config: Record<string, unknown>, secrets: Record<string, string>) {
    const connection = connectionConfig(config, secrets);

    this.database = connection.database;
    this.pool = createPool(connection.options);
  }

  /**
   * Creates `storage_ref` from `rows`, replacing any table of that name.
   * The new table is filled, then renamed over the previous one, so a crash
   * before the rename leaves the previous table. An async iterable is read
   * twice: once for the schema, then again for the inserts.
   */
  @write
  async write(
    storageRef: string,
    rows: Row[] | AsyncIterable<Row[]>,
    options: WriteOptions = {},
  ): Promise<WriteResult> {
    const digest = new RowDigest(options.columns, holds);

    if (isAsyncBatches(rows)) return this.writeStream(storageRef, rows, digest);

    digest.add(rows);

    return this.replace(storageRef, digest, (target) =>
      digest.schema().length > 0
        ? insertRows(this.pool, target, digest.schema(), rows)
        : Promise.resolve(),
    );
  }

  /**
   * Runs the caller's SQL, which may read or write. Placeholders are `?`. Backs `ctx.query()`.
   * A `DATE`, `DATETIME` or `DECIMAL` is its exact text, and the array's `columns` name the type.
   */
  @read
  @write
  async query(sql: string, params: unknown[] = []): Promise<Rows> {
    const [rows, fields] = await this.pool.query(sql, params);

    if (!Array.isArray(rows)) return [];

    return nativeRows(rows as Row[], await this.columnsOf(fields ?? []));
  }

  /** Reads a table back, without `_puppi_row`. How a destination re-emits its upstream. */
  @read
  async read(storageRef: string): Promise<Rows> {
    const { schema, table } = parseStorageRef(storageRef);
    const rows = await this.run(`SELECT * FROM ${quote(schema)}.${quote(table)}`);

    return nativeRows(rows.map(withoutRowId), await this.comments(schema, table));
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

  private async run(sql: string, params: unknown[] = []): Promise<Row[]> {
    const [rows] = await this.pool.query(sql, params);

    return rows as Row[];
  }

  private async comments(schema: string, table: string): Promise<Column[]> {
    const rows = await this.run(
      `SELECT column_name AS name, column_comment AS type FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position`,
      [schema, table],
    );

    return rows as unknown as Column[];
  }

  /** A DATETIME does not say whether it is a `timestamptz` in UTC. The comment `write` left does. */
  private async columnsOf(fields: readonly FieldPacket[]): Promise<Column[]> {
    const tables = new Map<string, Promise<Column[]>>();
    const columns = new Map<string, Column>();

    for (const field of fields) {
      columns.delete(field.name);

      for (const column of fieldColumn(field)) {
        const { schema, orgTable, orgName } = field;
        let type = column.type;

        if (type === "timestamp" && schema && orgTable) {
          const key = JSON.stringify([schema, orgTable]);
          const comments = tables.get(key) ?? this.comments(schema, orgTable);

          tables.set(key, comments);

          if ((await comments).some((found) => found.name === orgName && found.type === ZONED)) {
            type = ZONED;
          }
        }

        columns.set(field.name, { ...column, type });
      }
    }

    return [...columns.values()];
  }

  /** Schema pass is done. The swap commits the new table over the previous one. */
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
    const rows = await this.run(
      `SELECT 1 AS present FROM information_schema.tables WHERE table_schema = ? AND table_name = ? LIMIT 1`,
      [schema, table],
    );

    return rows.length > 0;
  }

  private async relationBytes(schema: string, table: string): Promise<number | null> {
    const rows = await this.run(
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
    const found = await this.run(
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
