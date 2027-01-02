/**
 * `@puppi/adapter-bigquery` stores one materialization as one table.
 * `prefix.name` is the table `prefix__name` in the configured dataset.
 */

import {
  baseType,
  commitStorageRef,
  fitsNative,
  isPageKey,
  nativeRows,
  PAGE_MARK,
  pageIndexRef,
  pageStorageRef,
  parseStorageRef,
  RowDigest,
  type StorageRef,
  textColumns,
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

import connector from "./define.js";
import {
  type BigQueryDriver,
  clientOptions,
  type Field,
  GoogleBigQueryDriver,
  httpStatus,
  type LoadRequest,
  withStatus,
} from "./driver.js";

export default connector;

export type { Column, Row, WriteResult };

export type { BigQueryDriver, Field, LoadRequest };

/** Replaces the `@google-cloud/bigquery` client. */
export interface ClientOptions {
  driver?: BigQueryDriver;
}

/** `prefix.name` becomes `prefix__name`. A BigQuery table id cannot contain a dot. */
function tableId(ref: StorageRef): string {
  return `${ref.prefix}__${ref.name}`;
}

const EMPTY_FIELD: Field = { name: "_empty", type: "BOOL", mode: "NULLABLE" };

export class Client implements Destination {
  private readonly dataset: string;
  private readonly location: string;
  private readonly driver: BigQueryDriver;

  constructor(
    config: Record<string, unknown>,
    secrets: Record<string, string> = {},
    options: ClientOptions = {},
  ) {
    const settings = clientOptions(config, secrets);

    this.dataset = settings.dataset;
    this.location = settings.location;
    this.driver = options.driver ?? new GoogleBigQueryDriver(settings);
  }

  /**
   * Creates `storageRef` from `rows`, replacing that table.
   * An async iterable is read twice: once for the schema, then again for the load.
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

    return this.replace(storageRef, digest, rows);
  }

  /** Reads a table back. A missing table throws. */
  @read
  async read(storageRef: string): Promise<Rows> {
    const table = tableId(parseStorageRef(storageRef));
    const rows = await this.settle(() => this.driver.read(this.dataset, table));
    const fields = await this.settle(() => this.driver.fields(this.dataset, table));

    return nativeRows(
      rows,
      fields.map(({ name, description = "" }) => ({ name, type: description })),
    );
  }

  /**
   * Runs standard SQL in the configured location. Positional parameters are `?`.
   * A numeric, date or timestamp is its exact text, and the array's `columns` name the type.
   */
  @read
  @write
  async query(sql: string, params: unknown[] = []): Promise<Rows> {
    return this.settle(() => this.driver.query(sql, params, this.location));
  }

  /**
   * Deletes one materialization, a leftover commit marker, and its append pages.
   * Pages named by the index are included even when the name was hashed.
   * A missing table is a no-op.
   */
  @write
  async drop(storageRef: string, options?: { pages?: boolean }): Promise<void> {
    const table = tableId(parseStorageRef(storageRef));
    const names = new Set<string>([table]);

    if (options?.pages !== false) {
      const listed = await this.settle(() => this.driver.listTables(this.dataset));
      const prefix = `${table}${PAGE_MARK}`;

      for (const name of listed) {
        if (name.startsWith(prefix)) names.add(name);
      }

      const indexRef = pageIndexRef(storageRef);
      const index = tableId(parseStorageRef(indexRef));

      names.add(index);

      for (const key of await this.indexedPageKeys(indexRef, listed)) {
        names.add(tableId(parseStorageRef(pageStorageRef(storageRef, key))));
      }
    }

    names.add(tableId(parseStorageRef(commitStorageRef(storageRef))));

    for (const name of names) {
      await this.settle(() => this.driver.drop(this.dataset, name));
    }
  }

  async close(): Promise<void> {
    await this.driver.close();
  }

  private async writeStream(
    storageRef: string,
    rows: AsyncIterable<Row[]>,
    digest: RowDigest,
  ): Promise<WriteResult> {
    for await (const batch of rows) digest.add(batch);

    return this.replace(storageRef, digest, rows);
  }

  private async replace(
    storageRef: string,
    digest: RowDigest,
    rows: Row[] | AsyncIterable<Row[]>,
  ): Promise<WriteResult> {
    const table = tableId(parseStorageRef(storageRef));
    const observed = digest.schema();

    await this.settle(() => this.driver.ensureDataset(this.dataset, this.location));

    if (digest.count === 0) {
      // A load job with no bytes fails. An empty materialization is CREATE OR REPLACE.
      await this.settle(() =>
        this.driver.replaceEmpty(this.dataset, table, [EMPTY_FIELD], this.location),
      );
    } else {
      // Streaming insertAll can write the same rows twice when a retry repeats.
      // WRITE_TRUNCATE is one load job: it replaces the table, or leaves the old one.
      const fields = observed.map(fieldOf);
      const request: LoadRequest = {
        sourceFormat: "NEWLINE_DELIMITED_JSON",
        writeDisposition: "WRITE_TRUNCATE",
        location: this.location,
        fields,
        lines: linesOf(rows, observed),
      };

      await this.settle(() => this.driver.load(this.dataset, table, request));
    }

    return {
      storage_ref: storageRef,
      observed_schema: observed,
      stats: {
        row_count: digest.count,
        bytes: await this.settle(() => this.driver.bytes(this.dataset, table)),
        content_hash: digest.hash(),
      },
    };
  }

  private async indexedPageKeys(indexRef: string, listed: readonly string[]): Promise<string[]> {
    const index = tableId(parseStorageRef(indexRef));

    if (!listed.includes(index)) return [];

    try {
      const raw = (await this.read(indexRef))[0]?.["keys"];

      return typeof raw === "string" && raw !== "" ? raw.split(",").filter(isPageKey) : [];
    } catch (error) {
      if (httpStatus(error) === 404) return [];

      throw error;
    }
  }

  private async settle<T>(body: () => Promise<T>): Promise<T> {
    try {
      return await body();
    } catch (error) {
      throw withStatus(error);
    }
  }
}

/** The description keeps the type for `read`. */
function fieldOf(column: Column): Field {
  const [text] = textColumns([column]);
  const type = bqType(column);

  return {
    name: column.name,
    type,
    mode: "NULLABLE",
    ...(type.endsWith("NUMERIC")
      ? { precision: String(column.precision), scale: String(column.scale ?? 0) }
      : {}),
    ...(text ? { description: typeName(text) } : {}),
  };
}

/** A decimal too large for BIGNUMERIC, or of unknown size, stays text. */
function decimalType({ precision, scale = 0 }: Column): string {
  if (precision === undefined) return "STRING";
  if (scale <= 9 && precision - scale <= 29) return "NUMERIC";

  return scale <= 38 && precision - scale <= 38 ? "BIGNUMERIC" : "STRING";
}

function holds(column: Column, value: string): boolean {
  return bqType(column) === "STRING" || fitsNative(column, value, 6);
}

function bqType(column: Column): string {
  switch (baseType(column.type)) {
    case "decimal":
      return decimalType(column);
    case "timestamptz":
      return "TIMESTAMP";
    case "timestamp":
      return "DATETIME";
    case "date":
      return "DATE";
    case "integer":
      return "INT64";
    case "float":
      return "FLOAT64";
    case "boolean":
      return "BOOL";
    case "json":
      return "JSON";
    default:
      return "STRING";
  }
}

function line(columns: readonly Column[], row: Row): string {
  const record: Record<string, unknown> = {};

  for (const column of columns) {
    const value = row[column.name];

    record[column.name] = value === undefined || value === null ? null : cell(column, value);
  }

  return `${JSON.stringify(record)}\n`;
}

function cell(column: Column, value: unknown): unknown {
  if (baseType(column.type) === "json" && value instanceof Date) return value.toISOString();
  if (baseType(column.type) === "timestamptz") return String(value).replace("+00", "+00:00");

  return value;
}

async function* linesOf(
  rows: Row[] | AsyncIterable<Row[]>,
  columns: readonly Column[],
): AsyncGenerator<string> {
  if (Array.isArray(rows)) {
    for (const row of rows) yield line(columns, row);

    return;
  }

  for await (const batch of rows) {
    for (const row of batch) yield line(columns, row);
  }
}

function isAsyncBatches(rows: Row[] | AsyncIterable<Row[]>): rows is AsyncIterable<Row[]> {
  return !Array.isArray(rows);
}
