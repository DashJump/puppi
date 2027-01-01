---
"@puppi/sdk": minor
"@puppi/adapter-storage": minor
"@puppi/executor-js": minor
"@puppi/cli": minor
"@puppi/adapter-filesystem": minor
"@puppi/adapter-s3": minor
---

A column keeps its source type when rows are emitted. Rows a connector returns can carry `columns`, and `ctx.emit(rows)` passes them to storage. The new type names are `decimal`, `timestamptz`, `timestamp`, `date` and `uuid`.

`.map()` drops the types. Pass them on with `ctx.emit(mapped, { columns: rows.columns })`. Rows without `columns` are typed from their values, as before.

An attempt now fails and names the column when two batches give it different types, or when a value does not match its type.

A storage adapter's `write` takes an optional third argument, `{ columns }`. `puppi build` types the new names as `string`.
