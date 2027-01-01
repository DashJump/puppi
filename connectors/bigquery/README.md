# @puppi/adapter-bigquery

Storage adapter for Google BigQuery. One materialization is one table in the configured dataset. A storage ref `prefix.name` is the table `prefix__name`.

A write loads newline-delimited JSON with `WRITE_TRUNCATE`. The load job replaces the table when it finishes, and leaves the previous table in place when it fails. A repeated write of the same rows stores one copy. The client does not call the streaming insert API.

## Config

| Field | Type | Meaning |
| --- | --- | --- |
| `project_id` | string | GCP project that owns the dataset |
| `dataset` | string | Dataset that holds every table. Created on the first write when it is missing |
| `location` | string | Dataset and job location, such as `US` or `us-central1` |

`credentials` is a secret: the service account JSON, including `client_email` and `private_key`. An empty string is unset. `puppi init` writes an empty string where it has no local default.

A missing `project_id`, `dataset`, or `location` throws `bigquery <field> is required`. Credentials in config throw `bigquery credentials are a secret; set secret_refs.credentials, not config.credentials`. An empty secret throws `bigquery credentials are empty; set secret_refs.credentials`. A secret that is not JSON throws `bigquery credentials are not JSON`. A JSON object without `client_email` and `private_key` throws `bigquery credentials need client_email and private_key`.

```json
{
  "warehouse": {
    "config": {
      "project_id": "puppi-project",
      "dataset": "analytics",
      "location": "US"
    },
    "secret_refs": { "credentials": "bigquery_credentials" }
  }
}
```

`analytics.prod__orders` is the table for storage ref `prod.orders`. `query` runs standard SQL in `location` and does not rewrite storage refs. Positional parameters use `?`.

```typescript
const rows = await client.query(
  "select count(*) as c from `puppi-project.analytics.prod__orders` where id = ?",
  ["a"],
);
```

An integer that fits in a safe JavaScript integer comes back as a number. A wider `INT64` comes back as a decimal string. JSON columns come back as parsed JSON. A `Date` written in a JSON column comes back as its ISO string.

A `decimal`, `timestamptz`, `timestamp`, `date` or `uuid` column is a `STRING` and holds the exact text. The type is the column's description, and `read` returns it in `columns`. `query` returns the text without the types. BigQuery's own types change some values: `NUMERIC` and `BIGNUMERIC` drop trailing zeros and have no `NaN`, and `TIMESTAMP` stops at year 9999. Cast in SQL when every value fits: `CAST(total AS NUMERIC)`.

An empty write creates the table with one column, `_empty` BOOL, and zero rows. The next write replaces that table.

`drop` removes the table, a leftover commit marker, and append pages. A second drop is a no-op. `drop` with `{ pages: false }` leaves the pages. Reading a missing table throws, with `status` 404 when BigQuery reports that. A 429 or a 5xx keeps that numeric `status`.

`dropPrefix`, `trim`, and `clone` are not implemented.
