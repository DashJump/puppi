/**
 * Connection setup and `pg.Pool` construction for `@puppi/adapter-postgres`.
 */

import { Pool, type PoolClient, type PoolConfig, types as pgTypes } from "pg";

export type { Pool, PoolClient, PoolConfig };

/** The `int8` type oid: what this adapter writes an integer column as. */
const INT8 = 20;

/**
 * pg hands `bigint` back as a string, which would turn an integer column
 * into a string one the moment a model or destination reads it. Parsed back
 * to a number while it is safe, so a materialization round-trips as written.
 */
const TYPE_PARSERS = {
  getTypeParser(oid: number, format?: "text" | "binary"): (value: string) => unknown {
    if (oid === INT8 && format !== "binary") return parseInt8;

    return pgTypes.getTypeParser(oid, format) as (value: string) => unknown;
  },
};

function parseInt8(value: string): number | string {
  const parsed = Number(value);

  return Number.isSafeInteger(parsed) ? parsed : value;
}

/**
 * What `pg.Pool` is given. `secrets.url` is `connectionString` when it is
 * non-empty, and then host, port, database, user, and password have to be
 * absent. `secrets.ca` is a PEM. The pool gets
 * `ssl: { ca, rejectUnauthorized: true }`, so the server certificate has to
 * chain to that CA and the server name has to match. node-postgres copies a
 * URL's `sslmode` over `ssl`, so those SSL parameters are removed from the
 * string when `ca` is set. `ssl` is refused when that url sets `sslmode`
 * and `ca` is absent. `channel_binding=require` sets `enableChannelBinding`
 * (pg 8.23 never reads the query parameter; the flag uses
 * SCRAM-SHA-256-PLUS when the server offers it). An empty string is unset,
 * because `puppi init` writes one where it has no local default.
 */
export function connectionConfig(
  config: Record<string, unknown>,
  secrets: Record<string, string>,
): PoolConfig {
  if (typeof config["url"] === "string" && config["url"] !== "") {
    throw new Error("postgres url is a secret; set secret_refs.url, not config.url");
  }

  const url = secrets["url"] ?? "";
  const mixed = ["host", "port", "database", "user"].filter((key) => present(config[key]));
  const password =
    (secrets["password"] ?? "") !== "" ||
    (typeof config["password"] === "string" && config["password"] !== "");

  if (url !== "" && (mixed.length > 0 || password)) {
    const names = password ? [...mixed, "password"] : mixed;

    throw new Error(`postgres url is the whole connection; remove ${names.join(", ")}`);
  }

  const ca = caPem(config, secrets);
  const connection: PoolConfig =
    url !== ""
      ? { connectionString: ca === undefined ? url : withoutSslParams(url) }
      : {
          host: (config["host"] as string) ?? "127.0.0.1",
          port: Number(config["port"] ?? 5432),
          database: (config["database"] as string) ?? "postgres",
          user: (config["user"] as string) ?? "postgres",
          password: secrets["password"] ?? (config["password"] as string),
        };

  if (ca !== undefined) {
    connection.ssl = { ca, rejectUnauthorized: true };
  } else if (typeof config["ssl"] === "boolean") {
    const mode = sslMode(url);

    if (mode !== null) {
      throw new Error(`postgres ssl is ${String(config["ssl"])} but the url sets sslmode=${mode}`);
    }

    connection.ssl = config["ssl"];
  }

  if (/(?:\?|&)channel_binding=require(?:&|$)/.test(url)) {
    connection.enableChannelBinding = true;
  }

  return connection;
}

/** Opens the pool with Puppi's `int8` parser and idle-socket error handler attached. */
export function createPool(
  config: Record<string, unknown>,
  secrets: Record<string, string>,
): Pool {
  const pool = new Pool({
    ...connectionConfig(config, secrets),
    max: 2,
    types: TYPE_PARSERS,
  });

  // An idle socket that dies emits `error` on the pool. The client is
  // already discarded; an unhandled `error` would exit the process.
  pool.on("error", ignoreConnectionError);

  return pool;
}

/**
 * A dropped socket emits `error` and also rejects the in-flight query.
 * The rejection is what the attempt classifies. This listener only keeps
 * that event from exiting the process.
 */
export function ignoreConnectionError(): void {
  return undefined;
}

/**
 * `secrets.ca` is the CA PEM. An empty string is unset. A CA in config
 * would be stored on the binding, so it is refused.
 */
function caPem(
  config: Record<string, unknown>,
  secrets: Record<string, string>,
): string | undefined {
  if (typeof config["ca"] === "string" && config["ca"].trim() !== "") {
    throw new Error("postgres ca is a secret; set secret_refs.ca, not config.ca");
  }

  const value = secrets["ca"];

  if (value === undefined || value.trim() === "") return undefined;

  if (config["ssl"] === false) {
    throw new Error("postgres ca verifies the server; remove ssl: false");
  }

  return value;
}

/** `sslmode` from a connection URL, or null when the URL does not set it. */
function sslMode(url: string): string | null {
  const mode = /[?&]sslmode=([^&]*)/.exec(url)?.[1] ?? null;

  return mode === null || mode === "" ? null : mode;
}

/**
 * The URL with the SSL parameters node-postgres would turn into `ssl`.
 * `sslmode=disable` cannot sit next to a CA: the CA means the connection
 * checks the server certificate.
 */
function withoutSslParams(url: string): string {
  if (sslMode(url) === "disable") {
    throw new Error("postgres ca verifies the server, but the url sets sslmode=disable");
  }

  const parsed = new URL(url);

  for (const name of ["sslmode", "sslrootcert", "sslcert", "sslkey", "ssl"]) {
    parsed.searchParams.delete(name);
  }

  return parsed.toString();
}

function present(value: unknown): boolean {
  return value !== undefined && value !== "";
}
