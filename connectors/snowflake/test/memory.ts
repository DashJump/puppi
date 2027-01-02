/**
 * In-memory stand-in for the Snowflake driver. It applies the statements
 * this adapter sends and never opens a connection.
 */

import type { SnowflakeSession } from "../src/index.js";

interface ColumnDef {
  name: string;
  type: string;
  comment: string | undefined;
}

interface Table {
  columns: ColumnDef[];
  rows: Record<string, unknown>[];
}

interface Qualified {
  database: string;
  schema: string;
  table: string;
}

export class MemorySnowflake implements SnowflakeSession {
  readonly statements: { sql: string; binds: readonly unknown[] }[] = [];
  private readonly schemas = new Set<string>();
  private readonly tables = new Map<string, Table>();

  async execute(sql: string, binds: readonly unknown[] = []): Promise<Record<string, unknown>[]> {
    this.statements.push({ sql, binds });

    const lowered = sql.toLowerCase();

    if (lowered.startsWith("create schema if not exists ")) {
      return this.createSchema(sql, "create schema if not exists ".length);
    }

    if (lowered.startsWith("create or replace table ")) {
      return this.createTable(sql, "create or replace table ".length);
    }

    if (lowered.startsWith("insert into ")) return this.insert(sql, binds);

    if (lowered.startsWith("alter table ")) return this.alter(sql);

    if (lowered.startsWith("drop table if exists ")) {
      return this.drop(sql, "drop table if exists ".length);
    }

    if (lowered.startsWith("select ")) return this.select(sql, binds);

    throw new Error(`unrecognized snowflake statement: ${sql}`);
  }

  async close(): Promise<void> {
    return undefined;
  }

  private createSchema(sql: string, offset: number): Record<string, unknown>[] {
    const parsed = parseName(sql, offset);
    const { database, schema } = schemaParts(parsed.name);

    this.schemas.add(schemaKey(database, schema));

    return [];
  }

  private createTable(sql: string, offset: number): Record<string, unknown>[] {
    const parsed = parseName(sql, offset);
    const located = tableParts(parsed.name);
    const key = schemaKey(located.database, located.schema);

    if (!this.schemas.has(key)) {
      throw new Error(`schema ${located.database}.${located.schema} does not exist`);
    }

    const body = columnBody(sql, parsed.end);
    const columns = parseColumns(body);

    this.tables.set(tableKey(located), { columns, rows: [] });

    return [];
  }

  private insert(sql: string, binds: readonly unknown[]): Record<string, unknown>[] {
    const valuesAt = sql.indexOf(" from values ");

    if (valuesAt < 0) throw new Error(`insert has no values clause: ${sql}`);

    const head = sql.slice(0, valuesAt);
    const selectAt = head.indexOf(" select ");

    if (selectAt < 0) throw new Error(`insert has no select: ${sql}`);

    const into = head.slice("insert into ".length, selectAt);
    const paren = into.lastIndexOf("(");
    const name = parseName(into, 0);
    const located = tableParts(name.name);
    const table = this.requireTable(located);
    const columnNames = quotedNames(into.slice(paren + 1, into.lastIndexOf(")")));
    const expressions = head.slice(selectAt + " select ".length).split(/, (?=COLUMN|PARSE|TO_)/);

    if (columnNames.join("\0") !== table.columns.map((column) => column.name).join("\0")) {
      throw new Error(`insert columns do not match ${located.table}`);
    }

    if (expressions.length !== table.columns.length) {
      throw new Error(`insert expressions do not match ${located.table}`);
    }

    const groups = placeholderGroups(sql.slice(valuesAt + " from values ".length));
    let offset = 0;

    for (const width of groups) {
      if (width !== table.columns.length) {
        throw new Error(`insert row width ${width} does not match ${located.table}`);
      }

      const rowBinds = binds.slice(offset, offset + width);
      const row: Record<string, unknown> = {};

      offset += width;

      for (let index = 0; index < table.columns.length; index += 1) {
        const column = table.columns[index];
        const expression = expressions[index];

        if (!column || expression === undefined) {
          throw new Error(`insert is missing column ${index}`);
        }

        const value = applyExpression(expression, rowBinds);

        checkValue(column, value);
        row[column.name] = value;
      }

      table.rows.push(row);
    }

    if (offset !== binds.length) throw new Error("insert bind count does not match the values");

    return [];
  }

  private alter(sql: string): Record<string, unknown>[] {
    const rest = sql.slice("alter table ".length);
    const swapAt = rest.toLowerCase().indexOf(" swap with ");

    if (swapAt !== -1) {
      const left = tableParts(parseName(rest, 0).name);
      const right = tableParts(parseName(rest, swapAt + " swap with ".length).name);
      const leftKey = tableKey(left);
      const rightKey = tableKey(right);
      const leftTable = this.tables.get(leftKey);
      const rightTable = this.tables.get(rightKey);

      if (!leftTable) throw missing(left.table);
      if (!rightTable) throw missing(right.table);

      this.tables.set(leftKey, rightTable);
      this.tables.set(rightKey, leftTable);

      return [];
    }

    const renameAt = rest.toLowerCase().indexOf(" rename to ");

    if (renameAt === -1) throw new Error(`unrecognized alter: ${sql}`);

    const source = tableParts(parseName(rest, 0).name);
    const renamed = parseName(rest, renameAt + " rename to ".length).name;
    const nextName = renamed[0];

    if (renamed.length !== 1 || !nextName) throw new Error(`rename target is not one name: ${sql}`);

    const sourceKey = tableKey(source);
    const table = this.tables.get(sourceKey);

    if (!table) throw missing(source.table);

    const target = { ...source, table: nextName };
    const targetKey = tableKey(target);

    if (this.tables.has(targetKey)) {
      throw Object.assign(new Error(`Object '${nextName}' already exists.`), {
        code: "002002",
        sqlState: "42710",
      });
    }

    this.tables.delete(sourceKey);
    this.tables.set(targetKey, table);

    return [];
  }

  private drop(sql: string, offset: number): Record<string, unknown>[] {
    const located = tableParts(parseName(sql, offset).name);

    this.tables.delete(tableKey(located));

    return [];
  }

  private select(sql: string, binds: readonly unknown[]): Record<string, unknown>[] {
    const lowered = sql.toLowerCase();

    if (lowered.startsWith("select * from ")) {
      const located = tableParts(parseName(sql, "select * from ".length).name);

      return this.requireTable(located).rows.map((row) => ({ ...row }));
    }

    const fromAt = lowered.indexOf(" from ");

    if (fromAt < 0) throw new Error(`select has no from: ${sql}`);

    const catalog = parseName(sql, fromAt + " from ".length).name;
    const database = catalogDatabase(catalog);
    const schema = boundString(binds, 0);

    if (catalog.at(-1) === "COLUMNS") {
      const table = this.requireTable({ database, schema, table: boundString(binds, 1) });

      return table.columns.flatMap(({ name, comment }) =>
        comment === undefined ? [] : [{ name, type: comment }],
      );
    }

    if (lowered.includes('bytes as "bytes"')) {
      const table = this.tables.get(tableKey({ database, schema, table: boundString(binds, 1) }));

      return table ? [{ bytes: JSON.stringify(table.rows).length }] : [];
    }

    const names = [...this.tables.keys()]
      .map((key) => JSON.parse(key) as [string, string, string])
      .filter(([rowDatabase, rowSchema]) => rowDatabase === database && rowSchema === schema)
      .map(([, , name]) => name);

    if (lowered.includes("startswith(")) {
      const prefix = boundString(binds, 1);

      return names.filter((name) => name.startsWith(prefix)).map((name) => ({ name }));
    }

    const wanted = boundString(binds, 1);

    return names.filter((name) => name === wanted).map((name) => ({ name }));
  }

  private requireTable(located: Qualified): Table {
    const table = this.tables.get(tableKey(located));

    if (!table) throw missing(located.table);

    return table;
  }
}

function missing(name: string): Error {
  return Object.assign(new Error(`Object '${name}' does not exist or not authorized.`), {
    code: "002003",
    sqlState: "42S02",
  });
}

function parseName(input: string, start: number): { name: string[]; end: number } {
  const name: string[] = [];
  let index = skipSpace(input, start);

  while (index < input.length) {
    const quoted = input[index] === '"';

    if (quoted) {
      let value = "";
      index += 1;

      while (index < input.length) {
        if (input[index] === '"') {
          if (input[index + 1] === '"') {
            value += '"';
            index += 2;
            continue;
          }

          index += 1;
          break;
        }

        value += input[index];
        index += 1;
      }

      name.push(value);
    } else {
      const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(input.slice(index));

      if (!match) break;

      name.push(match[0].toUpperCase());
      index += match[0].length;
    }

    if (input[index] !== ".") break;

    index += 1;
  }

  if (name.length === 0) throw new Error(`expected a name at ${start} in ${input}`);

  return { name, end: index };
}

function schemaParts(parts: string[]): { database: string; schema: string } {
  if (parts.length === 2) return { database: parts[0] ?? "", schema: parts[1] ?? "" };
  if (parts.length === 1) return { database: "", schema: parts[0] ?? "" };

  throw new Error(`expected a schema name, got ${parts.join(".")}`);
}

function tableParts(parts: string[]): Qualified {
  if (parts.length === 3) {
    return { database: parts[0] ?? "", schema: parts[1] ?? "", table: parts[2] ?? "" };
  }

  if (parts.length === 2) return { database: "", schema: parts[0] ?? "", table: parts[1] ?? "" };

  throw new Error(`expected a table name, got ${parts.join(".")}`);
}

function catalogDatabase(parts: string[]): string {
  const schemaIndex = parts.findIndex((part) => part.toUpperCase() === "INFORMATION_SCHEMA");

  if (schemaIndex < 0) throw new Error(`expected information_schema, got ${parts.join(".")}`);

  return schemaIndex === 1 ? (parts[0] ?? "") : "";
}

function columnBody(sql: string, nameEnd: number): string {
  const open = sql.indexOf("(", nameEnd);
  const close = sql.lastIndexOf(")");

  if (open < 0 || close < open) throw new Error(`no column list in ${sql}`);

  return sql.slice(open + 1, close);
}

function parseColumns(body: string): ColumnDef[] {
  const columns: ColumnDef[] = [];

  for (const match of body.matchAll(
    /"((?:[^"]|"")*)"\s+(NUMBER\(\d+,\d+\)|TIMESTAMP_TZ\(9\)|TIMESTAMP_NTZ\(9\)|DATE|FLOAT|BOOLEAN|VARIANT|VARCHAR)(?:\s+COMMENT\s+'([^']*)')?/gi,
  )) {
    columns.push({
      name: (match[1] ?? "").replaceAll('""', '"'),
      type: (match[2] ?? "").toUpperCase(),
      comment: match[3],
    });
  }

  if (columns.length === 0) throw new Error(`no columns in (${body})`);

  return columns;
}

function quotedNames(list: string): string[] {
  return [...list.matchAll(/"((?:[^"]|"")*)"/g)].map((match) =>
    (match[1] ?? "").replaceAll('""', '"'),
  );
}

function placeholderGroups(values: string): number[] {
  const groups: number[] = [];
  let count = 0;
  let inside = false;

  for (const character of values) {
    if (character === "(") {
      inside = true;
      count = 0;
    } else if (character === "?" && inside) {
      count += 1;
    } else if (character === ")") {
      groups.push(count);
      inside = false;
    }
  }

  return groups;
}

function applyExpression(expression: string, rowBinds: readonly unknown[]): unknown {
  const match =
    /^(?:COLUMN|PARSE_JSON\(COLUMN|TO_NUMBER\(COLUMN|TO_DATE\(COLUMN|TO_TIMESTAMP_N?TZ\(COLUMN)(\d+)/.exec(
      expression.trim(),
    );
  const position = match?.[1];

  if (!position) throw new Error(`unrecognized select expression: ${expression}`);

  const value = rowBinds[Number(position) - 1];

  if (!expression.trim().startsWith("PARSE_JSON")) return value ?? null;
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new Error("PARSE_JSON expects a string bind");

  return JSON.parse(value) as unknown;
}

function checkValue(column: ColumnDef, value: unknown): void {
  if (value === null || column.type === "VARIANT") return;

  const ok =
    (/^(VARCHAR|DATE|TIMESTAMP.*|NUMBER.*[1-9]\))$/.test(column.type) &&
      typeof value === "string") ||
    ((column.type === "NUMBER(38,0)" || column.type === "FLOAT") && typeof value === "number") ||
    (column.type === "BOOLEAN" && typeof value === "boolean");

  if (!ok) throw new Error(`${column.type} column ${column.name} received ${typeof value}`);
}

function boundString(binds: readonly unknown[], index: number): string {
  const value = binds[index];

  if (typeof value !== "string") throw new Error(`bind ${index} is not a string`);

  return value;
}

function schemaKey(database: string, schema: string): string {
  return JSON.stringify([database, schema]);
}

function tableKey(located: Qualified): string {
  return JSON.stringify([located.database, located.schema, located.table]);
}

function skipSpace(input: string, start: number): number {
  let index = start;

  while (input[index] === " ") index += 1;

  return index;
}
