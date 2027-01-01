# @puppi/adapter-sqlite

`@puppi/adapter-sqlite` stores Puppi tables in one SQLite file per environment on the worker's machine. Use Node.js 26 or later and run every attempt on a worker that can open the same file. Hosted workers do not keep local files between runs.

Register SQLite as the default storage in `puppi.config.ts`:

```ts
import * as warehouse from "@puppi/adapter-sqlite";
import { defineConfig } from "@puppi/sdk";

export default defineConfig({
  defaultStorage: "warehouse",
  connections: { warehouse },
});
```

Run `puppi env show` and copy the value after `storage prefix`. For example, if Puppi assigned `puppi_shop_0123456789`, bind `warehouse` like this:

```sh
puppi env bind warehouse --type sqlite --config '{"root":"/var/tmp/puppi-shop","prefix":"puppi_shop_0123456789"}'
```

The CLI prints `bound warehouse (live)` followed by the config. The worker creates `/var/tmp/puppi-shop/puppi_shop_0123456789.sqlite` when it opens the connection. Choose a writable absolute directory on the worker. SQLite needs no secrets.

Use `ctx.input("shop/orders")` as the table name in a model. The adapter attaches the file under the environment prefix so the qualified name works across worker restarts. `ctx.query()` accepts read-only SQLite queries with `?` parameters. Use `ctx.emit()` to write rows.

## Column types

SQLite has no exact decimal, date or uuid type. A `decimal`, `timestamptz`, `timestamp`, `date` or `uuid` column is stored as text with every digit, in a column declared `DECIMAL TEXT`, `TIMESTAMPTZ TEXT` and so on. `query()` and `read()` return the same text and name the types in `columns`. Text compares character by character, so use `CAST(total AS REAL)` to sort or compare decimals by value.
