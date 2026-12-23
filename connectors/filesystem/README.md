# @puppi/adapter-filesystem

`@puppi/adapter-filesystem` stores each table materialization as one Parquet file under the directory named by the binding's `root` field, on the machine that runs the attempt: your machine for `puppi try`, or a worker on a machine you control. There is no secret. On hosted runs the directory isn't kept after the run, so use the `postgres` or `s3` connector there.

```ts
import * as filesystem from "@puppi/adapter-filesystem";
import { defineConfig } from "@puppi/sdk";

export default defineConfig({
  connections: { lake: filesystem },
});
```

Reference: <https://puppi.dev/docs/connectors/filesystem>
