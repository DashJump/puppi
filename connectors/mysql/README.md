# @puppi/adapter-mysql

Storage adapter for MySQL. One materialization is one table. PlanetScale and MariaDB use the same client.

## Config

| Field | Type | Meaning |
| --- | --- | --- |
| `host` | string | Default `127.0.0.1` when `url` is unset |
| `port` | integer | Default `3306` when `url` is unset |
| `database` | string | Default unset when `url` is unset |
| `user` | string | Default `root` when `url` is unset |
| `ssl` | boolean | Driver `ssl`. Refused when the url sets `ssl`, `sslmode`, or `ssl-mode` and `ca` is unset |

`password`, `url`, and `ca` are secrets. `password` goes with `host`, `port`, `database`, and `user`. `url` is the whole connection string and uses the `mysql` scheme. `ca` is the PEM of a CA the server certificate must chain to, including the `BEGIN CERTIFICATE` and `END CERTIFICATE` lines.

When `ca` is set, the certificate chain and the server name are both checked. `ssl: false`, `ssl=false`, and `sslmode=disable` are refused. An `ssl` object in the url does not turn that check off.

When `ca` is unset, `ssl: true` checks the chain and the server name against the system trust store. An `ssl` query on the url is passed to mysql2 as written. mysql2 checks the server name only when that object sets `verifyIdentity`. A PlanetScale string sets `ssl={"rejectUnauthorized":true}` and does not set `verifyIdentity`.

An empty `url`, `ssl`, or `ca` is unset. `puppi init` writes an empty string where it has no local default.

### Host

```json
{
  "warehouse": {
    "config": {
      "host": "127.0.0.1",
      "port": 3306,
      "database": "app",
      "user": "root"
    },
    "secret_refs": { "password": "warehouse_password" }
  }
}
```

### PlanetScale or MariaDB

```json
{
  "warehouse": {
    "secret_refs": { "url": "warehouse_url" }
  }
}
```

`warehouse_url` is the connection string, password included. Set `ssl: true` only when that string has no `ssl`, `sslmode`, or `ssl-mode`. A PlanetScale string already has `ssl={"rejectUnauthorized":true}`. PlanetScale's certificate is in the system trust store, so `ca` stays unset.

### Private CA

```json
{
  "warehouse": {
    "secret_refs": {
      "url": "warehouse_url",
      "ca": "warehouse_ca"
    }
  }
}
```

`warehouse_ca` is the CA certificate. The connection checks the server certificate against that PEM and checks the server name. Leave `ssl` unset. The url may keep `ssl={"rejectUnauthorized":true}`.

## Tables

A storage ref is `<database>.<table>`. MySQL and MariaDB get `CREATE DATABASE IF NOT EXISTS` for that database. PlanetScale rejects `CREATE DATABASE`: the storage prefix has to be the database in the url, which the branch already has.

A write builds a second table and swaps it in with `RENAME TABLE`. A failed write leaves the previous table. Each table has an auto-increment primary key `_puppi_row` so PlanetScale accepts it. `read` omits that column. `query` returns the columns the statement selects, and its placeholders are `?`.

String columns are `LONGTEXT`. JSON columns come back parsed on MySQL 8, PlanetScale, and MariaDB 10.5 or newer. Two writes of the same table at once are not serialized. A sharded PlanetScale keyspace is not a target: the primary key is `AUTO_INCREMENT`.

## Column types

Each of these columns has its type as the column's comment, and `read` returns the types in `columns`.

| Type | MySQL column |
| --- | --- |
| `decimal` with a size up to `(65,30)` | `DECIMAL(p,s)` |
| `decimal` with a larger size or none | `LONGTEXT`, the exact text |
| `timestamptz` | `DATETIME(6)`, in UTC |
| `timestamp` | `DATETIME(6)` |
| `date` | `DATE` |
| `uuid` | `LONGTEXT` |

A decimal's size comes from the source column, such as Postgres `numeric(12,2)`, or from the asset's `schema`: `{ name: "total", type: "decimal", precision: 12, scale: 2 }`.

A value the column cannot hold, such as `infinity`, `NaN` or year 12026, fails the run with an error that names the column. Cast that column to text in the source query to store such values.

`query` and `read` return `DATE`, `DATETIME` and `DECIMAL` columns as text, because a JavaScript number or `Date` rounds them. A zero date such as `0000-00-00` is null. An expression such as `MAX(at)` over a `timestamptz` column comes back as a `timestamp`, still in UTC.
