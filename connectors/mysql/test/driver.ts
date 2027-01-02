/**
 * In-memory stand-in for `mysql2/promise`. It records pool options and runs
 * the statements this adapter sends. Nothing here opens a socket.
 */

export interface QueryCall {
  sql: string;
  params: unknown[];
}

export interface PoolCall {
  uri?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  ssl?: unknown;
  connectionLimit?: number;
  typeCast?: (field: CastField, next: () => unknown) => unknown;
}

interface CastField {
  type: string;
  length: number;
  extendedFormat?: string;
  string: () => string | null;
}

interface ColumnDef {
  name: string;
  sqlType: string;
  generated: boolean;
}

interface Table {
  columns: ColumnDef[];
  rows: Record<string, unknown>[];
  nextId: number;
}

const databases = new Map<string, Map<string, Table>>();

export const queries: QueryCall[] = [];
export const pools: PoolCall[] = [];

let failInserts = 0;
let mariaDbJson = false;

export function reset(): void {
  databases.clear();
  queries.length = 0;
  pools.length = 0;
  failInserts = 0;
  mariaDbJson = false;
}

export function failNextInserts(count: number): void {
  failInserts = count;
}

/** Present JSON columns the way MariaDB 10.5 does: LONG_BLOB plus `extendedFormat`. */
export function setMariaDbJson(enabled: boolean): void {
  mariaDbJson = enabled;
}

export function createPool(options: PoolCall) {
  pools.push(options);

  const selected = options.database ?? databaseFromUri(options.uri);

  if (selected !== undefined && selected !== "" && !databases.has(selected)) {
    databases.set(selected, new Map());
  }

  const typeCast = options.typeCast;

  if (typeof typeCast !== "function") {
    throw new Error("mysql pool is missing typeCast");
  }

  return {
    query(sql: string, params: unknown[] = []): Promise<[unknown[], unknown[]]> {
      queries.push({ sql, params });

      if (sql.startsWith("INSERT") && failInserts > 0) {
        failInserts -= 1;
        return Promise.reject(
          sqlError("ER_LOCK_DEADLOCK", 1213, "Deadlock found when trying to get lock"),
        );
      }

      return Promise.resolve([execute(sql, params, typeCast), selectedFields(sql)]);
    },
    end(): Promise<void> {
      return Promise.resolve();
    },
  };
}

function execute(
  sql: string,
  params: unknown[],
  typeCast: NonNullable<PoolCall["typeCast"]>,
): unknown[] {
  const createDb = /^CREATE DATABASE IF NOT EXISTS (`(?:[^`]|``)*`)$/.exec(sql);

  if (createDb?.[1]) {
    const name = unquote(createDb[1]);

    if (!databases.has(name)) databases.set(name, new Map());

    return [];
  }

  const drop = /^DROP TABLE IF EXISTS (`(?:[^`]|``)*`)\.(`(?:[^`]|``)*`)$/.exec(sql);

  if (drop?.[1] && drop[2]) {
    const db = mustDatabase(unquote(drop[1]));

    db.delete(unquote(drop[2]));

    return [];
  }

  const create = /^CREATE TABLE (`(?:[^`]|``)*`)\.(`(?:[^`]|``)*`) \((.*)\)$/.exec(sql);

  if (create?.[1] && create[2] && create[3]) {
    const db = mustDatabase(unquote(create[1]));
    const table = unquote(create[2]);

    if (db.has(table))
      throw sqlError("ER_TABLE_EXISTS_ERROR", 1050, `Table '${table}' already exists`);

    db.set(table, { columns: create[3].split(", ").map(parseColumn), rows: [], nextId: 1 });

    return [];
  }

  const insert = /^INSERT INTO (`(?:[^`]|``)*`)\.(`(?:[^`]|``)*`) \((.*)\) VALUES (.*)$/.exec(sql);

  if (insert?.[1] && insert[2] && insert[3] && insert[4]) {
    insertRows(unquote(insert[1]), unquote(insert[2]), splitIdents(insert[3]), insert[4], params);

    return [];
  }

  if (sql.startsWith("RENAME TABLE ")) {
    renameAll(sql.slice("RENAME TABLE ".length));

    return [];
  }

  const selected = /^SELECT \* FROM (`(?:[^`]|``)*`)\.(`(?:[^`]|``)*`)$/.exec(sql);

  if (selected?.[1] && selected[2]) {
    return project(mustTable(unquote(selected[1]), unquote(selected[2])), typeCast);
  }

  if (
    sql ===
    "SELECT 1 AS present FROM information_schema.tables WHERE table_schema = ? AND table_name = ? LIMIT 1"
  ) {
    const db = databases.get(String(params[0]));

    return db?.has(String(params[1])) ? [{ present: 1 }] : [];
  }

  if (
    sql ===
    "SELECT column_name AS name, column_comment AS type FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position"
  ) {
    const table = mustTable(String(params[0]), String(params[1]));

    return table.columns.map(({ name, sqlType }) => ({
      name,
      type: / COMMENT '(.*)'$/.exec(sqlType)?.[1] ?? "",
    }));
  }

  if (
    sql ===
    "SELECT COALESCE(data_length + index_length, 0) AS bytes FROM information_schema.tables WHERE table_schema = ? AND table_name = ?"
  ) {
    const table = databases.get(String(params[0]))?.get(String(params[1]));

    return table ? [{ bytes: byteSize(table) }] : [];
  }

  if (
    sql ===
    "SELECT table_name FROM information_schema.tables WHERE table_schema = ? AND LEFT(table_name, CHAR_LENGTH(?)) = ?"
  ) {
    const prefix = String(params[1]);
    const db = databases.get(String(params[0]));

    if (!db) return [];

    return [...db.keys()]
      .filter((name) => name.slice(0, prefix.length) === prefix)
      .sort()
      .map((name) => ({ table_name: name }));
  }

  throw new Error(`unexpected SQL: ${sql}`);
}

/** The metadata MySQL 8.4 sends for a native date or decimal column. */
function selectedFields(sql: string): unknown[] {
  const match = /^SELECT \* FROM (`(?:[^`]|``)*`)\.(`(?:[^`]|``)*`)$/.exec(sql);

  if (!match?.[1] || !match[2]) return [];

  const schema = unquote(match[1]);
  const orgTable = unquote(match[2]);

  return mustTable(schema, orgTable).columns.map(({ name, sqlType }) => {
    const size = /^decimal\((\d+),(\d+)\)/.exec(sqlType);
    const field = { name, orgName: name, schema, orgTable, flags: 0, decimals: 0 };

    if (size) {
      const [precision, scale] = [Number(size[1]), Number(size[2])];
      const columnLength = precision + 1 + (scale > 0 ? 1 : 0);

      return { ...field, columnType: 246, columnLength, decimals: scale };
    }

    if (sqlType.startsWith("datetime")) return { ...field, columnType: 12, columnLength: 26 };
    if (sqlType.startsWith("date")) return { ...field, columnType: 10, columnLength: 10 };

    return { ...field, columnType: 252, columnLength: 0 };
  });
}

function insertRows(
  schema: string,
  table: string,
  names: string[],
  values: string,
  params: unknown[],
): void {
  const found = mustTable(schema, table);
  const marks = placeholderCount(values);

  if (marks !== params.length) {
    throw new Error(`INSERT placeholders (${marks}) do not match params (${params.length})`);
  }

  if (names.length === 0 || params.length % names.length !== 0) {
    throw new Error(`INSERT width ${names.length} does not match params (${params.length})`);
  }

  for (let start = 0; start < params.length; start += names.length) {
    const row: Record<string, unknown> = {};

    for (const [index, name] of names.entries()) row[name] = params[start + index];

    for (const column of found.columns) {
      if (!column.generated) continue;

      row[column.name] = found.nextId;
      found.nextId += 1;
    }

    found.rows.push(row);
  }
}

function renameAll(body: string): void {
  const moves = body.split(", ").map((part) => {
    const match = /^(`(?:[^`]|``)*`)\.(`(?:[^`]|``)*`) TO (`(?:[^`]|``)*`)\.(`(?:[^`]|``)*`)$/.exec(
      part,
    );

    if (!match?.[1] || !match[2] || !match[3] || !match[4]) {
      throw new Error(`unexpected RENAME: ${part}`);
    }

    return {
      from: { schema: unquote(match[1]), table: unquote(match[2]) },
      to: { schema: unquote(match[3]), table: unquote(match[4]) },
    };
  });
  const planned = moves.map((move) => ({
    to: move.to,
    table: mustTable(move.from.schema, move.from.table),
    from: move.from,
  }));

  for (const move of planned) mustDatabase(move.from.schema).delete(move.from.table);

  for (const move of planned) {
    const db = mustDatabase(move.to.schema);

    if (db.has(move.to.table)) {
      throw sqlError("ER_TABLE_EXISTS_ERROR", 1050, `Table '${move.to.table}' already exists`);
    }

    db.set(move.to.table, move.table);
  }
}

function project(
  table: Table,
  typeCast: NonNullable<PoolCall["typeCast"]>,
): Record<string, unknown>[] {
  return table.rows.map((row) => {
    const out: Record<string, unknown> = {};

    for (const column of table.columns)
      out[column.name] = castCell(column, row[column.name], typeCast);

    return out;
  });
}

function castCell(
  column: ColumnDef,
  value: unknown,
  typeCast: NonNullable<PoolCall["typeCast"]>,
): unknown {
  const missing = value === undefined || value === null;

  if (column.sqlType === "boolean") {
    const raw = missing ? null : value === true || value === 1 || value === "1" ? "1" : "0";

    return typeCast(castField("TINY", 1, raw), () => (raw === null ? null : raw === "1" ? 1 : 0));
  }

  if (column.sqlType === "bigint") {
    const raw = missing ? null : cellText(value);

    return typeCast(castField("LONGLONG", 20, raw), () => (missing ? null : cellNumber(value)));
  }

  if (column.sqlType === "json") {
    const raw = missing ? null : cellText(value);
    const parsed = (): unknown => (raw === null ? null : (JSON.parse(raw) as unknown));

    if (mariaDbJson) return typeCast(castField("LONG_BLOB", raw?.length ?? 0, raw, "json"), parsed);

    return typeCast(castField("JSON", raw?.length ?? 0, raw), parsed);
  }

  if (column.sqlType === "double") {
    return typeCast(castField("DOUBLE", 22, missing ? null : cellText(value)), () => value ?? null);
  }

  if (column.sqlType.startsWith("datetime") && !missing) {
    const [whole, fraction = ""] = cellText(value).split(".");

    return typeCast(castField("DATETIME", 26, `${whole}.${fraction.padEnd(6, "0")}`), () => {
      throw new Error("a DATETIME reached the driver's Date parser");
    });
  }

  const text = missing ? null : cellText(value);

  return typeCast(castField("VAR_STRING", text?.length ?? 0, text), () => value ?? null);
}

function castField(
  type: string,
  length: number,
  raw: string | null,
  extendedFormat?: string,
): CastField {
  return {
    type,
    length,
    ...(extendedFormat === undefined ? {} : { extendedFormat }),
    string: () => raw,
  };
}

function byteSize(table: Table): number {
  if (table.rows.length === 0) return 0;

  const data = table.rows.map((row) => {
    const copy: Record<string, unknown> = {};

    for (const column of table.columns) {
      if (!column.generated) copy[column.name] = row[column.name] ?? null;
    }

    return copy;
  });

  return JSON.stringify(data).length;
}

function parseColumn(part: string): ColumnDef {
  const match = /^(`(?:[^`]|``)*`) (.+)$/.exec(part);

  if (!match?.[1] || !match[2]) throw new Error(`bad column: ${part}`);

  return {
    name: unquote(match[1]),
    sqlType: match[2].startsWith("bigint") ? "bigint" : match[2],
    generated: match[2].includes("auto_increment"),
  };
}

function splitIdents(list: string): string[] {
  return list === "" ? [] : list.split(", ").map(unquote);
}

function unquote(token: string): string {
  if (!token.startsWith("`") || !token.endsWith("`"))
    throw new Error(`unquoted identifier: ${token}`);

  return token.slice(1, -1).replaceAll("``", "`");
}

function mustDatabase(name: string): Map<string, Table> {
  const db = databases.get(name);

  if (!db) throw sqlError("ER_BAD_DB_ERROR", 1049, `Unknown database '${name}'`);

  return db;
}

function mustTable(schema: string, table: string): Table {
  const found = mustDatabase(schema).get(table);

  if (!found) throw sqlError("ER_NO_SUCH_TABLE", 1146, `Table '${schema}.${table}' doesn't exist`);

  return found;
}

function placeholderCount(values: string): number {
  let count = 0;

  for (let index = 0; index < values.length; index += 1) {
    if (values[index] === "?") count += 1;
  }

  return count;
}

function cellText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }

  throw new Error(`mock cannot encode ${typeof value}`);
}

function cellNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value !== "") return Number(value);

  throw new Error(`mock cannot number ${typeof value}`);
}

function databaseFromUri(uri: string | undefined): string | undefined {
  if (uri === undefined || uri === "") return undefined;

  try {
    const path = new URL(uri).pathname.replace(/^\//, "");

    return path === "" ? undefined : decodeURIComponent(path);
  } catch {
    return undefined;
  }
}

function sqlError(code: string, errno: number, message: string): Error {
  const error = new Error(message);

  return Object.assign(error, { code, errno });
}
