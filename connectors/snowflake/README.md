# @puppi/adapter-snowflake

Storage adapter for Snowflake. One materialization is one table. The client uses the Snowflake Node.js driver (`snowflake-sdk`).

## Config

| Field | Type | Meaning |
| --- | --- | --- |
| `account` | string | Account identifier, such as `xy12345.us-east-1`. Required |
| `user` | string | Login name. Required |
| `warehouse` | string | Warehouse statements run on |
| `database` | string | Database a materialization is created in. The database must already exist |
| `schema` | string | Session schema for `query()`. A materialization uses the schema in its storage ref |
| `role` | string | Role for the session |

`private_key` and `password` are secrets. A non-empty `private_key` uses key-pair auth (`SNOWFLAKE_JWT`) and the password is not sent. Otherwise the client uses `password`. An empty string is unset. `puppi init` writes an empty string where it has no local default.

`private_key` is an unencrypted PKCS#8 PEM, including the `BEGIN PRIVATE KEY` and `END PRIVATE KEY` lines. The driver receives that text as `privateKey`.

### Password

```json
{
  "snowflake": {
    "config": {
      "account": "xy12345.us-east-1",
      "user": "loader",
      "warehouse": "etl",
      "database": "analytics",
      "schema": "public",
      "role": "transformer"
    },
    "secret_refs": { "password": "snowflake_password" }
  }
}
```

### Key pair

```json
{
  "snowflake": {
    "config": {
      "account": "xy12345.us-east-1",
      "user": "loader",
      "warehouse": "etl",
      "database": "analytics",
      "role": "transformer"
    },
    "secret_refs": { "private_key": "snowflake_private_key" }
  }
}
```

## Materializations

A storage ref is `<schema>.<table>`. `write` creates that schema when it is missing and replaces the table. `read` returns the rows. `query` runs one statement; bind placeholders are `?`.

Snowflake commits each DDL statement on its own, so the rows load into `<table>__staging` and then replace the target. A new table is renamed into place. An existing table is swapped, and the staging table is dropped. A load that fails before that replace leaves the previous table. Run the write again to replace it.

`drop` removes the table, a leftover staging table, a leftover commit marker, and its append pages. A second drop does nothing.

| Column type | Snowflake type | Read back |
| --- | --- | --- |
| integer | `NUMBER(38,0)` | A safe integer is a number. A larger one is a decimal string |
| float | `FLOAT` | Number |
| boolean | `BOOLEAN` | Boolean |
| json | `VARIANT` | The JSON value |
| string | `VARCHAR` | String |
| decimal, timestamptz, timestamp, date, uuid | `VARCHAR`, with the type as the column's comment | The exact text, with the type in `columns` |

Snowflake's own types change some values. `NUMBER` holds 38 digits at one scale and has no `NaN`, and the timestamp types have no `infinity`. `query()` returns the text without the types. Cast in SQL when every value fits: `total::NUMBER(20, 2)`.

`stats.bytes` is `INFORMATION_SCHEMA.TABLES.BYTES`. Snowflake leaves that null until it records the size, and the adapter reports the null.
