# @puppi/cli

## 0.4.1

### Patch Changes

- 879584b: `puppi build` and `puppi try` inline dynamic `import()` into one `bundle.js`. A connector SDK that loads modules with `import()` no longer asks rolldown for extra chunks.

## 0.4.0

### Minor Changes

- `puppi env create` creates a hosted environment when `--executor` is omitted. The CLI accepts `hosted` and `remote`. `puppi env create` and the first `puppi deploy` of `default` send `name`, `executor`, and `kind`. The engine assigns `storage_prefix`. A configured signing key signs `{kind, name, storage_prefix}` from the 201 and PUTs `/api/v1/environments/:environment/signature` before deploy. A 422 prints each field in `details`.

### Patch Changes

- Updated dependencies [7c2f3b7]
  - @puppi/sdk@0.4.1
  - @puppi/executor-js@0.2.1

## 0.3.0

### Minor Changes

- 0b4aea4: `puppi run cancel <run-id>` cancels a queued or running run. `puppi run --wait`, `puppi status`, and `puppi rollback` exit 4 when the run is cancelled.

### Patch Changes

- Updated dependencies [0b4aea4]
  - @puppi/executor-js@0.2.0

## 0.2.2

### Patch Changes

- b2f2679: The project `puppi init` writes no longer calls `ctx.query()`, so its first run succeeds on filesystem storage.

## 0.2.1

### Patch Changes

- Updated dependencies [c0c898e]
- Updated dependencies [c0c898e]
  - @puppi/sdk@0.4.0
  - @puppi/executor-js@0.1.2

## 0.2.0

### Minor Changes

- f1ebac3: `@puppi/cli` publishes `.` only. The `./api`, `./bindings`, `./print`, and `./engine` subpaths are gone. `buildProject` and `BuildOutput` are no longer exported. The `puppi` bin still calls `main`.

### Patch Changes

- Updated dependencies [4ea475e]
  - @puppi/sdk@0.3.0
  - @puppi/executor-js@0.1.1
