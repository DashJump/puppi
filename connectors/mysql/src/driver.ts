/**
 * Connection setup and `mysql2/promise` pool construction for `@puppi/adapter-mysql`.
 */

import { createPool, type Pool, type PoolOptions } from "mysql2/promise";

export type { Pool, PoolOptions };

/**
 * BIGINT comes back as digits. A value past `Number.MAX_SAFE_INTEGER` would
 * round if it became a number, so it stays a string. TINYINT(1) is MySQL's
 * boolean, and a 0/1 would change the column type on read. JSON is left to
 * the driver: MariaDB reports it as LONG_BLOB with `extendedFormat` `json`,
 * and `next()` parses that and MySQL's JSON type.
 */
const typeCast: PoolOptions["typeCast"] = (field, next) => {
  if (field.type === "TINY" && field.length === 1) {
    const value = field.string();

    return value === null ? null : value === "1";
  }

  if (field.type === "LONGLONG") {
    const value = field.string();

    if (value === null) return null;

    const parsed = Number(value);

    return Number.isSafeInteger(parsed) ? parsed : value;
  }

  return next();
};

interface MysqlConnection {
  options: PoolOptions;
  /** Database selected by the url or by `config.database`. Unset when neither sets one. */
  database: string | undefined;
}

const SSL_KEYS = ["ssl", "sslmode", "ssl-mode"] as const;

interface SslSpec {
  key: string;
  value: string;
}

/**
 * What `mysql2` is given. `secrets.url` is `uri` when it is non-empty, and
 * then host, port, database, user, and password have to be absent.
 * `secrets.ca` is a PEM. The pool gets `ssl: { ca, rejectUnauthorized: true,
 * verifyIdentity: true }`. mysql2 keeps that object and ignores an `ssl`
 * query on the uri, and it checks the server name only when `verifyIdentity`
 * is set. `ssl: false`, `ssl=false`, and `sslmode=disable` are refused when
 * `ca` is set. `ssl` is refused when the url sets `ssl`, `sslmode`, or
 * `ssl-mode` and `ca` is absent. An empty string is unset, because
 * `puppi init` writes one where it has no local default.
 */
function connectionConfig(
  config: Record<string, unknown>,
  secrets: Record<string, string>,
): MysqlConnection {
  if (typeof config["url"] === "string" && config["url"] !== "") {
    throw new Error("mysql url is a secret; set secret_refs.url, not config.url");
  }

  const url = secrets["url"] ?? "";
  const mixed = ["host", "port", "database", "user"].filter((key) => present(config[key]));
  const passwordSet = nonEmpty(secrets["password"]) || nonEmpty(config["password"]);

  if (url !== "" && (mixed.length > 0 || passwordSet)) {
    const names = passwordSet ? [...mixed, "password"] : mixed;

    throw new Error(`mysql url is the whole connection; remove ${names.join(", ")}`);
  }

  const ca = caPem(config, secrets);
  const database = configuredDatabase(config, url);
  const options: PoolOptions = {
    connectionLimit: 2,
    typeCast,
  };

  if (url !== "") {
    options.uri = ca === undefined ? url : withoutSslParams(url);
  } else {
    options.host = (config["host"] as string) ?? "127.0.0.1";
    options.port = Number(config["port"] ?? 3306);
    options.user = (config["user"] as string) ?? "root";

    const password = nonEmpty(secrets["password"])
      ? secrets["password"]
      : nonEmpty(config["password"])
        ? config["password"]
        : undefined;

    if (password !== undefined) options.password = password;
    if (database !== undefined) options.database = database;
  }

  if (ca !== undefined) {
    options.ssl = { ca, rejectUnauthorized: true, verifyIdentity: true };
  } else if (typeof config["ssl"] === "boolean") {
    const label = sslLabel(url);

    if (label !== null) {
      throw new Error(`mysql ssl is ${String(config["ssl"])} but the url sets ${label}`);
    }

    if (config["ssl"]) options.ssl = { rejectUnauthorized: true, verifyIdentity: true };
  }

  return { options, database };
}

/** Opens the `mysql2/promise` pool and reports the database selected by config or url. */
export function openPool(
  config: Record<string, unknown>,
  secrets: Record<string, string>,
): { pool: Pool; database: string | undefined } {
  const connection = connectionConfig(config, secrets);

  return {
    pool: createPool(connection.options),
    database: connection.database,
  };
}

/** True when a MySQL error reports a missing table or database. */
export function isMissing(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;

  return code === "ER_NO_SUCH_TABLE" || code === "ER_BAD_DB_ERROR";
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
    throw new Error("mysql ca is a secret; set secret_refs.ca, not config.ca");
  }

  const value = secrets["ca"];

  if (value === undefined || value.trim() === "") return undefined;

  if (config["ssl"] === false) {
    throw new Error("mysql ca verifies the server; remove ssl: false");
  }

  return value;
}

function configuredDatabase(config: Record<string, unknown>, url: string): string | undefined {
  if (url !== "") {
    const name = databaseName(parseMysqlUrl(url));

    return name === "" ? undefined : name;
  }

  return nonEmpty(config["database"]) ? config["database"] : undefined;
}

function parseMysqlUrl(url: string): URL {
  let parsed: URL;

  try {
    parsed = new URL(url);
  } catch {
    throw new Error("mysql url is not a valid URL");
  }

  if (parsed.protocol !== "mysql:") {
    throw new Error("mysql url must use the mysql scheme");
  }

  return parsed;
}

function databaseName(url: URL): string {
  const path = url.pathname.replace(/^\//, "");

  return path === "" ? "" : decodeURIComponent(path);
}

function sslSpecs(url: string): SslSpec[] {
  if (url === "") return [];

  const params = parseMysqlUrl(url).searchParams;
  const found: SslSpec[] = [];

  for (const key of SSL_KEYS) {
    const value = params.get(key);

    if (value !== null && value !== "") found.push({ key, value });
  }

  return found;
}

function sslLabel(url: string): string | null {
  const spec = sslSpecs(url)[0];

  if (!spec) return null;
  if (spec.key === "ssl" && spec.value.startsWith("{")) return "ssl";

  return `${spec.key}=${spec.value}`;
}

function sslDisabled(spec: SslSpec): boolean {
  if (spec.key === "ssl") {
    try {
      return JSON.parse(spec.value) === false;
    } catch {
      return /^(false|0|disable|disabled)$/i.test(spec.value);
    }
  }

  return /^(disable|disabled)$/i.test(spec.value);
}

/**
 * The url without the SSL parameters mysql2 would copy onto `ssl`.
 * `ssl=false` and `sslmode=disable` cannot sit next to a CA: the CA means
 * the connection checks the server certificate.
 */
function withoutSslParams(url: string): string {
  const disabled = sslSpecs(url).find(sslDisabled);

  if (disabled) {
    const label =
      disabled.key === "ssl" && disabled.value.startsWith("{")
        ? "ssl"
        : `${disabled.key}=${disabled.value}`;

    throw new Error(`mysql ca verifies the server, but the url sets ${label}`);
  }

  const parsed = parseMysqlUrl(url);

  for (const key of SSL_KEYS) parsed.searchParams.delete(key);

  return parsed.toString();
}

function present(value: unknown): boolean {
  return value !== undefined && value !== "";
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}
