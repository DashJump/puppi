---
"@puppi/sdk": minor
"@puppi/adapter-storage": minor
"@puppi/executor-js": minor
"@puppi/cli": minor
"@puppi/adapter-filesystem": minor
"@puppi/adapter-s3": minor
---

A column keeps its source type when rows are emitted. Rows a connector returns can carry `columns`, and `ctx.emit(rows)` passes them to storage. The new type names are `decimal`, `timestamptz`, `timestamp`, `date` and `uuid`.

**Breaking:** Restart unfinished append runs after upgrading. Checkpoints now include the column types once for all staged pages. The types and the producer's position together must fit in 16 KiB. The executor rejects a checkpoint that lists pages without their column metadata.

Use the exact column type in schema contracts. A `string` or `json` declaration does not match a `date`, even though the row carries the date as text.

`.map()` drops the types. Pass them on with `ctx.emit(mapped, { columns: rows.columns })`. Rows without `columns` are typed from their values, as before.

An attempt now fails and names the column when two batches give it different types, or when a value does not match its type.

A storage adapter's `write` takes an optional third argument, `{ columns }`. `puppi build` types the new names as `string`.

A column declared with one of these types in an asset's `schema` is now stored as that type. Before, `schema` only checked the result. A `decimal` takes an optional `precision` and `scale`:

```ts
schema: { columns: [{ name: "total", type: "decimal", precision: 12, scale: 2 }] }
```

Values are not converted. One that does not match or does not fit fails the attempt with an error that names the column. Columns the `schema` leaves out keep the source's type, and zod schemas still only check.
