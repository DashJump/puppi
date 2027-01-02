/**
 * Query and streaming-ingest clients for one cluster.
 */

import { Buffer } from "node:buffer";

import { nativeRows } from "@puppi/adapter-storage";
import type { Column, Row, Rows } from "@puppi/sdk";
import {
  Client,
  ClientRequestProperties,
  KustoConnectionStringBuilder,
  type KustoResponseDataSet,
} from "azure-kusto-data";
import { DataFormat, IngestionProperties, StreamingIngestClient } from "azure-kusto-ingest";

export interface KustoConfig {
  /** Engine URL, such as `https://events.eastus.kusto.windows.net`. */
  clusterUrl: string;
  database: string;
  tenantId: string;
  clientId: string;
}

export interface IngestBatch {
  database: string;
  table: string;
  mappingName: string;
  /** JSON objects, one per line. */
  lines: string;
}

/** What `Client` calls. Tests pass a fake. The real one is `sdkDriver`. */
export interface KustoDriver {
  query(database: string, kql: string): Promise<Rows>;
  management(database: string, command: string): Promise<Row[]>;
  ingest(batch: IngestBatch): Promise<void>;
  close(): Promise<void>;
}

export function readSettings(
  config: Record<string, unknown>,
  secrets: Record<string, string>,
): { config: KustoConfig; clientSecret: string } {
  if (typeof config["client_secret"] === "string" && config["client_secret"] !== "") {
    throw new Error(
      "kusto client_secret is a secret; set secret_refs.client_secret, not config.client_secret",
    );
  }

  const clientSecret = secrets["client_secret"] ?? "";

  if (clientSecret === "") throw new Error("kusto client_secret is required");

  return {
    config: {
      clusterUrl: clusterUrl(required(config, "cluster_url")),
      database: required(config, "database"),
      tenantId: required(config, "tenant_id"),
      clientId: required(config, "client_id"),
    },
    clientSecret,
  };
}

/**
 * App-key credentials. `applicationKey` holds the secret. `dataSource` is the
 * cluster URL, and `toString()` replaces the secret with `****`.
 */
export function kustoConnection(
  config: KustoConfig,
  clientSecret: string,
): KustoConnectionStringBuilder {
  return KustoConnectionStringBuilder.withAadApplicationKeyAuthentication(
    config.clusterUrl,
    config.clientId,
    clientSecret,
    config.tenantId,
  );
}

/**
 * `StreamingIngestClient` rewrites `dataSource` on the builder it is given,
 * so the query client gets its own builder.
 */
export function sdkDriver(config: KustoConfig, clientSecret: string): KustoDriver {
  const queries = new Client(kustoConnection(config, clientSecret));
  const ingest = new StreamingIngestClient(kustoConnection(config, clientSecret));

  return {
    query(database: string, kql: string): Promise<Rows> {
      return rowsFrom(queries.execute(database, kql, requestProperties()));
    },
    management(database: string, command: string): Promise<Row[]> {
      return rowsFrom(queries.executeMgmt(database, command, requestProperties()));
    },
    async ingest(batch: IngestBatch): Promise<void> {
      await ingest.ingestFromStream(Buffer.from(batch.lines, "utf8"), ingestionProperties(batch));
    },
    close(): Promise<void> {
      ingest.close();
      queries.close();
      return Promise.resolve();
    },
  };
}

/** A `long` past `Number.MAX_SAFE_INTEGER` stays a decimal string. */
function requestProperties(): ClientRequestProperties {
  const properties = new ClientRequestProperties();

  properties.largeIntegersAsStrings = true;

  return properties;
}

function ingestionProperties(batch: IngestBatch): IngestionProperties {
  return new IngestionProperties({
    database: batch.database,
    table: batch.table,
    format: DataFormat.JSON,
    ingestionMappingReference: batch.mappingName,
  });
}

async function rowsFrom(pending: Promise<KustoResponseDataSet>): Promise<Rows> {
  return rowsFromResponse(await pending);
}

/** A `datetime` is UTC and keeps seven digits of a second. A `Date` would keep three. */
const COLUMN_TYPES = new Map([
  ["datetime", "timestamptz"],
  ["decimal", "decimal"],
]);

export function rowsFromResponse(response: KustoResponseDataSet): Rows {
  const table = response.primaryResults[0];

  if (!table) return [];

  // The client types this as returning a `Date`, but passes the value through.
  table.dateTimeParser = ((value: string) => value) as unknown as typeof table.dateTimeParser;

  const rows: Row[] = [];

  for (const row of table.rows()) rows.push(row.toJSON());

  const columns = table.columns.flatMap(({ name, type }): Column[] => {
    const found = COLUMN_TYPES.get(type?.toLowerCase() ?? "");

    return name && found ? [{ name, type: found }] : [];
  });

  return nativeRows(rows, columns);
}

function required(config: Record<string, unknown>, key: string): string {
  const value = config[key];

  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`kusto ${key} is required`);
  }

  return value.trim();
}

function clusterUrl(value: string): string {
  let url: URL;

  try {
    url = new URL(value);
  } catch {
    throw new Error("kusto cluster_url must be an absolute http(s) URL");
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("kusto cluster_url must be an absolute http(s) URL");
  }

  return value;
}
