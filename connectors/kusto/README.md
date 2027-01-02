# @puppi/adapter-kusto

Storage adapter for Azure Data Explorer (Kusto). One materialization is one table in the configured database. The storage ref `<prefix>.<name>` is the table name. `read` and `query` run KQL. `write` replaces the table through streaming ingestion.

## Config

| Field | Type | Meaning |
| --- | --- | --- |
| `cluster_url` | string | Engine URL, such as `https://events.eastus.kusto.windows.net` |
| `database` | string | Database that holds every materialization |
| `tenant_id` | string | Microsoft Entra tenant id |
| `client_id` | string | Application (client) id |

`client_secret` is a secret (`secret_refs.client_secret`). The client sends it to Microsoft Entra and puts the access token in the `Authorization` header.

`cluster_url` is the engine host. Streaming ingestion uses that host.

```json
{
  "warehouse": {
    "config": {
      "cluster_url": "https://events.eastus.kusto.windows.net",
      "database": "app",
      "tenant_id": "00000000-0000-0000-0000-000000000000",
      "client_id": "11111111-1111-1111-1111-111111111111"
    },
    "secret_refs": { "client_secret": "kusto_client_secret" }
  }
}
```

## Ingestion latency

`write` returns when the cluster accepts the streamed rows. The rows are queryable in under a second after that. A `read` in that second can miss them.

The cluster has streaming ingestion enabled. When it is off, the ingest call fails and the previous table stays.

Each streaming request carries at most 4 MB of uncompressed JSON. `write` splits a larger row set into several requests. The SDK gzips each request. A single row over 4 MB fails before it is sent. `stats.bytes` is null.

`content_hash` is the `@puppi/adapter-storage` digest.

## Replace

`write` loads rows into a new table, then renames that table onto the storage ref. A failure before the rename leaves the previous table in place. Writing the same ref again replaces the rows. An empty `write` still creates the table.

`drop` removes that table, scratch tables from a failed `write`, and a leftover commit marker. `drop(ref, { pages: false })` leaves append pages. Dropping a missing table does nothing.

## Query

`query` runs KQL in the configured database. A command that starts with `.` is a management command. Positional parameters are rejected.

```ts
const rows = await client.query(
  "['sales.orders'] | where status == 'paid' | project id, total",
);
```

## Column types

The types are JSON in the table's docstring, and `read` returns them in `columns`.

| Type | Kusto column |
| --- | --- |
| `decimal` with a size up to 34 digits | `decimal` |
| `decimal` with a larger size or none | `string`, the exact text |
| `timestamptz`, `timestamp`, `date` | `datetime`, in UTC |
| `uuid` | `guid` |

A decimal's size comes from the source column, such as Postgres `numeric(12,2)`, or from the asset's `schema`: `{ name: "total", type: "decimal", precision: 12, scale: 2 }`.

A value the column cannot hold, such as `infinity`, `NaN` or year 12026, fails the run with an error that names the column. Cast that column to text in the source query to store such values.

`query` returns a `datetime` as `timestamptz` text and a `decimal` as text without its size, so declare the size in the `schema` of a model that selects one. A missing value in a `string` decimal column is stored as `""`, because a Kusto string cannot be null, and `read` returns it as null.

## Permissions

The app identity needs rights to create tables, create a JSON ingestion mapping, stream ingest, query, rename tables, and drop tables in that database.

## Failure

A missing table makes `read` throw. The official client rejects a cluster host outside its trusted list: `Can't communicate with '<host>' as this hostname is currently not trusted`.
