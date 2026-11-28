import { readFileSync } from "node:fs";

import type { MongoClientOptions } from "mongodb";
import { MongoClient } from "mongodb";
import { describe, expect, it } from "vite-plus/test";

import connector, { Client } from "../src/index.js";
import { MemoryMongo } from "./memory.js";

interface Case {
  name: string;
  config: Record<string, unknown>;
  secrets: Record<string, string>;
  throw?: string;
  database?: string;
  url?: string;
  tls?: boolean;
  ca?: boolean;
}

const PEM = "-----BEGIN CERTIFICATE-----\nY2E=\n-----END CERTIFICATE-----\n";

function refuseOpen(): MemoryMongo {
  throw new Error("opened");
}

const cases = JSON.parse(
  readFileSync(new URL("fixtures/client.json", import.meta.url), "utf8"),
) as Case[];

describe("connection settings", () => {
  it("keeps url and ca as secrets", () => {
    expect(connector).toMatchObject({
      type: "mongodb",
      docs: "https://www.mongodb.com/docs/drivers/node/current/connect/",
      configSchema: { database: "string" },
      secretFields: ["url", "ca"],
      auth: { scheme: "client" },
    });
  });

  it.each(cases)("$name", async (entry) => {
    if (entry.throw) {
      let thrown: unknown;

      try {
        const created = new Client(entry.config, entry.secrets, refuseOpen);

        await created.close();
      } catch (error: unknown) {
        thrown = error;
      }

      const message = thrown instanceof Error ? thrown.message : String(thrown);

      expect(message).toContain(entry.throw);
      expect(message).not.toContain("s3cret-value");
      expect(message).not.toContain("BEGIN CERTIFICATE");
      return;
    }

    let url = "";
    let options: MongoClientOptions | undefined;
    const client = new Client(entry.config, entry.secrets, (nextUrl, nextOptions) => {
      url = nextUrl;
      options = nextOptions;
      return new MemoryMongo();
    });

    expect(url).toBe(entry.url ?? entry.secrets["url"]?.trim());
    expect(options?.maxPoolSize).toBe(2);
    expect(options?.tls).toBe(entry.tls ? true : undefined);
    expect(options?.ca).toBe(entry.ca ? entry.secrets["ca"] : undefined);
    expect(options?.tlsCAFile).toBeUndefined();

    await client.close();
  });

  it("gives an Atlas url and a CA to the driver without connecting", async () => {
    const url =
      "mongodb+srv://user:s3cret-value@cluster0.example.mongodb.net/app?retryWrites=true&w=majority";
    const driver = new MongoClient(url, { tls: true, ca: PEM, maxPoolSize: 2 });

    try {
      expect(driver.options.srvHost).toBe("cluster0.example.mongodb.net");
      expect(driver.options.tls).toBe(true);
      expect(driver.options.ca).toEqual(PEM);
      expect(driver.options.dbName).toBe("app");
      expect(driver.options.maxPoolSize).toBe(2);
    } finally {
      await driver.close();
    }
  });
});
