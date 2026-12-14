---
"@puppi/cli": patch
---

`puppi env create` and the first `puppi deploy` of `default` send `name`, `executor`, and `kind`. The engine assigns `storage_prefix`. A configured signing key signs `{kind, name, storage_prefix}` from the 201 and PUTs `/api/v1/environments/:environment/signature` before deploy. A 422 prints each field in `details`.
