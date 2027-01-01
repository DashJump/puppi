# @puppi/adapter-mongodb

Storage adapter for MongoDB. One materialization is one collection. Atlas uses the same client.

```ts
import * as mongodb from "@puppi/adapter-mongodb";
import { defineConfig } from "@puppi/sdk";

export default defineConfig({
  connections: { warehouse: mongodb },
});
```

## Config

| Field | Type | Meaning |
| --- | --- | --- |
| `database` | string | Database that holds the collections. The url path wins when it names one |

`url` and `ca` are secrets. `url` is the connection string (`mongodb://` or `mongodb+srv://`), password included. `ca` is the PEM of a CA the server certificate must chain to, including the `BEGIN CERTIFICATE` and `END CERTIFICATE` lines. An empty string is unset.

When `ca` is set, TLS is on and that PEM is the trust store. `tls=false`, `ssl=false`, `tlsInsecure=true`, `tlsAllowInvalidCertificates=true`, and `tlsAllowInvalidHostnames=true` are refused. When `ca` is unset, a `mongodb+srv://` url still uses TLS and the system trust store. That is the Atlas connection.

A write upserts one document per row. The document `_id` is the storage ref, the row hash, and a counter when that row is repeated. Documents this write did not upsert are deleted. Writing the same rows again leaves the same documents.

`query` throws. This storage has no SQL engine. Read a materialization with `read`.

A row is one BSON document, so it cannot exceed 16 MiB.

### Column types

A `decimal`, `timestamptz`, `timestamp`, `date` or `uuid` value is a string that holds the exact text. Each document lists those types in its `columns` field, and `read` returns them. BSON's own types change some values: `Decimal128` holds 34 digits, and `Date` holds milliseconds.

### Atlas

```json
{
  "warehouse": {
    "config": { "database": "app" },
    "secret_refs": { "url": "warehouse_url" }
  }
}
```

`warehouse_url` is the Atlas connection string. It usually starts with `mongodb+srv://`. Leave `ca` unset.

### Private CA

```json
{
  "warehouse": {
    "config": { "database": "app" },
    "secret_refs": {
      "url": "warehouse_url",
      "ca": "warehouse_ca"
    }
  }
}
```

`warehouse_ca` is the CA certificate. The url may set `tls=true`. It must not turn certificate checks off.
