# @puppi/executor-js

## 0.3.0

### Minor Changes

- 27adecd: Use `puppi worker setup --env prod` to prepare a strict Docker worker. `puppi env sign --env prod` signs an existing environment without moving it. `puppi keys show` prints the public key, fingerprint and private key path. Replace `PUPPI_SIGNING_KEY` with a file selected by `--signing-key` or `PUPPI_SIGNING_KEY_FILE`.

  Worker protocol 0.5 requires SHA-256 fingerprints in `signing_key`. Upgrade the engine and workers together. Workers require `PUPPI_TRUSTED_KEYS` by default. Only standard workers can opt out with `PUPPI_VERIFY_SIGNATURES=off`. Workers check every storage reference before dropping tables.

## 0.2.1

### Patch Changes

- Updated dependencies [7c2f3b7]
  - @puppi/sdk@0.4.1
  - @puppi/adapter-storage@0.1.3

## 0.2.0

### Minor Changes

- 0b4aea4: A cancelling attempt writes `{"abort":true}` and waits 30 seconds. HTTP `409 {"error":"cancelled"}` takes that grace. `409 {"error":"stale_fence"}` stops immediately.

## 0.1.2

### Patch Changes

- c0c898e: An expired page token restarts the append walk without copying rows already staged. Resealing a stored page token keeps that page and appends only new rows.
- Updated dependencies [c0c898e]
  - @puppi/sdk@0.4.0
  - @puppi/adapter-storage@0.1.2

## 0.1.1

### Patch Changes

- Updated dependencies [4ea475e]
  - @puppi/sdk@0.3.0
  - @puppi/adapter-storage@0.1.1
