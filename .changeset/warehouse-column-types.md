---
"@puppi/adapter-mysql": minor
"@puppi/adapter-snowflake": minor
"@puppi/adapter-bigquery": minor
"@puppi/adapter-kusto": minor
---

**Breaking:** `timestamptz`, `timestamp` and `date` columns are now the database's own date columns, and a `decimal` with a known size is its own decimal column. They were text or JSON. The size comes from the source, such as Postgres `numeric(12,2)`, or from the asset's `schema`. A `decimal` without a size stays exact text. Kusto stores a `uuid` as a `guid`.

A value the column cannot hold, such as `infinity`, `NaN` or a year past 9999, fails the run and names the column. Cast that column to text in the source query to store such values.

**Breaking:** `ctx.query()` returns date and decimal columns as exact text with their types in `columns`. They were a JavaScript `Date`, a rounded number on Snowflake, or a client object on BigQuery. Code that calls `.getTime()` on one needs `new Date(row.placed_at)` first. A MySQL `TIMESTAMP` column is still a `Date`.
