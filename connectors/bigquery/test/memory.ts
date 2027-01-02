import type { Row } from "@puppi/sdk";

import type { BigQueryDriver, Field, LoadRequest } from "../src/driver.js";

interface Stored {
  rows: Row[];
  bytes: number;
  fields: Field[];
}

export interface RecordedLoad {
  dataset: string;
  table: string;
  sourceFormat: LoadRequest["sourceFormat"];
  writeDisposition: LoadRequest["writeDisposition"];
  location: string;
  fields: Field[];
  ndjson: string;
}

/** An in-memory BigQuery. A load replaces the table after the body is read. */
export class MemoryDriver implements BigQueryDriver {
  readonly loads: RecordedLoad[] = [];
  readonly empties: { dataset: string; table: string; fields: Field[]; location: string }[] = [];
  readonly ensured: { dataset: string; location: string }[] = [];
  readonly queries: { sql: string; params: unknown[]; location: string }[] = [];
  nextQuery: Row[] = [];

  private readonly datasets = new Set<string>();
  private readonly tables = new Map<string, Stored>();

  async ensureDataset(dataset: string, location: string): Promise<void> {
    this.datasets.add(dataset);
    this.ensured.push({ dataset, location });
  }

  async load(dataset: string, table: string, request: LoadRequest): Promise<void> {
    const chunks: string[] = [];

    for await (const line of request.lines) chunks.push(line);

    const ndjson = chunks.join("");
    const rows =
      ndjson === ""
        ? []
        : ndjson
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line) as Row);

    this.tables.set(key(dataset, table), {
      rows,
      bytes: Buffer.byteLength(ndjson),
      fields: request.fields,
    });
    this.loads.push({
      dataset,
      table,
      sourceFormat: request.sourceFormat,
      writeDisposition: request.writeDisposition,
      location: request.location,
      fields: request.fields,
      ndjson,
    });
  }

  async replaceEmpty(
    dataset: string,
    table: string,
    fields: Field[],
    location: string,
  ): Promise<void> {
    this.tables.set(key(dataset, table), { rows: [], bytes: 0, fields });
    this.empties.push({ dataset, table, fields, location });
  }

  async read(dataset: string, table: string): Promise<Row[]> {
    const found = this.tables.get(key(dataset, table));

    if (!found) {
      throw Object.assign(new Error(`bigquery table ${table} is missing`), { code: 404 });
    }

    return found.rows;
  }

  async fields(dataset: string, table: string): Promise<Field[]> {
    return this.tables.get(key(dataset, table))?.fields ?? [];
  }

  async bytes(dataset: string, table: string): Promise<number | null> {
    return this.tables.get(key(dataset, table))?.bytes ?? null;
  }

  async drop(dataset: string, table: string): Promise<void> {
    this.tables.delete(key(dataset, table));
  }

  async listTables(dataset: string): Promise<string[]> {
    if (!this.datasets.has(dataset)) {
      throw Object.assign(new Error(`bigquery dataset ${dataset} is missing`), { code: 404 });
    }

    const prefix = `${dataset}/`;

    return [...this.tables.keys()]
      .filter((name) => name.startsWith(prefix))
      .map((name) => name.slice(prefix.length));
  }

  async query(sql: string, params: unknown[], location: string): Promise<Row[]> {
    this.queries.push({ sql, params, location });

    return this.nextQuery;
  }

  async close(): Promise<void> {
    return undefined;
  }
}

function key(dataset: string, table: string): string {
  return `${dataset}/${table}`;
}
