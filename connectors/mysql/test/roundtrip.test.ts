import { pageIndexRef, pageKeyFor, pageStorageRef } from "@puppi/adapter-storage";
import type { Row } from "@puppi/sdk";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { Client } from "../src/index.js";
import { failNextInserts, queries, reset, setMariaDbJson } from "./driver.js";

vi.mock("mysql2/promise", async () => {
  const driver = await import("./driver.js");

  return { createPool: driver.createPool };
});

const PASSWORD = "s3cret";

let adapter: Client;

beforeAll(() => {
  reset();
  adapter = new Client(
    { host: "127.0.0.1", database: "app", user: "root" },
    { password: PASSWORD },
  );
});

afterEach(() => {
  setMariaDbJson(false);
  failNextInserts(0);
});

afterAll(async () => {
  await adapter.close();
});

describe("reading a materialization back", () => {
  it("returns every column with the type it was written as, and omits the row id", async () => {
    const rows = [
      { id: "a", n: 7, big: 9_007_199_254_740_991, f: 1.5, ok: true, tags: ["x"], nothing: null },
      { id: "b", n: 8, big: 2, f: 2, ok: false, tags: { k: 1 }, nothing: 3 },
    ];
    const written = await adapter.write("types.round", rows);
    const read = await adapter.read(written.storage_ref);

    expect(read.sort((x, y) => String(x["id"]).localeCompare(String(y["id"])))).toEqual(rows);
    expect(read.some((row) => "_puppi_row" in row)).toBe(false);
    expect(written.observed_schema).toEqual([
      { name: "id", type: "string" },
      { name: "n", type: "integer" },
      { name: "big", type: "integer" },
      { name: "f", type: "float" },
      { name: "ok", type: "boolean" },
      { name: "tags", type: "json" },
      { name: "nothing", type: "integer|null" },
    ]);
  });

  it("stores dates and sized decimals in native columns, and query returns their types", async () => {
    const columns = [
      { name: "price", type: "decimal", precision: 12, scale: 2 },
      { name: "total", type: "decimal" },
      { name: "wide", type: "decimal", precision: 66, scale: 2 },
      { name: "at", type: "timestamptz" },
      { name: "local", type: "timestamp" },
      { name: "day", type: "date" },
    ];
    const row = {
      price: "10.50",
      total: "1.230",
      wide: "1.00",
      at: "2026-06-01 09:00:00.5+00",
      local: "2026-06-01 09:00:00",
      day: "2026-06-01",
    };

    await adapter.write("native.orders", [row], { columns });

    const created = queries.find(
      ({ sql }) => sql.startsWith("CREATE TABLE") && sql.includes("price"),
    );
    const queried = await adapter.query("SELECT * FROM `native`.`orders`");

    expect(created?.sql).toContain(
      "`price` decimal(12,2) COMMENT 'decimal(12,2)', `total` longtext COMMENT 'decimal', " +
        "`wide` longtext COMMENT 'decimal(66,2)', `at` datetime(6) COMMENT 'timestamptz', " +
        "`local` datetime(6) COMMENT 'timestamp', `day` date COMMENT 'date'",
    );
    expect(queried[0]).toMatchObject(row);
    expect(queried.columns).toEqual([columns[0], columns[3], columns[4], columns[5]]);
    expect((await adapter.read("native.orders")).columns).toEqual(columns);
  });

  it("reads a json date back as an ISO string", async () => {
    const when = new Date("2020-01-01T00:00:00.000Z");

    await adapter.write("json.when", [{ note: when }]);

    expect(await adapter.read("json.when")).toEqual([{ note: when.toISOString() }]);
  });

  it("parses a MariaDB JSON column through the driver", async () => {
    setMariaDbJson(true);

    const rows = [{ id: "a", tags: ["x"] }];

    await adapter.write("maria.rows", rows);

    expect(await adapter.read("maria.rows")).toEqual(rows);
  });

  it("replaces a table with the same rows, and leaves no swap table behind", async () => {
    const rows = [{ id: 1, note: "kept" }];

    await adapter.write("swap.again", rows);
    await adapter.write("swap.again", rows);

    expect(await adapter.read("swap.again")).toEqual(rows);
    expect(await tableNames("swap")).toEqual(["again"]);
  });

  it("leaves the previous table when the insert fails", async () => {
    await adapter.write("app.kept", [{ id: 1 }]);
    failNextInserts(1);

    await expect(adapter.write("app.kept", [{ id: 2 }])).rejects.toMatchObject({
      code: "ER_LOCK_DEADLOCK",
    });
    expect(await adapter.read("app.kept")).toEqual([{ id: 1 }]);
  });

  it("does not create the database the connection already selected", async () => {
    queries.length = 0;
    await adapter.write("app.local", [{ id: 1 }]);

    expect(queries.some((query) => query.sql.startsWith("CREATE DATABASE"))).toBe(false);

    await adapter.write("other.remote", [{ id: 1 }]);

    expect(queries.some((query) => query.sql === "CREATE DATABASE IF NOT EXISTS `other`")).toBe(
      true,
    );
  });

  it("keeps a sibling page when the main table is replaced, and drop removes both", async () => {
    const ref = "pages.main";
    const key = pageKeyFor([], { page: 1 });
    const page = pageStorageRef(ref, key);

    await adapter.write(page, [{ id: 1 }]);
    await adapter.write(ref, [{ id: 2 }]);
    await adapter.write(pageIndexRef(ref), [{ keys: key }]);

    expect(await adapter.read(page)).toEqual([{ id: 1 }]);
    expect(await adapter.read(ref)).toEqual([{ id: 2 }]);

    await adapter.drop(ref);

    await expect(adapter.read(ref)).rejects.toMatchObject({ code: "ER_NO_SUCH_TABLE" });
    await expect(adapter.read(page)).rejects.toMatchObject({ code: "ER_NO_SUCH_TABLE" });
    await adapter.drop(ref);
  });

  it("reads a restarted batch stream twice and widens the schema", async () => {
    const batches = [[{ id: 1 }], [{ id: 2, extra: true }]];
    const written = await adapter.write("stream.rows", restartable(batches));

    expect(written.stats.row_count).toBe(2);
    expect(await adapter.read("stream.rows")).toEqual([
      { id: 1, extra: null },
      { id: 2, extra: true },
    ]);
  });

  it("refuses the reserved row id column", async () => {
    await expect(adapter.write("app.reserved", [{ _puppi_row: 1 }])).rejects.toThrow("reserved");
  });

  it("does not put the password in a statement", async () => {
    await adapter.write("app.quiet", [{ id: 1 }]);

    const text = queries.map((query) => `${query.sql} ${JSON.stringify(query.params)}`).join("\n");

    expect(text).not.toContain(PASSWORD);
  });
});

function restartable(batches: Row[][]): AsyncIterable<Row[]> {
  return {
    [Symbol.asyncIterator](): AsyncGenerator<Row[]> {
      return (async function* () {
        for (const batch of batches) yield batch;
      })();
    },
  };
}

async function tableNames(schema: string): Promise<string[]> {
  const rows = await adapter.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = ? AND LEFT(table_name, CHAR_LENGTH(?)) = ?",
    [schema, "", ""],
  );

  return rows.map((row) => String(row["table_name"])).sort();
}
