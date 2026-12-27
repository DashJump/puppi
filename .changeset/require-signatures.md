---
"@puppi/executor-js": minor
"@puppi/cli": minor
---

Use `puppi worker setup --env prod` to prepare a strict Docker worker. `puppi env sign --env prod` signs an existing environment without moving it. `puppi keys show` prints the public key, fingerprint and private key path. Replace `PUPPI_SIGNING_KEY` with a file selected by `--signing-key` or `PUPPI_SIGNING_KEY_FILE`.

Worker protocol 0.5 requires SHA-256 fingerprints in `signing_key`. Upgrade the engine and workers together. Workers require `PUPPI_TRUSTED_KEYS` by default. Only standard workers can opt out with `PUPPI_VERIFY_SIGNATURES=off`. Workers check every storage reference before dropping tables.
