import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";

import connector, { Client } from "../src/index.js";
import { pools, reset } from "./driver.js";

vi.mock("mysql2/promise", async () => {
  const driver = await import("./driver.js");

  return { createPool: driver.createPool };
});

interface Parameters {
  host: string;
  port: number;
  database: string | null;
  user: string;
  password: string | null;
  ssl: false | Record<string, unknown>;
}

interface Case {
  name: string;
  config: Record<string, unknown>;
  secrets: Record<string, string>;
  throw?: string;
  parameters?: Parameters;
}

interface ParsedSsl {
  ca?: string | string[] | Buffer | Buffer[];
  rejectUnauthorized?: boolean;
  verifyIdentity?: boolean;
}

interface ParsedPool {
  connectionLimit: number;
  connectionConfig: {
    host: string;
    port: number;
    database: string | undefined;
    user: string | undefined;
    password: string | undefined;
    ssl: false | ParsedSsl;
  };
}

const load = createRequire(import.meta.url);
const PoolConfig = load(
  join(dirname(load.resolve("mysql2/package.json")), "lib/pool_config.js"),
) as new (options: object) => ParsedPool;

const cases = JSON.parse(
  readFileSync(new URL("fixtures/pool.json", import.meta.url), "utf8"),
) as Case[];

describe("connection config", () => {
  it("declares ssl, and keeps password, url, and ca as the secrets", () => {
    expect(connector).toMatchObject({
      type: "mysql",
      configSchema: {
        host: "string",
        port: "integer",
        database: "string",
        user: "string",
        ssl: "boolean",
      },
      secretFields: ["password", "url", "ca"],
    });
  });

  it.each(cases)("$name", (entry) => {
    reset();

    if (entry.throw) {
      const message = openMessage(entry.config, entry.secrets);

      expect(message).toContain(entry.throw);

      for (const secret of Object.values(entry.secrets)) {
        if (secret !== "") expect(message).not.toContain(secret);
      }

      return;
    }

    const wanted = entry.parameters;

    if (!wanted) throw new Error(`${entry.name} needs parameters`);

    const opened = new Client(entry.config, entry.secrets);

    expect(opened).toBeInstanceOf(Client);

    const built = pools.at(-1);

    if (!built) throw new Error(`${entry.name} did not open a pool`);

    const parsed = new PoolConfig(built).connectionConfig;

    expect(parsed.host).toBe(wanted.host);
    expect(parsed.port).toBe(wanted.port);
    expect(parsed.database ?? null).toBe(wanted.database);
    expect(parsed.user).toBe(wanted.user);
    expect(parsed.password ?? null).toBe(wanted.password);
    expect(parsed.ssl).toEqual(wanted.ssl);
    expect(new PoolConfig(built).connectionLimit).toBe(2);
  });

  it("refuses a url that is not mysql, and the error omits the password", () => {
    const password = "supersecret";
    const message = openMessage({}, { url: `http://root:${password}@db.example/app` });

    expect(message).toContain("mysql scheme");
    expect(message).not.toContain(password);
  });

  it("refuses a url that does not parse, and the error omits the secret", () => {
    const secret = "not a url supersecret";
    const message = openMessage({}, { url: secret });

    expect(message).toContain("not a valid URL");
    expect(message).not.toContain(secret);
  });
});

function openMessage(config: Record<string, unknown>, secrets: Record<string, string>): string {
  try {
    const opened = new Client(config, secrets);

    return `opened ${opened.constructor.name}`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
