/**
 * `@puppi/adapter-kusto` stores each materialization as one Azure Data Explorer table.
 */

import { Buffer } from "node:buffer";

import {
  commitStorageRef,
  isPageKey,
  nativeRows,
  pageIndexRef,
  pageStorageRef,
  parseStorageRef,
  RowDigest,
  textColumns,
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
import { readSettings, sdkDriver, type KustoDriver } from "./driver.js";
import {
  createMapping,
  createTable,
  dropTable,
  holds,
  MAPPING_NAME,
  readQuery,
  renameTable,
  showDocString,
  showRelated,
  showTable,
  swapTables,
} from "./kql.js";

export default connector;

export type { Column, Row, WriteResult };

const INCOMING = "__puppi_incoming";
const PREVIOUS = "__puppi_previous";

/**
 * Streaming ingestion rejects a request above 4 MB. The SDK gzips the body,
 * so this bounds the uncompressed JSON.
 */
const STREAM_BYTES = 4_000_000;

class KustoAdapter implements Destination {
  readonly #secret: string;
  private readonly driver: KustoDriver;
  private readonly database: string;

  constructor(
    config: Record<string, unknown>,
    secrets: Record<string, string> = {},
    options: { driver?: KustoDriver } = {},
  ) {
    const settings = readSettings(config, secrets);

    this.database = settings.config.database;
    this.#secret = settings.clientSecret;
    this.driver = options.driver ?? sdkDriver(settings.config, settings.clientSecret);
  }

  /**
   * Replaces the table named by `storageRef`. Returns when the cluster has
   * accepted the streamed rows. Those rows are queryable in under a second
   * after that, and a read in that second can miss them.
   */
  @write
  async write(
    storageRef: string,
    rows: Row[] | AsyncIterable<Row[]>,
    options: WriteOptions = {},
  ): Promise<WriteResult> {
    parseStorageRef(storageRef);

    const digest = new RowDigest(options.columns, holds);

    if (isAsyncBatches(rows)) return this.writeStream(storageRef, rows, digest);

    digest.add(rows);

    return this.replace(storageRef, digest, rows);
  }

  /**
   * Runs KQL in the configured database. Management commands start with `.`.
   * A `datetime` or `decimal` is its exact text, and the array's `columns` name the type.
   */
  @read
  @write
  async query(kql: string, params: unknown[] = []): Promise<Rows> {
    if (params.length > 0) throw new Error("kusto query takes no positional parameters");

    return this.attempt(() => this.driver.query(this.database, kql));
  }

  /** Reads the table named by `storageRef`. A missing table throws. */
  @read
  async read(storageRef: string): Promise<Rows> {
    parseStorageRef(storageRef);

    const rows = await this.attempt(() => this.driver.query(this.database, readQuery(storageRef)));
    const doc = (await this.management(showDocString(storageRef)))[0]?.["DocString"];

    if (typeof doc !== "string" || doc === "") return rows;

    const columns = JSON.parse(doc) as Column[];

    // A Kusto string cannot be null: a missing value is stored as "".
    for (const row of rows) {
      for (const { name } of columns) {
        if (row[name] === "") row[name] = null;
      }
    }

    return nativeRows(rows, columns);
  }

  /**
   * Drops one materialization, its scratch tables, and a leftover commit
   * marker. `pages: false` leaves append pages. Dropping a missing table
   * is a no-op.
   */
  @write
  async drop(storageRef: string, options?: { pages?: boolean }): Promise<void> {
    parseStorageRef(storageRef);

    const names = new Set<string>([
      storageRef,
      scratch(storageRef, INCOMING),
      scratch(storageRef, PREVIOUS),
      commitStorageRef(storageRef),
    ]);

    if (options?.pages !== false) {
      const index = pageIndexRef(storageRef);
      const listed = tableNames(await this.management(showRelated(storageRef)));

      for (const name of listed) names.add(name);

      if (listed.includes(index)) {
        for (const key of await this.pageKeys(storageRef))
          names.add(pageStorageRef(storageRef, key));
      }
    }

    for (const name of names) await this.management(dropTable(name));
  }

  async close(): Promise<void> {
    await this.attempt(() => this.driver.close());
  }

  private async writeStream(
    storageRef: string,
    rows: AsyncIterable<Row[]>,
    digest: RowDigest,
  ): Promise<WriteResult> {
    for await (const batch of rows) digest.add(batch);

    return this.replace(storageRef, digest, rows);
  }

  /** Rename publishes the new table. A failure before it leaves the previous table in place. */
  private async replace(
    storageRef: string,
    digest: RowDigest,
    rows: Row[] | AsyncIterable<Row[]>,
  ): Promise<WriteResult> {
    const observed = digest.schema();
    const incoming = scratch(storageRef, INCOMING);
    const previous = scratch(storageRef, PREVIOUS);

    await this.management(dropTable(incoming));
    await this.management(dropTable(previous));
    await this.management(createTable(incoming, observed, textColumns(observed)));

    if (observed.length > 0 && digest.count > 0) {
      await this.management(createMapping(incoming, observed));
      await this.ingestAll(incoming, observed, rows);
    }

    if (await this.exists(storageRef)) {
      await this.management(swapTables(storageRef, previous, incoming));
      await this.management(dropTable(previous));
    } else {
      await this.management(renameTable(incoming, storageRef));
    }

    return {
      storage_ref: storageRef,
      observed_schema: observed,
      stats: { row_count: digest.count, bytes: null, content_hash: digest.hash() },
    };
  }

  private async ingestAll(
    table: string,
    columns: readonly Column[],
    rows: Row[] | AsyncIterable<Row[]>,
  ): Promise<void> {
    if (Array.isArray(rows)) {
      await this.ingestRows(table, columns, rows);
      return;
    }

    for await (const batch of rows) {
      if (batch.length > 0) await this.ingestRows(table, columns, batch);
    }
  }

  private async ingestRows(
    table: string,
    columns: readonly Column[],
    rows: readonly Row[],
  ): Promise<void> {
    for (const lines of payloads(rows, columns)) {
      await this.attempt(() =>
        this.driver.ingest({
          database: this.database,
          table,
          mappingName: MAPPING_NAME,
          lines,
        }),
      );
    }
  }

  private async exists(table: string): Promise<boolean> {
    return tableNames(await this.management(showTable(table))).includes(table);
  }

  private async pageKeys(storageRef: string): Promise<string[]> {
    const raw = (await this.read(pageIndexRef(storageRef)))[0]?.["keys"];

    return typeof raw === "string" && raw !== "" ? raw.split(",").filter(isPageKey) : [];
  }

  private management(command: string): Promise<Row[]> {
    return this.attempt(() => this.driver.management(this.database, command));
  }

  private async attempt<T>(body: () => Promise<T>): Promise<T> {
    try {
      return await body();
    } catch (error) {
      // A wrapped error would keep the secret on `cause`. The message is the part callers see.
      if (this.#secret !== "" && error instanceof Error && error.message.includes(this.#secret)) {
        error.message = error.message.replaceAll(this.#secret, "****");
      }

      throw error;
    }
  }
}

function scratch(storageRef: string, suffix: string): string {
  return `${storageRef}${suffix}`;
}

function tableNames(rows: readonly Row[]): string[] {
  return rows.map((row) => {
    const name = row["TableName"];

    if (typeof name !== "string") throw new Error("kusto .show tables returned no TableName");

    return name;
  });
}

function payloads(rows: readonly Row[], columns: readonly Column[]): string[] {
  const batches: string[] = [];
  let lines: string[] = [];
  let bytes = 0;

  for (const row of rows) {
    const encoded = line(row, columns);
    const size = Buffer.byteLength(encoded);

    if (size > STREAM_BYTES) throw new Error("kusto streaming ingestion rejects a row over 4 MB");

    if (lines.length > 0 && bytes + 1 + size > STREAM_BYTES) {
      batches.push(lines.join("\n"));
      lines = [];
      bytes = 0;
    }

    lines.push(encoded);
    bytes += lines.length === 1 ? size : size + 1;
  }

  if (lines.length > 0) batches.push(lines.join("\n"));

  return batches;
}

function line(row: Row, columns: readonly Column[]): string {
  const record: Record<string, unknown> = {};

  for (const column of columns) {
    const value = row[column.name];

    record[column.name] = value === undefined ? null : value;
  }

  return JSON.stringify(record);
}

function isAsyncBatches(rows: Row[] | AsyncIterable<Row[]>): rows is AsyncIterable<Row[]> {
  return !Array.isArray(rows);
}

export { KustoAdapter as Client };
