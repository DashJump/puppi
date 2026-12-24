---
"@puppi/cli": patch
---

`puppi build` and `puppi try` inline dynamic `import()` into one `bundle.js`. A connector SDK that loads modules with `import()` no longer asks rolldown for extra chunks.
