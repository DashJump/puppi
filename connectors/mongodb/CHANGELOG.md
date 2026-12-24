# @puppi/adapter-mongodb

## 0.2.0

### Minor Changes

- fc35256: Add the MongoDB storage adapter. One materialization is one collection. The connection string and an optional CA are secrets. A write upserts each row and deletes documents that write no longer contains.
