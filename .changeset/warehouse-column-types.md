---
"@puppi/adapter-mysql": minor
"@puppi/adapter-snowflake": minor
"@puppi/adapter-bigquery": minor
"@puppi/adapter-kusto": minor
"@puppi/adapter-mongodb": minor
---

A `decimal`, `timestamptz`, `timestamp`, `date` or `uuid` column keeps its type when it is read back, such as when a destination copies it. The value is stored as exact text, because the native types round, pad or reject some values. Kusto stores a `uuid` as a `guid`, which keeps it exactly.
