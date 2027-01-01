/**
 * Storage adapter for MongoDB. One materialization is one collection.
 */

import {
  commitStorageRef,
  contentHash,
  isPageKey,
  PAGE_MARK,
  pageIndexRef,
  pageStorageRef,
  RowDigest,
  textColumns,
  withColumns,
} from "@puppi/adapter-storage";
import { read, write } from "@puppi/sdk";
import type { Column, Destination, Row, Rows, WriteOptions, WriteResult } from "@puppi/sdk";
import { BSON, MongoClient } from "mongodb";
import type { MongoClientOptions } from "mongodb";

import connector from "./define.js";

export default connector;

/** The server rejects a bulkWrite above 100000 operations or 16 MiB. */
const BATCH = 1000;

/** 48 is NamespaceExists: the collection is already there. */
const NAMESPACE_EXISTS = 48;

/** A dropped materialization. An empty write still leaves the collection. */
const MISSING = "MISSING_COLLECTION";

export type { Column, Row, WriteResult };

interface StorageRef {
  prefix: string;
  name: string;
}

interface Stored {
  _id: string;
  gen: string;
  row: Row;
  /** Types a BSON value does not keep. Set on every document, so a partial replace is still typed. */
  columns?: Column[];
}

interface MongoReplace {
  replaceOne: {
    filter: { _id: string };
    replacement: Stored;
    upsert: true;
  };
}

export interface MongoCollection {
  bulkWrite(operations: readonly MongoReplace[]): Promise<unknown>;
  deleteMany(filter: { gen?: { $ne: string } }): Promise<unknown>;
  find(): { toArray(): Promise<Array<{ row?: Row; columns?: Column[] }>> };
  drop(): Promise<boolean>;
}

export interface MongoDatabase {
  collection(name: string): MongoCollection;
  createCollection(name: string): Promise<unknown>;
  listCollections(filter?: { name?: string }): {
    toArray(): Promise<Array<{ name: string }>>;
  };
}

/** A connected client. The constructor uses `MongoClient` unless the caller passes one. */
export interface MongoSession {
  db(name: string): MongoDatabase;
  close(): Promise<void>;
}

interface ConnectionSettings {
  url: string;
  database: string;
  options: MongoClientOptions;
}

/**
 * `secrets.url` is the connection string, passed only to the driver.
 * `secrets.ca` is a PEM. It is the driver's `ca` option, not a file path.
 * An empty string is unset. `config.database` names the database when the
 * url has no path, which is the usual Atlas string. When `ca` is set, TLS
 * is on and the server certificate has to chain to that PEM.
 */
function connectionSettings(
  config: Record<string, unknown>,
  secrets: Record<string, string>,
): ConnectionSettings {
  if (typeof config["url"] === "string" && config["url"] !== "") {
    throw new Error("mongodb url is a secret; set secret_refs.url, not config.url");
  }

  if (typeof config["ca"] === "string" && config["ca"].trim() !== "") {
    throw new Error("mongodb ca is a secret; set secret_refs.ca, not config.ca");
  }

  const url = (secrets["url"] ?? "").trim();

  if (url === "") throw new Error("mongodb url is required; set secret_refs.url");

  const parsed = parseConnectionUrl(url);
  const ca = caPem(secrets["ca"]);
  // An attempt holds one client. Two sockets is enough; the driver default is 100.
  const options: MongoClientOptions = { maxPoolSize: 2 };

  if (ca !== undefined) {
    if (tlsDisabled(parsed)) {
      throw new Error("mongodb ca verifies the server, but the url disables tls");
    }

    if (verificationDisabled(parsed)) {
      throw new Error("mongodb ca verifies the server, but the url turns certificate checks off");
    }

    options.tls = true;
    options.ca = ca;
  }

  return { url, database: databaseName(parsed, config), options };
}

function parseConnectionUrl(url: string): URL {
  let parsed: URL;

  try {
    parsed = new URL(url);
  } catch {
    throw new Error("mongodb url is not a connection string");
  }

  if (parsed.protocol !== "mongodb:" && parsed.protocol !== "mongodb+srv:") {
    throw new Error("mongodb url must use the mongodb or mongodb+srv scheme");
  }

  if (parsed.hostname === "") throw new Error("mongodb url is not a connection string");

  return parsed;
}

function databaseName(parsed: URL, config: Record<string, unknown>): string {
  const fromUrl = decodeURIComponent(parsed.pathname.replace(/^\/+|\/+$/g, ""));
  const configured = config["database"];
  const fromConfig = typeof configured === "string" ? configured : "";

  if (fromConfig !== "" && fromUrl !== "" && fromConfig !== fromUrl) {
    throw new Error("mongodb url names a database; remove config.database or use the same name");
  }

  const name = fromConfig !== "" ? fromConfig : fromUrl;

  if (name === "") throw new Error("mongodb database is required; set config.database");

  return name;
}

function caPem(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === "") return undefined;

  return value;
}

function tlsDisabled(parsed: URL): boolean {
  const value = (
    parsed.searchParams.get("tls") ??
    parsed.searchParams.get("ssl") ??
    ""
  ).toLowerCase();

  return value === "false" || value === "0";
}

function verificationDisabled(parsed: URL): boolean {
  return (
    flagOn(parsed, "tlsInsecure") ||
    flagOn(parsed, "tlsAllowInvalidCertificates") ||
    flagOn(parsed, "tlsAllowInvalidHostnames")
  );
}

function flagOn(parsed: URL, name: string): boolean {
  const value = (parsed.searchParams.get(name) ?? "").toLowerCase();

  return value === "true" || value === "1";
}

/** One collection per materialization. Constructed from the binding's config and secrets. */
export class Client implements Destination {
  private readonly database: string;
  private readonly client: MongoSession;

  constructor(
    config: Record<string, unknown>,
    secrets: Record<string, string> = {},
    open: (url: string, options: MongoClientOptions) => MongoSession = openMongo,
  ) {
    const settings = connectionSettings(config, secrets);

    this.database = settings.database;
    this.client = open(settings.url, settings.options);
  }

  /**
   * Replaces the collection `storageRef` names. Each row is upserted by a
   * key of that storage ref and the row hash, then documents from an older
   * write are deleted. An async iterable is read twice: schema, then the upserts.
   */
  @write
  async write(
    storageRef: string,
    rows: Row[] | AsyncIterable<Row[]>,
    options: WriteOptions = {},
  ): Promise<WriteResult> {
    collectionName(storageRef);

    const digest = new RowDigest(options.columns);

    if (isAsync(rows)) return this.writeStream(storageRef, rows, digest);

    const normalized = rows.map(normalizeRow);

    digest.add(normalized);

    return this.publish(storageRef, digest, normalized);
  }

  /** Refuses the call. MongoDB storage does not run SQL. */
  @read
  async query(_sql: string, _params: unknown[] = []): Promise<Row[]> {
    throw new Error(
      "mongodb storage runs no queries: ctx.query() needs a storage connection with a " +
        "query engine, such as postgres. Read an upstream with ctx.input() and a TS producer instead.",
    );
  }

  /** Returns the rows in the collection, or throws when the collection does not exist. */
  @read
  async read(storageRef: string): Promise<Rows> {
    const name = collectionName(storageRef);
    const database = this.client.db(this.database);
    const found = await database.listCollections({ name }).toArray();

    if (found.length === 0) throw missing(storageRef);

    const docs = await database.collection(name).find().toArray();
    const rows: Row[] = [];

    for (const doc of docs) {
      if (!isRow(doc.row)) throw new Error(`mongodb collection ${name} has a document with no row`);

      rows.push(structuredClone(doc.row));
    }

    return withColumns(rows, docs[0]?.columns ?? []);
  }

  /**
   * Deletes one materialization, a leftover commit marker, and its append pages.
   * Pages named by the index are included. Idempotent: dropping a missing collection is a no-op.
   */
  @write
  async drop(storageRef: string, options?: { pages?: boolean }): Promise<void> {
    const names = new Set<string>([collectionName(storageRef)]);

    if (options?.pages !== false) {
      for (const name of await this.pageCollections(storageRef)) names.add(name);
    }

    names.add(collectionName(commitStorageRef(storageRef)));

    const database = this.client.db(this.database);

    for (const name of names) await database.collection(name).drop();
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  private async writeStream(
    storageRef: string,
    rows: AsyncIterable<Row[]>,
    digest: RowDigest,
  ): Promise<WriteResult> {
    for await (const batch of rows) digest.add(batch.map(normalizeRow));

    return this.publish(storageRef, digest, rows);
  }

  private async publish(
    storageRef: string,
    digest: RowDigest,
    rows: readonly Row[] | AsyncIterable<Row[]>,
  ): Promise<WriteResult> {
    const name = collectionName(storageRef);
    const database = this.client.db(this.database);
    const collection = database.collection(name);
    const gen = digest.hash();
    const columns = textColumns(digest.schema());
    let bytes = 0;

    if (digest.count === 0) {
      await ensureCollection(database, name);
      await collection.deleteMany({});
    } else if (isRowArray(rows)) {
      bytes = await upsertRows(collection, storageRef, gen, columns, rows);
      await collection.deleteMany({ gen: { $ne: gen } });
    } else {
      bytes = await upsertRows(collection, storageRef, gen, columns, flatten(rows));
      await collection.deleteMany({ gen: { $ne: gen } });
    }

    return {
      storage_ref: storageRef,
      observed_schema: digest.schema(),
      stats: {
        row_count: digest.count,
        bytes,
        content_hash: gen,
      },
    };
  }

  private async pageCollections(storageRef: string): Promise<string[]> {
    const names = new Set<string>([
      collectionName(pageIndexRef(storageRef)),
      ...(await this.siblingNames(storageRef)),
      ...(await this.indexedPageCollections(storageRef)),
    ]);

    return [...names];
  }

  private async siblingNames(storageRef: string): Promise<string[]> {
    const prefix = `${collectionName(storageRef)}${PAGE_MARK}`;
    const found = await this.client.db(this.database).listCollections().toArray();

    return found.map((entry) => entry.name).filter((name) => name.startsWith(prefix));
  }

  private async indexedPageCollections(storageRef: string): Promise<string[]> {
    try {
      const raw = (await this.read(pageIndexRef(storageRef)))[0]?.["keys"];

      if (typeof raw !== "string" || raw === "") return [];

      return raw
        .split(",")
        .filter(isPageKey)
        .map((key) => collectionName(pageStorageRef(storageRef, key)));
    } catch (error: unknown) {
      if (isMissing(error)) return [];

      throw error;
    }
  }
}

function collectionName(ref: string): string {
  const { prefix, name } = parseStorageRef(ref);

  return `${prefix}.${name}`;
}

function parseStorageRef(ref: string): StorageRef {
  const parts = ref.split(".");
  const prefix = parts[0];
  const name = parts[1];

  if (parts.length !== 2 || !prefix || !name) {
    throw new Error(`malformed mongodb storage_ref: ${ref} (want "<prefix>.<name>")`);
  }

  return { prefix, name };
}

function normalizeRow(row: Row): Row {
  const copy = structuredClone(row);

  for (const key of Object.keys(copy)) {
    if (copy[key] === undefined) copy[key] = null;
  }

  return copy;
}

/**
 * The upsert key is the materialization's storage ref plus the row hash.
 * A repeated write of the same row hits the same `_id`. A duplicate row
 * gets a counter so both copies stay.
 */
function storedDocument(
  storageRef: string,
  gen: string,
  columns: Column[],
  row: Row,
  seen: Map<string, number>,
): Stored {
  const hash = contentHash([row]);
  const occurrence = seen.get(hash) ?? 0;

  seen.set(hash, occurrence + 1);

  return {
    _id: occurrence === 0 ? `${storageRef}:${hash}` : `${storageRef}:${hash}:${occurrence}`,
    gen,
    row,
    ...(columns.length > 0 ? { columns } : {}),
  };
}

async function upsertRows(
  collection: MongoCollection,
  storageRef: string,
  gen: string,
  columns: Column[],
  rows: readonly Row[] | AsyncIterable<Row>,
): Promise<number> {
  let bytes = 0;
  const seen = new Map<string, number>();
  let batch: MongoReplace[] = [];

  const flush = async (): Promise<void> => {
    if (batch.length === 0) return;

    const writing = batch;

    batch = [];
    await collection.bulkWrite(writing);
  };

  const add = async (row: Row): Promise<void> => {
    const stored = storedDocument(storageRef, gen, columns, row, seen);

    bytes += BSON.serialize(stored).byteLength;
    batch.push({
      replaceOne: {
        filter: { _id: stored["_id"] },
        replacement: stored,
        upsert: true,
      },
    });

    if (batch.length === BATCH) await flush();
  };

  if (Array.isArray(rows)) {
    for (const row of rows) await add(row);
  } else {
    for await (const row of rows) await add(normalizeRow(row));
  }

  await flush();

  return bytes;
}

async function* flatten(rows: AsyncIterable<Row[]>): AsyncGenerator<Row> {
  for await (const batch of rows) yield* batch;
}

async function ensureCollection(database: MongoDatabase, name: string): Promise<void> {
  try {
    await database.createCollection(name);
  } catch (error: unknown) {
    if (!namespaceExists(error)) throw error;
  }
}

function namespaceExists(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === NAMESPACE_EXISTS;
}

function missing(storageRef: string): Error {
  return Object.assign(new Error(`nothing at ${storageRef}`), { code: MISSING });
}

function isMissing(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === MISSING;
}

function isRow(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAsync(rows: Row[] | AsyncIterable<Row[]>): rows is AsyncIterable<Row[]> {
  return !Array.isArray(rows);
}

function isRowArray(rows: readonly Row[] | AsyncIterable<Row[]>): rows is readonly Row[] {
  return Array.isArray(rows);
}

function openMongo(url: string, options: MongoClientOptions): MongoSession {
  const client = new MongoClient(url, options);

  return {
    close: () => client.close(),
    db(database: string): MongoDatabase {
      const handle = client.db(database);

      return {
        collection(key: string): MongoCollection {
          const collection = handle.collection<Stored>(key);

          return {
            bulkWrite: (operations) => collection.bulkWrite(operations),
            deleteMany: (filter) => collection.deleteMany(filter),
            find() {
              const cursor = collection.find();

              return {
                async toArray() {
                  const docs = await cursor.toArray();

                  return docs.map(({ row, columns }) => ({ row, ...(columns ? { columns } : {}) }));
                },
              };
            },
            drop: () => collection.drop(),
          };
        },
        createCollection: (key) => handle.createCollection(key),
        listCollections(filter?: { name?: string }) {
          const cursor = handle.listCollections(filter ?? {});

          return {
            async toArray() {
              const rows = await cursor.toArray();

              return rows.map((entry) => ({ name: entry.name }));
            },
          };
        },
      };
    },
  };
}
