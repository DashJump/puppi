/**
 * Calls `@google-cloud/bigquery`. Tests pass another `BigQueryDriver`.
 */

import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  BigQuery,
  BigQueryDate,
  BigQueryDatetime,
  BigQueryTimestamp,
  type JobLoadMetadata,
  type Table,
} from "@google-cloud/bigquery";
import { nativeRows } from "@puppi/adapter-storage";
import type { Row, Rows } from "@puppi/sdk";

/** One column in a load job or a `CREATE OR REPLACE` statement. */
export interface Field {
  name: string;
  type: string;
  mode: "NULLABLE";
  description?: string;
  precision?: string;
  scale?: string;
}

export interface LoadRequest {
  sourceFormat: "NEWLINE_DELIMITED_JSON";
  writeDisposition: "WRITE_TRUNCATE";
  location: string;
  fields: Field[];
  lines: AsyncIterable<string>;
}

/** The BigQuery calls the adapter makes. */
export interface BigQueryDriver {
  ensureDataset(dataset: string, location: string): Promise<void>;
  load(dataset: string, table: string, request: LoadRequest): Promise<void>;
  replaceEmpty(dataset: string, table: string, fields: Field[], location: string): Promise<void>;
  read(dataset: string, table: string): Promise<Rows>;
  fields(dataset: string, table: string): Promise<Pick<Field, "name" | "description">[]>;
  bytes(dataset: string, table: string): Promise<number | null>;
  drop(dataset: string, table: string): Promise<void>;
  listTables(dataset: string): Promise<string[]>;
  query(sql: string, params: unknown[], location: string): Promise<Rows>;
  close(): Promise<void>;
}

interface ServiceAccount {
  client_email: string;
  private_key: string;
}

export interface BigQuerySettings {
  projectId: string;
  dataset: string;
  location: string;
  credentials: ServiceAccount & Record<string, unknown>;
}

/** Binding config and the service-account secret, checked before any request. */
export function clientOptions(
  config: Record<string, unknown>,
  secrets: Record<string, string>,
): BigQuerySettings {
  if (config["credentials"] !== undefined && config["credentials"] !== "") {
    throw new Error(
      "bigquery credentials are a secret; set secret_refs.credentials, not config.credentials",
    );
  }

  return {
    projectId: required(config, "project_id"),
    dataset: required(config, "dataset"),
    location: required(config, "location"),
    credentials: serviceAccount(secrets["credentials"] ?? ""),
  };
}

function required(config: Record<string, unknown>, key: string): string {
  const value = config[key];

  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`bigquery ${key} is required`);
  }

  return value;
}

function serviceAccount(raw: string): ServiceAccount & Record<string, unknown> {
  if (raw.trim() === "") {
    throw new Error("bigquery credentials are empty; set secret_refs.credentials");
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("bigquery credentials are not JSON");
  }

  if (!isAccount(parsed)) {
    throw new Error("bigquery credentials need client_email and private_key");
  }

  return parsed;
}

function isAccount(value: unknown): value is ServiceAccount & Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;

  const record = value as Record<string, unknown>;

  return (
    typeof record["client_email"] === "string" &&
    record["client_email"] !== "" &&
    typeof record["private_key"] === "string" &&
    record["private_key"] !== ""
  );
}

/**
 * The REST API returns INT64 as a decimal string. A safe integer becomes a
 * number so a later read matches the value that was written. A wider integer
 * stays the decimal string.
 */
export function integerFromApi(value: string): number | string {
  const parsed = Number(value);

  return Number.isSafeInteger(parsed) && String(parsed) === value ? parsed : value;
}

const ROW_OPTIONS = {
  parseJSON: true,
  wrapIntegers: { integerTypeCastFunction: integerFromApi },
} as const;

/**
 * Rows with the client's date and `Big` objects as text, and the types those
 * objects name. A column of nulls has no object, so it has no type.
 */
export function typedRows(rows: Row[]): Rows {
  const types = new Map<string, string>();

  for (const row of rows) {
    for (const [name, value] of Object.entries(row)) {
      const found = exactText(value);

      if (!found) continue;

      types.set(name, found.type);
      row[name] = found.text;
    }
  }

  return nativeRows(
    rows,
    [...types].map(([name, type]) => ({ name, type })),
  );
}

function isBigQueryDecimal(value: unknown): value is { toFixed(): string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "toFixed" in value &&
    typeof value.toFixed === "function"
  );
}

function exactText(value: unknown): { type: string; text: string } | undefined {
  if (value instanceof BigQueryDate) return { type: "date", text: value.value };
  if (value instanceof BigQueryDatetime) return { type: "timestamp", text: value.value };
  if (value instanceof BigQueryTimestamp) return { type: "timestamptz", text: value.value };
  // A `Big`, whose class the client does not export. `String(big)` is `1e-7` for a small value.
  if (isBigQueryDecimal(value)) return { type: "decimal", text: value.toFixed() };

  return undefined;
}

/** `CREATE OR REPLACE` for a table with no rows. Identifiers are backtick-quoted. */
export function emptyTableSql(
  project: string,
  dataset: string,
  table: string,
  fields: readonly Field[],
): string {
  const columns = fields.map((field) => `${quote(field.name)} ${field.type}`).join(", ");

  return `CREATE OR REPLACE TABLE ${quote(project)}.${quote(dataset)}.${quote(table)} (${columns})`;
}

function quote(identifier: string): string {
  return `\`${identifier.replaceAll("`", "``")}\``;
}

/** HTTP status from a client error. Google sets `code`. `status` is the same number. */
export function httpStatus(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;

  const record = error as { status?: unknown; code?: unknown };

  if (typeof record.status === "number" && Number.isInteger(record.status)) return record.status;
  if (typeof record.code === "number" && Number.isInteger(record.code)) return record.code;

  return null;
}

/** Copies a numeric Google `code` onto `status`, which is what retry classification reads. */
export function withStatus(error: unknown): unknown {
  if (!error || typeof error !== "object") return error;

  const record = error as { code?: unknown; status?: unknown };

  if (
    typeof record.status !== "number" &&
    typeof record.code === "number" &&
    Number.isInteger(record.code)
  ) {
    Object.assign(record, { status: record.code });
  }

  return error;
}

async function settle<T>(body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (error) {
    throw withStatus(error);
  }
}

/** `@google-cloud/bigquery` behind `BigQueryDriver`. */
export class GoogleBigQueryDriver implements BigQueryDriver {
  private readonly project: string;
  private readonly location: string;
  private readonly client: BigQuery;

  constructor(settings: BigQuerySettings) {
    this.project = settings.projectId;
    this.location = settings.location;
    this.client = new BigQuery({
      projectId: settings.projectId,
      location: settings.location,
      credentials: settings.credentials,
    });
  }

  /**
   * Creates the dataset in `location`. Two writes can create it together.
   * 409 means it is already there.
   */
  async ensureDataset(dataset: string, location: string): Promise<void> {
    try {
      await this.client.dataset(dataset, { location }).create({ location });
    } catch (error) {
      if (httpStatus(error) === 409) return;

      throw withStatus(error);
    }
  }

  /**
   * `table.insert()` is the streaming API and can write the same row twice
   * when a call is retried. This is a load job: `WRITE_TRUNCATE` replaces
   * the table when the job completes.
   */
  async load(dataset: string, table: string, request: LoadRequest): Promise<void> {
    const metadata: JobLoadMetadata = {
      sourceFormat: request.sourceFormat,
      writeDisposition: request.writeDisposition,
      schema: {
        fields: request.fields,
      },
    };
    const handle = this.handle(dataset, table);

    await settle(async () => {
      await pipeline(
        Readable.from(bytes(request.lines), { objectMode: false }),
        handle.createWriteStream(metadata),
      );
    });
  }

  async replaceEmpty(
    dataset: string,
    table: string,
    fields: Field[],
    location: string,
  ): Promise<void> {
    await this.query(emptyTableSql(this.project, dataset, table, fields), [], location);
  }

  async read(dataset: string, table: string): Promise<Rows> {
    return settle(async () => {
      const [rows] = await this.handle(dataset, table).getRows(ROW_OPTIONS);

      return typedRows(rows as Row[]);
    });
  }

  async fields(dataset: string, table: string): Promise<Pick<Field, "name" | "description">[]> {
    return settle(async () => {
      const [metadata] = await this.handle(dataset, table).getMetadata();
      const fields = (metadata.schema?.fields ?? []) as { name: string; description?: string }[];

      return fields;
    });
  }

  async bytes(dataset: string, table: string): Promise<number | null> {
    return settle(async () => {
      const [metadata] = await this.handle(dataset, table).getMetadata();
      const raw = metadata.numBytes;

      if (typeof raw !== "string" && typeof raw !== "number") return null;

      const parsed = Number(raw);

      return Number.isFinite(parsed) ? parsed : null;
    });
  }

  async drop(dataset: string, table: string): Promise<void> {
    try {
      await this.handle(dataset, table).delete();
    } catch (error) {
      if (httpStatus(error) === 404) return;

      throw withStatus(error);
    }
  }

  async listTables(dataset: string): Promise<string[]> {
    return settle(async () => {
      const [tables] = await this.client.dataset(dataset, { location: this.location }).getTables();

      return tables.map((table) => table.id ?? "").filter((id) => id !== "");
    });
  }

  async query(sql: string, params: unknown[], location: string): Promise<Rows> {
    return settle(async () => {
      const [rows] = await this.client.query({
        query: sql,
        location,
        ...ROW_OPTIONS,
        ...(params.length > 0 ? { params } : {}),
      });

      return typedRows(rows as Row[]);
    });
  }

  async close(): Promise<void> {
    return undefined;
  }

  private handle(dataset: string, table: string): Table {
    return this.client.dataset(dataset, { location: this.location }).table(table);
  }
}

async function* bytes(lines: AsyncIterable<string>): AsyncGenerator<Buffer> {
  for await (const line of lines) yield Buffer.from(line);
}
