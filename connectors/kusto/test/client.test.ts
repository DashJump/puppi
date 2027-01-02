import { readFileSync } from "node:fs";

import { commitStorageRef, pageStorageRef } from "@puppi/adapter-storage";
import type { Row } from "@puppi/sdk";
import { type KustoResponseDataSet, KustoResultTable } from "azure-kusto-data";
import { describe, expect, it } from "vite-plus/test";

import {
  type KustoDriver,
  kustoConnection,
  readSettings,
  rowsFromResponse,
  sdkDriver,
} from "../src/driver.js";
import connector, { Client } from "../src/index.js";
import { createMapping } from "../src/kql.js";
import { kustoString, MemoryKusto } from "./memory.js";

const config = {
  cluster_url: "https://events.eastus.kusto.windows.net",
  database: "app",
  tenant_id: "tenant",
  client_id: "client",
};
const secrets = { client_secret: "super-secret-value" };

const rows = JSON.parse(
  readFileSync(new URL("./fixtures/rows.json", import.meta.url), "utf8"),
) as Row[];

function mappingOf(command: string): unknown {
  const marker = 'mapping "puppi" ';
  const at = command.indexOf(marker);

  if (at < 0) throw new Error("missing mapping literal");

  return JSON.parse(kustoString(command.slice(at + marker.length)));
}

function adapter(driver = new MemoryKusto()): { client: Client; memory: MemoryKusto } {
  const memory = driver;

  return { client: new Client(config, secrets, { driver: memory }), memory };
}

describe("the kusto client", () => {
  it("declares the engine URL, the database, and the Entra app", () => {
    expect(connector).toMatchObject({
      type: "kusto",
      docs: "https://learn.microsoft.com/en-us/azure/data-explorer/ingest-data-streaming",
      configSchema: {
        cluster_url: "string",
        database: "string",
        tenant_id: "string",
        client_id: "string",
      },
      secretFields: ["client_secret"],
      auth: { scheme: "client" },
    });
  });

  it("exports the connector and Client", async () => {
    const imported = await import("../src/index.js");

    expect(Object.keys(imported).sort()).toEqual(["Client", "default"]);
  });

  it("keeps the client secret out of the cluster URL", () => {
    const settings = readSettings(config, secrets);
    const connection = kustoConnection(settings.config, settings.clientSecret);

    expect(connection.dataSource).toBe(config.cluster_url);
    expect(connection.dataSource).not.toContain(secrets.client_secret);
    expect(connection.applicationKey).toBe(secrets.client_secret);
    expect(connection.toString()).not.toContain(secrets.client_secret);
    expect(String(connection)).not.toContain(secrets.client_secret);
  });

  it("refuses a client secret stored in config, and a missing field", () => {
    expect(() => readSettings({ ...config, client_secret: "super-secret-value" }, secrets)).toThrow(
      /secret_refs\.client_secret/,
    );
    expect(() =>
      readSettings({ ...config, client_secret: "super-secret-value" }, secrets),
    ).not.toThrow(/super-secret-value/);
    expect(() => readSettings(config, {})).toThrow(/client_secret is required/);
    expect(() => readSettings({ ...config, cluster_url: "events.eastus" }, secrets)).toThrow(
      /absolute http\(s\) URL/,
    );
  });

  it("constructs the official clients and closes them", async () => {
    const settings = readSettings(config, secrets);
    const driver = sdkDriver(settings.config, settings.clientSecret);

    await driver.close();
  });

  it("turns a query response into rows, and keeps an unsafe long as a string", () => {
    const body = JSON.parse(
      readFileSync(new URL("./fixtures/query-v2.json", import.meta.url), "utf8"),
    ) as { FrameType: string }[];
    const frame = body.find((item) => item.FrameType === "DataTable");

    if (!frame) throw new Error("query-v2.json has no data table");

    const response = {
      primaryResults: [
        new KustoResultTable(frame as unknown as ConstructorParameters<typeof KustoResultTable>[0]),
      ],
    } as KustoResponseDataSet;
    const rowsFromService = rowsFromResponse(response);

    expect(rowsFromService).toEqual([
      { id: "a", n: 7, f: 1.5, ok: true, tags: ["x"], nothing: null },
      { id: "b", n: "9007199254740993", f: 2, ok: false, tags: { k: 1 }, nothing: null },
    ]);
  });

  it("keeps every digit of a datetime, and returns a decimal as text", () => {
    const frame = {
      TableName: "PrimaryResult",
      Columns: [
        { ColumnName: "at", ColumnType: "datetime" },
        { ColumnName: "total", ColumnType: "decimal" },
      ],
      Rows: [
        ["2026-12-31T23:59:59.1234567Z", "10.5"],
        [null, null],
      ],
    };
    const read = rowsFromResponse({
      primaryResults: [new KustoResultTable(frame)],
    } as KustoResponseDataSet);

    expect(read).toEqual([
      { at: "2026-12-31 23:59:59.1234567+00", total: "10.5" },
      { at: null, total: null },
    ]);
    expect(read.columns).toEqual([
      { name: "at", type: "timestamptz" },
      { name: "total", type: "decimal" },
    ]);
  });

  it("stores dates and sized decimals in native columns", async () => {
    const { client, memory } = adapter();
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

    await client.write("app.native", [row], { columns });

    expect(memory.calls.find(({ text }) => text.startsWith(".create table"))?.text).toContain(
      "(['price']:decimal, ['total']:string, ['at']:datetime, ['local']:datetime, ['day']:datetime)",
    );

    const read = await client.read("app.native");

    expect(read).toEqual([row]);
    expect(read.columns).toEqual(columns);
  });

  it("round-trips a materialization and replaces it on the next write", async () => {
    const { client, memory } = adapter();

    const written = await client.write("app.orders", rows);

    expect(written.stats).toMatchObject({ row_count: 2, bytes: null });
    expect(written.observed_schema).toEqual([
      { name: "id", type: "string" },
      { name: "n", type: "integer" },
      { name: "big", type: "integer" },
      { name: "f", type: "float" },
      { name: "ok", type: "boolean" },
      { name: "tags", type: "json" },
      { name: "nothing", type: "null" },
    ]);
    expect(await client.read("app.orders")).toEqual(rows);

    await client.write("app.orders", [{ id: "c" }]);

    expect(await client.read("app.orders")).toEqual([{ id: "c" }]);
    expect(memory.calls.every((call) => call.database === "app")).toBe(true);
    expect(memory.calls.every((call) => !call.text.includes(secrets.client_secret))).toBe(true);

    const ingestAt = memory.calls.findIndex((call) => call.kind === "ingest");
    const renameAt = memory.calls.findIndex((call) => call.text.startsWith(".rename"));

    expect(ingestAt).toBeGreaterThan(-1);
    expect(renameAt).toBeGreaterThan(ingestAt);

    await client.close();
  });

  it("leaves the previous table when ingestion fails", async () => {
    const { client, memory } = adapter();

    await client.write("app.orders", [{ id: "a" }]);
    memory.failIngest = true;

    await expect(client.write("app.orders", [{ id: "b" }])).rejects.toThrow(/ingest rejected/);
    expect(await client.read("app.orders")).toEqual([{ id: "a" }]);

    await client.close();
  });

  it("passes a KQL string through and rejects positional parameters", async () => {
    const seen: string[] = [];
    const driver: KustoDriver = {
      async query(_database: string, kql: string) {
        seen.push(kql);
        return [{ Count: 1 }];
      },
      async management() {
        return [];
      },
      async ingest() {},
      async close() {},
    };
    const client = new Client(config, secrets, { driver });

    expect(await client.query("['sales.orders'] | count")).toEqual([{ Count: 1 }]);
    expect(seen).toEqual(["['sales.orders'] | count"]);
    await expect(client.query("['sales.orders']", ["paid"])).rejects.toThrow(
      /no positional parameters/,
    );

    await client.close();
  });

  it("reads an async iterable twice, once for the schema and once for the rows", async () => {
    const { client } = adapter();
    const source = [[{ id: "a", n: 1 }], [{ id: "b", n: 2 }]];
    const rowsFromSource = {
      [Symbol.asyncIterator](): AsyncGenerator<Row[]> {
        return (async function* () {
          for (const batch of source) yield batch;
        })();
      },
    };

    await client.write("app.orders", rowsFromSource);

    expect(await client.read("app.orders")).toEqual([
      { id: "a", n: 1 },
      { id: "b", n: 2 },
    ]);

    await client.close();
  });

  it("splits a row set that would exceed 4 MB and rejects one row over that", async () => {
    const { client, memory } = adapter();
    const blob = "a".repeat(2_500_000);

    await client.write("app.bulk", [{ blob }, { blob: `${blob}b` }]);

    const ingested = memory.calls.filter((call) => call.kind === "ingest");

    expect(ingested.length).toBeGreaterThan(1);
    for (const call of ingested) expect(call.bytes ?? 0).toBeLessThanOrEqual(4_000_000);
    expect(await client.read("app.bulk")).toEqual([{ blob }, { blob: `${blob}b` }]);

    await expect(client.write("app.huge", [{ blob: "a".repeat(4_000_001) }])).rejects.toThrow(
      /row over 4 MB/,
    );

    await client.close();
  });

  it("drops pages and a commit marker, and can leave the pages", async () => {
    const { client } = adapter();
    const page = pageStorageRef("app.orders", "a".repeat(32));
    const commit = commitStorageRef("app.orders");

    await client.write(page, [{ id: 1 }]);
    await client.write(commit, [{ id: "marker" }]);
    await client.write("app.orders", [{ id: 2 }]);
    await client.drop("app.orders", { pages: false });

    expect(await client.read(page)).toEqual([{ id: 1 }]);
    await expect(client.read(commit)).rejects.toThrow(/missing table/);
    await expect(client.read("app.orders")).rejects.toThrow(/missing table/);

    await client.write("app.orders", [{ id: 3 }]);
    await client.drop("app.orders");
    await client.drop("app.orders");

    await expect(client.read(page)).rejects.toThrow(/missing table/);

    await client.close();
  });

  it("quotes a table name that contains a quote", async () => {
    const { client } = adapter();

    await client.write("app.o'rders", [{ id: "a" }]);

    expect(await client.read("app.o'rders")).toEqual([{ id: "a" }]);

    await client.close();
  });

  it("emits the ingestion mapping command for a normal column name", async () => {
    const columns = [{ name: "id", type: "string" }];
    const command = createMapping("app.orders", columns);

    expect(command).toBe(
      '.create-or-alter table [\'app.orders\'] ingestion json mapping "puppi" \'[{"column":"id","path":"$[\\\'id\\\']","datatype":"string"}]\'',
    );
    expect(mappingOf(command)).toEqual([{ column: "id", path: "$['id']", datatype: "string" }]);
    await expect(new MemoryKusto().management("app", command)).resolves.toEqual([]);
  });

  it("emits the ingestion mapping command for a column name with a quote and a backslash", async () => {
    const name = "a'b\\c";
    const columns = [{ name, type: "string" }];
    const command = createMapping("app.orders", columns);

    expect(command).toBe(
      '.create-or-alter table [\'app.orders\'] ingestion json mapping "puppi" \'[{"column":"a\\\'b\\\\\\\\c","path":"$[\\\'a\\\\\\\\\\\'b\\\\\\\\\\\\\\\\c\\\']","datatype":"string"}]\'',
    );
    expect(mappingOf(command)).toEqual([
      { column: name, path: "$['a\\'b\\\\c']", datatype: "string" },
    ]);

    const { client } = adapter();

    await client.write("app.orders", [{ [name]: "v" }]);

    expect(await client.read("app.orders")).toEqual([{ [name]: "v" }]);

    await client.close();
  });

  it("rejects a mapping command that closes the KQL string at the first quote", async () => {
    const broken =
      '.create-or-alter table [\'t\'] ingestion json mapping "puppi" \'[{"column":"id","path":"$[\'id\']","datatype":"string"}]\'';

    await expect(new MemoryKusto().management("app", broken)).rejects.toThrow(
      /kusto mapping command is truncated/,
    );
  });

  it("hides the client secret when a driver error repeats it", async () => {
    const driver: KustoDriver = {
      async query() {
        throw new Error("token failed for super-secret-value");
      },
      async management() {
        return [];
      },
      async ingest() {},
      async close() {},
    };
    const client = new Client(config, secrets, { driver });

    await expect(client.read("app.orders")).rejects.toThrow(/token failed for \*\*\*\*/);

    try {
      await client.read("app.orders");
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain(secrets.client_secret);
    }

    await client.close();
  });
});
