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
  private readonly tables = new Map<string, Row[]>();

  async query(database: string, kql: string): Promise<Row[]> {
    this.calls.push({ kind: "query", database, text: kql });

    const [name, ...rest] = idents(kql);

    if (!name || rest.length > 0 || kql !== `['${name.replaceAll("'", "''")}']`) {
      throw new Error(`unsupported query: ${kql}`);
    }

    return this.rows(name);
  }

  async management(database: string, command: string): Promise<Row[]> {
    this.calls.push({ kind: "management", database, text: command });

    if (command.startsWith(".show tables | where TableName == ")) {
      const name = readString(command, "TableName == ");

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

    if (command.includes(" ingestion json mapping ")) return [];

    if (command.startsWith(".create table ")) {
      const name = idents(command)[0];

      if (!name) throw new Error(`missing table in ${command}`);
      if (this.tables.has(name)) throw new Error(`table ${name} already exists`);

      this.tables.set(name, []);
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

    existing.push(...rows);
  }

  async close(): Promise<void> {}

  private rows(name: string): Row[] {
    const rows = this.tables.get(name);

    if (!rows) throw new Error(`missing table ${name}`);

    return rows.map((row) => structuredClone(row));
  }

  private rename(names: string[]): Row[] {
    if (names.length % 2 !== 0) throw new Error(`uneven rename: ${names.join(", ")}`);

    const next = new Map(this.tables);

    for (let index = 0; index < names.length; index += 2) {
      const from = names[index];
      const to = names[index + 1];

      if (!from || !to || !next.has(from)) throw new Error(`missing table ${from}`);

      const rows = next.get(from) ?? [];

      next.delete(from);
      next.set(to, rows);
    }

    this.tables.clear();

    for (const [name, rows] of next) this.tables.set(name, rows);

    return [];
  }
}

function idents(command: string): string[] {
  return [...command.matchAll(/\['((?:[^']|'')*)'\]/g)].map((match) =>
    (match[1] ?? "").replaceAll("''", "'"),
  );
}

function readString(command: string, marker: string): string {
  const at = command.indexOf(marker);

  if (at < 0) throw new Error(`missing ${marker}`);

  const start = at + marker.length;

  if (command[start] !== "'") throw new Error(`expected a string after ${marker}`);

  let value = "";

  for (let index = start + 1; index < command.length; index++) {
    const char = command[index];

    if (char === "'" && command[index + 1] === "'") {
      value += "'";
      index += 1;
      continue;
    }

    if (char === "'") return value;

    value += char ?? "";
  }

  throw new Error(`unterminated string after ${marker}`);
}
