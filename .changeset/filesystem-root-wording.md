---
"@puppi/adapter-filesystem": patch
---

Describe `root` as a directory on the machine that runs the attempt, not a local root directory. On hosted runs the directory isn't kept after the run, so use the `postgres` or `s3` connector there.
