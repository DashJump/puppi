import { readFileSync } from "node:fs";

import { describe, expect, it } from "vite-plus/test";

import connector, { Client, type SnowflakeConnectionOptions } from "../src/index.js";

interface Case {
  name: string;
  config: Record<string, unknown>;
  secrets: Record<string, string>;
  throw?: string;
  options?: SnowflakeConnectionOptions;
}

const cases = JSON.parse(
  readFileSync(new URL("fixtures/connection.json", import.meta.url), "utf8"),
) as Case[];

describe("connection config", () => {
  it("keeps private_key and password as the secrets", () => {
    expect(connector).toMatchObject({
      type: "snowflake",
      docs: "https://docs.snowflake.com/en/developer-guide/node-js/nodejs-driver",
      configSchema: {
        account: "string",
        warehouse: "string",
        database: "string",
        schema: "string",
        role: "string",
        user: "string",
      },
      secretFields: ["private_key", "password"],
      auth: { scheme: "client" },
    });
  });

  it.each(cases)("$name", async (entry) => {
    if (entry.throw) {
      expect(() => new Client(entry.config, entry.secrets)).toThrow(entry.throw);

      const leaked = configuredSecret(entry.config);

      if (leaked) {
        expect(() => new Client(entry.config, entry.secrets)).toThrow(
          expect.not.stringContaining(leaked),
        );
      }

      return;
    }

    let built: SnowflakeConnectionOptions | undefined;
    const client = new Client(entry.config, entry.secrets, {
      connect: async (options) => {
        built = options;

        return {
          async execute() {
            return [];
          },
          async close() {
            return undefined;
          },
        };
      },
    });

    await client.query("select 1");
    expect(built).toEqual(entry.options);
    await client.close();
  });
});

function configuredSecret(config: Record<string, unknown>): string | undefined {
  for (const key of ["password", "private_key"]) {
    const value = config[key];

    if (typeof value === "string" && value !== "") return value;
  }

  return undefined;
}
