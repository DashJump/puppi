import { readFileSync } from "node:fs";

import { BigQuery } from "@google-cloud/bigquery";
import { contentHash, deriveSchema, pageKeyFor, pageStorageRef } from "@puppi/adapter-storage";
import type { Row } from "@puppi/sdk";
import { describe, expect, it } from "vite-plus/test";

import { clientOptions, emptyTableSql, integerFromApi, typedRows } from "../src/driver.js";
import connector, { Client } from "../src/index.js";
import { MemoryDriver } from "./memory.js";

const config = { project_id: "puppi-project", dataset: "analytics", location: "US" };
const credentials = readFileSync(new URL("fixtures/service-account.json", import.meta.url), "utf8");
const secrets = { credentials };
const marker = "not-a-real-private-key";
const rows = JSON.parse(
  readFileSync(new URL("fixtures/rows.json", import.meta.url), "utf8"),
) as Row[];
const ndjson = readFileSync(new URL("fixtures/orders.ndjson", import.meta.url), "utf8");
const load = JSON.parse(readFileSync(new URL("fixtures/load.json", import.meta.url), "utf8")) as {
  sourceFormat: string;
  writeDisposition: string;
  location: string;
  fields: { name: string; type: string; mode: string }[];
};
const integers = JSON.parse(
  readFileSync(new URL("fixtures/integers.json", import.meta.url), "utf8"),
) as { raw: string; value: number | string }[];

function harness(): { client: Client; driver: MemoryDriver } {
  const driver = new MemoryDriver();
  const client = new Client(config, secrets, { driver });

  return { client, driver };
}

describe("the bigquery connector", () => {
  it("declares project, dataset, and location, and keeps the service account a secret", () => {
    expect(connector).toMatchObject({
      type: "bigquery",
      docs: "https://cloud.google.com/bigquery/docs/batch-loading-data",
      configSchema: { project_id: "string", dataset: "string", location: "string" },
      secretFields: ["credentials"],
      auth: { scheme: "client" },
    });
  });

  it("passes the service account to the client and takes the project from config", () => {
    const options = clientOptions(config, secrets);

    expect(options.projectId).toBe("puppi-project");
    expect(options.dataset).toBe("analytics");
    expect(options.location).toBe("US");
    expect(options.credentials["client_email"]).toBe("puppi@puppi-project.iam.gserviceaccount.com");
    expect(options.credentials["private_key"]).toBe(marker);
    expect(options.credentials["project_id"]).toBe("other-project");
  });

  it("builds a BigQuery client locally", () => {
    const bigquery = new BigQuery(clientOptions(config, secrets));

    expect(bigquery.projectId).toBe("puppi-project");
    expect(bigquery.location).toBe("US");
  });

  it.each(["project_id", "dataset", "location"] as const)("requires %s", (key) => {
    const incomplete = { ...config, [key]: "" };

    expect(() => new Client(incomplete, secrets)).toThrow(`bigquery ${key} is required`);
  });

  it("refuses credentials in config and does not repeat the secret", () => {
    expect(() => new Client({ ...config, credentials }, {})).toThrow(
      "bigquery credentials are a secret; set secret_refs.credentials, not config.credentials",
    );

    let refused: Error | undefined;

    try {
      const client = new Client({ ...config, credentials: marker }, {});

      void client;
    } catch (error) {
      refused = error instanceof Error ? error : new Error(String(error));
    }

    expect(refused?.message).toContain("secret_refs.credentials");
    expect(refused?.message).not.toContain(marker);
  });

  it("rejects an empty secret, invalid JSON, and a JSON object without the account fields", () => {
    expect(() => new Client(config, { credentials: "  " })).toThrow(
      "bigquery credentials are empty; set secret_refs.credentials",
    );
    expect(() => new Client(config, { credentials: `${marker}{` })).toThrow(
      "bigquery credentials are not JSON",
    );

    let rejected: Error | undefined;

    try {
      const client = new Client(config, { credentials: `${marker}{` });

      void client;
    } catch (error) {
      rejected = error instanceof Error ? error : new Error(String(error));
    }

    expect(rejected?.message).toBe("bigquery credentials are not JSON");
    expect(rejected?.message).not.toContain(marker);

    expect(() => new Client(config, { credentials: "{}" })).toThrow(
      "bigquery credentials need client_email and private_key",
    );
  });
});

describe("writes", () => {
  it("loads newline-delimited JSON with WRITE_TRUNCATE", async () => {
    const { client, driver } = harness();
    const written = await client.write("prod.orders", rows);

    expect(driver.ensured).toEqual([{ dataset: "analytics", location: "US" }]);
    expect(driver.loads).toHaveLength(1);
    expect(driver.loads[0]).toMatchObject({
      dataset: "analytics",
      table: "prod__orders",
      ...load,
    });
    expect(driver.loads[0]?.ndjson).toBe(ndjson);
    expect(written.storage_ref).toBe("prod.orders");
    expect(written.observed_schema).toEqual(deriveSchema(rows));
    expect(written.stats).toMatchObject({
      row_count: rows.length,
      bytes: Buffer.byteLength(ndjson),
      content_hash: contentHash(rows),
    });
    expect(await client.read("prod.orders")).toEqual(rows);
    expect(JSON.stringify(driver.loads)).not.toContain(marker);
  });

  it("loads dates and sized decimals into native columns", async () => {
    const { client, driver } = harness();
    const columns = [
      { name: "price", type: "decimal", precision: 12, scale: 2 },
      { name: "total", type: "decimal" },
      { name: "at", type: "timestamptz" },
      { name: "local", type: "timestamp" },
      { name: "day", type: "date" },
    ];
    const row = {
      price: "10.50",
      total: "1.230",
      at: "2026-06-01 09:00:00.5+00",
      local: "2026-06-01 09:00:00",
      day: "2026-06-01",
    };

    const wide = { name: "wide", type: "decimal", precision: 76, scale: 38 };
    const wider = { name: "wider", type: "decimal", precision: 77, scale: 38 };

    await client.write("prod.native", [{ ...row, wide: "1", wider: "1" }], {
      columns: [...columns, wide, wider],
    });

    const sent = driver.loads[0];

    expect(sent?.fields.map(({ mode: _, name: __, ...field }) => field)).toEqual([
      { type: "NUMERIC", precision: "12", scale: "2", description: "decimal(12,2)" },
      { type: "STRING", description: "decimal" },
      { type: "TIMESTAMP", description: "timestamptz" },
      { type: "DATETIME", description: "timestamp" },
      { type: "DATE", description: "date" },
      { type: "BIGNUMERIC", precision: "76", scale: "38", description: "decimal(76,38)" },
      { type: "STRING", description: "decimal(77,38)" },
    ]);
    expect(JSON.parse(sent?.ndjson ?? "")).toMatchObject({ at: "2026-06-01 09:00:00.5+00:00" });

    const read = await client.read("prod.native");

    expect(read[0]).toMatchObject(row);
    expect(read.columns).toEqual([...columns, wide, wider]);
  });

  it("returns the client's date and numeric objects as exact text", () => {
    const schema = {
      fields: [
        { name: "small", type: "NUMERIC" },
        { name: "at", type: "TIMESTAMP" },
        { name: "local", type: "DATETIME" },
        { name: "day", type: "DATE" },
        { name: "body", type: "JSON" },
        { name: "none", type: "NUMERIC" },
      ],
    };
    const cells = [
      "0.0000001",
      "1798761599123456",
      "2026-06-01T09:00:00.000001",
      "2026-12-01",
      '{"toFixed":1}',
      null,
    ];
    const read = typedRows(
      // oxlint-disable-next-line no-underscore-dangle -- the parser the client runs on a response
      BigQuery.mergeSchemaWithRows_(schema, [{ f: cells.map((v) => ({ v })) }], {
        wrapIntegers: false,
        parseJSON: true,
      }) as Row[],
    );

    expect(read).toEqual([
      {
        small: "0.0000001",
        at: "2026-12-31 23:59:59.123456+00",
        local: "2026-06-01 09:00:00.000001",
        day: "2026-12-01",
        body: { toFixed: 1 },
        none: null,
      },
    ]);
    expect(read.columns).toEqual([
      { name: "small", type: "decimal" },
      { name: "at", type: "timestamptz" },
      { name: "local", type: "timestamp" },
      { name: "day", type: "date" },
    ]);
  });

  it("stores one copy when the same rows are written twice", async () => {
    const { client, driver } = harness();

    await client.write("prod.orders", rows);
    await client.write("prod.orders", rows);

    expect(await client.read("prod.orders")).toEqual(rows);
    expect(driver.loads).toHaveLength(2);
    expect(driver.loads.every((entry) => entry.writeDisposition === "WRITE_TRUNCATE")).toBe(true);
  });

  it("replaces an empty table with the next write", async () => {
    const { client, driver } = harness();
    const sql = readFileSync(new URL("fixtures/empty-table.sql", import.meta.url), "utf8").trim();

    expect(
      emptyTableSql("puppi-project", "analytics", "prod__empty", [
        { name: "_empty", type: "BOOL", mode: "NULLABLE" },
      ]),
    ).toBe(sql);
    expect(
      emptyTableSql("puppi`project", "analytics", "t", [
        { name: "id", type: "STRING", mode: "NULLABLE" },
      ]),
    ).toBe("CREATE OR REPLACE TABLE `puppi``project`.`analytics`.`t` (`id` STRING)");

    const written = await client.write("prod.empty", []);

    expect(written.stats.row_count).toBe(0);
    expect(written.observed_schema).toEqual([]);
    expect(driver.empties).toEqual([
      {
        dataset: "analytics",
        table: "prod__empty",
        location: "US",
        fields: [{ name: "_empty", type: "BOOL", mode: "NULLABLE" }],
      },
    ]);
    expect(await client.read("prod.empty")).toEqual([]);

    await client.write("prod.empty", [{ id: "a" }]);

    expect(await client.read("prod.empty")).toEqual([{ id: "a" }]);
  });

  it("reads a JSON date back as an ISO string", async () => {
    const { client } = harness();
    const when = new Date("2020-01-01T00:00:00.000Z");

    await client.write("prod.dated", [{ note: when }]);

    expect(await client.read("prod.dated")).toEqual([{ note: when.toISOString() }]);
  });

  it("streams a restartable iterable twice and keeps the previous table when the second pass fails", async () => {
    const { client } = harness();

    await client.write("prod.keep", [{ id: "old" }]);

    const batches = [[{ id: "a" }], [{ id: "b" }]];
    const stream = {
      [Symbol.asyncIterator](): AsyncGenerator<Row[]> {
        return (async function* () {
          yield* batches;
        })();
      },
    };
    const written = await client.write("prod.stream", stream);

    expect(written.stats.row_count).toBe(2);
    expect(await client.read("prod.stream")).toEqual([{ id: "a" }, { id: "b" }]);

    let pass = 0;
    const flaky = {
      [Symbol.asyncIterator](): AsyncGenerator<Row[]> {
        pass += 1;
        const current = pass;

        return (async function* () {
          yield [{ id: "new" }];
          if (current === 2) throw new Error("stopped");
        })();
      },
    };

    await expect(client.write("prod.keep", flaky)).rejects.toThrow("stopped");
    expect(await client.read("prod.keep")).toEqual([{ id: "old" }]);
  });

  it("turns API integers into numbers while they are safe", () => {
    for (const entry of integers) {
      expect(integerFromApi(entry.raw)).toEqual(entry.value);
    }
  });
});

describe("drop and query", () => {
  it("removes the table and its pages, and a second drop is a no-op", async () => {
    const { client } = harness();
    const ref = "prod.orders";
    const key = pageKeyFor([], { page: 1 });

    await client.write(ref, [{ id: "a" }]);
    await client.write(pageStorageRef(ref, key), [{ id: "page" }]);
    await client.drop(ref);

    await expect(client.read(ref)).rejects.toMatchObject({ status: 404 });
    await expect(client.read(pageStorageRef(ref, key))).rejects.toMatchObject({ status: 404 });
    await client.drop(ref);
  });

  it("leaves pages in place when drop is asked to", async () => {
    const { client } = harness();
    const ref = "prod.orders";
    const key = pageKeyFor([], { page: 1 });

    await client.write(ref, [{ id: "a" }]);
    await client.write(pageStorageRef(ref, key), [{ id: "page" }]);
    await client.drop(ref, { pages: false });

    await expect(client.read(ref)).rejects.toMatchObject({ status: 404 });
    expect(await client.read(pageStorageRef(ref, key))).toEqual([{ id: "page" }]);
  });

  it("rejects a storage ref that is not prefix.name", async () => {
    const { client } = harness();

    await expect(client.write("orders", [])).rejects.toThrow(/malformed storage_ref/);
  });

  it("forwards SQL, positional params, and the location", async () => {
    const { client, driver } = harness();
    const sql = "select count(*) as c from `puppi-project.analytics.prod__orders` where id = ?";

    driver.nextQuery = [{ c: 1 }];

    await expect(client.query(sql, ["a"])).resolves.toEqual([{ c: 1 }]);
    expect(driver.queries).toEqual([{ sql, params: ["a"], location: "US" }]);
    expect(JSON.stringify(driver.queries)).not.toContain(marker);
  });

  it("copies a numeric Google code onto status and leaves the secret out of the message", async () => {
    const { client } = harness();

    let missing: Error | undefined;

    try {
      await client.read("prod.missing");
    } catch (error) {
      missing = error instanceof Error ? error : new Error(String(error));
    }

    expect(missing).toMatchObject({ status: 404, code: 404 });
    expect(missing?.message).not.toContain(marker);
  });
});
