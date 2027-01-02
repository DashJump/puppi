---
"@puppi/adapter-postgres": minor
---

**Breaking:** Postgres `date`, `timestamp` and `timestamptz` columns are now exact text instead of `Date`, in source queries, `ctx.query()`, custom checks and destinations. A `timestamptz` is in UTC, such as `"2026-12-31 23:59:59.123456+00"`. Code that calls `.getTime()` or `.toISOString()` on one needs `new Date(row.placed_at)` first. A `date` is `"2026-12-31"` in every time zone.

`numeric`, `uuid`, `date`, `timestamp` and `timestamptz` columns keep their type in the output table. They were `text` or `jsonb`. SQL that treats those output columns as text or JSON needs a cast. Microseconds are kept.

Upgrade the worker to this release's `@puppi/executor-js` before you redeploy. An older executor ignores the types and stores dates as `text`.

An `append` source keeps the types of the tables it already wrote. Backfill it to retype them.

A `numeric(12,2)` column keeps its size in the output table and passes it to other databases.
