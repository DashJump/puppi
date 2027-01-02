import type { Row } from "@puppi/sdk";

import type { IngestBatch, KustoDriver } from "../src/driver.js";

export interface Recorded {
  kind: "query" | "management" | "ingest";
  database: string;
  text: string;
  bytes?: number;
}

/** An in-memory cluster that understands the commands this adapter sends. */
export class MemoryKusto implements KustoDriver {
  readonly calls: Recorded[] = [];
  failIngest = false;
  private readonly tables = new Map<string, { rows: Row[]; doc: string }>();

  async query(database: string, kql: string): Promise<Row[]> {
    this.calls.push({ kind: "query", database, text: kql });

    let parsed: Scanned;

    try {
      parsed = scanIdent(kql, 0);
    } catch (error) {
      throw new Error(`unsupported query: ${kql}`, { cause: error });
    }

    if (parsed.end !== kql.length) throw new Error(`unsupported query: ${kql}`);

    return this.rows(parsed.value);
  }

  async management(database: string, command: string): Promise<Row[]> {
    this.calls.push({ kind: "management", database, text: command });

    if (command.startsWith(".show tables | where TableName == ")) {
      const name = readString(command, "TableName == ");

      if (command.endsWith(" | project DocString")) {
        return [{ DocString: this.tables.get(name)?.doc ?? "" }];
      }

      return this.tables.has(name) ? [{ TableName: name }] : [];
    }

    if (command.startsWith(".show tables | where TableName startswith ")) {
      const prefix = readString(command, "TableName startswith ");
      const also = readString(command, " or TableName == ");

      return [...this.tables.keys()]
        .filter((name) => name.startsWith(prefix) || name === also)
        .map((TableName) => ({ TableName }));
    }

    if (command.startsWith(".drop table ")) {
      this.tables.delete(idents(command)[0] ?? "");
      return [];
    }

    if (command.includes(" ingestion json mapping ")) {
      acceptMapping(command);
      return [];
    }

    if (command.startsWith(".create table ")) {
      const name = idents(command)[0];

      if (!name) throw new Error(`missing table in ${command}`);
      if (this.tables.has(name)) throw new Error(`table ${name} already exists`);

      this.tables.set(name, {
        rows: [],
        doc: command.includes("docstring=") ? readString(command, "docstring=") : "",
      });
      return [];
    }

    if (command.startsWith(".rename tables ")) return this.rename(idents(command));

    if (command.startsWith(".rename table ")) {
      const [from, to] = idents(command);

      if (!from || !to) throw new Error(`missing rename in ${command}`);

      return this.rename([from, to]);
    }

    throw new Error(`unsupported command: ${command}`);
  }

  async ingest(batch: IngestBatch): Promise<void> {
    this.calls.push({
      kind: "ingest",
      database: batch.database,
      text: batch.table,
      bytes: Buffer.byteLength(batch.lines),
    });

    if (this.failIngest) throw new Error("ingest rejected");

    const rows = batch.lines.split("\n").map((line) => JSON.parse(line) as Row);
    const existing = this.tables.get(batch.table);

    if (!existing) throw new Error(`missing table ${batch.table}`);

    // The cluster stores a missing string as "". Only typed columns are modelled.
    const text = existing.doc === "" ? [] : (JSON.parse(existing.doc) as { name: string }[]);

    for (const row of rows) for (const { name } of text) row[name] ??= "";

    existing.rows.push(...rows);
  }

  async close(): Promise<void> {}

  private rows(name: string): Row[] {
    const table = this.tables.get(name);

    if (!table) throw new Error(`missing table ${name}`);

    return table.rows.map((row) => structuredClone(row));
  }

  private rename(names: string[]): Row[] {
    if (names.length % 2 !== 0) throw new Error(`uneven rename: ${names.join(", ")}`);

    const next = new Map(this.tables);

    for (let index = 0; index < names.length; index += 2) {
      const from = names[index];
      const to = names[index + 1];

      if (!from || !to || !next.has(from)) throw new Error(`missing table ${from}`);

      const table = next.get(from)!;

      next.delete(from);
      next.set(to, table);
    }

    this.tables.clear();

    for (const [name, table] of next) this.tables.set(name, table);

    return [];
  }
}

interface Scanned {
  value: string;
  end: number;
}

export function kustoString(literal: string): string {
  const parsed = scanString(literal, 0);

  if (parsed.end !== literal.length) throw new Error("trailing text after kusto string");

  return parsed.value;
}

function idents(command: string): string[] {
  const names: string[] = [];

  for (let index = 0; index < command.length; index++) {
    const char = command[index];

    if (
      char === "'" ||
      char === '"' ||
      (char === "@" && (command[index + 1] === "'" || command[index + 1] === '"'))
    ) {
      index = scanString(command, index).end - 1;
      continue;
    }

    if (char !== "[") continue;

    const ident = scanIdent(command, index);

    names.push(ident.value);
    index = ident.end - 1;
  }

  return names;
}

function readString(command: string, marker: string): string {
  const at = command.indexOf(marker);

  if (at < 0) throw new Error(`missing ${marker}`);

  let index = at + marker.length;

  while (command[index] === " ") index += 1;

  return scanString(command, index).value;
}

function acceptMapping(command: string): void {
  const marker = " ingestion json mapping ";
  const at = command.indexOf(marker);

  if (at < 0) throw new Error("missing ingestion mapping");

  let index = scanString(command, at + marker.length).end;

  while (command[index] === " ") index += 1;

  const body = scanString(command, index);

  if (body.end !== command.length) throw new Error("kusto mapping command is truncated");

  let mapping: unknown;

  try {
    mapping = JSON.parse(body.value);
  } catch (error) {
    throw new Error("kusto mapping command is not JSON", { cause: error });
  }

  if (!Array.isArray(mapping)) throw new Error("kusto mapping command is not a JSON array");
}

function scanIdent(text: string, index: number): Scanned {
  if (text[index] !== "[") throw new Error("expected [");

  const inner = scanString(text, index + 1);

  if (text[inner.end] !== "]") throw new Error("expected ]");

  return { value: inner.value, end: inner.end + 1 };
}

function scanString(text: string, index: number): Scanned {
  let cursor = index;
  let verbatim = false;

  if (text[cursor] === "@") {
    verbatim = true;
    cursor += 1;
  }

  const quote = text[cursor];

  if (quote !== "'" && quote !== '"') throw new Error("expected a kusto string");

  cursor += 1;

  let value = "";

  while (cursor < text.length) {
    const char = text[cursor] ?? "";

    if (verbatim) {
      if (char === quote) {
        if (text[cursor + 1] === quote) {
          value += quote;
          cursor += 2;
          continue;
        }

        return { value, end: cursor + 1 };
      }

      if (char === "\n" || char === "\r") break;

      value += char;
      cursor += 1;
      continue;
    }

    if (char === "\\") {
      const decoded = decodeEscape(text, cursor);

      value += decoded.value;
      cursor = decoded.end;
      continue;
    }

    if (char === quote) return { value, end: cursor + 1 };

    if (char === "\n" || char === "\r") break;

    value += char;
    cursor += 1;
  }

  throw new Error("unterminated kusto string");
}

function decodeEscape(text: string, index: number): Scanned {
  const next = text[index + 1];

  if (next === undefined) throw new Error("unterminated kusto string");

  switch (next) {
    case "'":
    case '"':
    case "\\":
      return { value: next, end: index + 2 };
    case "n":
      return { value: "\n", end: index + 2 };
    case "r":
      return { value: "\r", end: index + 2 };
    case "t":
      return { value: "\t", end: index + 2 };
    case "b":
      return { value: "\b", end: index + 2 };
    case "f":
      return { value: "\f", end: index + 2 };
    case "a":
      return { value: "\u0007", end: index + 2 };
    case "v":
      return { value: "\v", end: index + 2 };
    default:
      throw new Error("invalid kusto escape");
  }
}
