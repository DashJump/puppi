import { readFileSync } from "node:fs";

import {
  commitStorageRef,
  contentHash,
  deriveSchema,
  pageIndexRef,
  pageKeyFor,
  pageStorageRef,
} from "@puppi/adapter-storage";
import type { Row } from "@puppi/sdk";
import { describe, expect, it } from "vite-plus/test";

import { Client, type SnowflakeSession } from "../src/index.js";
import { MemorySnowflake } from "./memory.js";

const rows = JSON.parse(
  readFileSync(new URL("fixtures/rows.json", import.meta.url), "utf8"),
) as Row[];

const config = {
  account: "xy12345.us-east-1",
  user: "loader",
  warehouse: "etl",
  database: "analytics",
  schema: "public",
  role: "transformer",
};
const secrets = { password: "s3cret" };
const pem = "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n";

function open(session: SnowflakeSession = new MemorySnowflake()): Client {
  return new Client(config, secrets, { connect: async () => session });
}

describe("reading a materialization back", () => {
  it("returns every column with the type it was written as", async () => {
    const memory = new MemorySnowflake();
    const client = open(memory);
    const ref = "lake.roundtrip";
    const written = await client.write(ref, rows);

    expect(written.storage_ref).toBe(ref);
    expect(written.observed_schema).toEqual(deriveSchema(rows));
    expect(written.stats).toMatchObject({
      row_count: rows.length,
      content_hash: contentHash(rows),
    });
    expect(written.stats.bytes).toEqual(expect.any(Number));
    expect(stable(await client.read(ref))).toEqual(stable(rows));

    const created = memory.statements.find((statement) =>
      statement.sql.startsWith("create or replace table"),
    );

    expect(created?.sql).toContain('"id" VARCHAR');
    expect(created?.sql).toContain('"n" NUMBER(38,0)');
    expect(created?.sql).toContain('"big" NUMBER(38,0)');
    expect(created?.sql).toContain('"f" FLOAT');
    expect(created?.sql).toContain('"ok" BOOLEAN');
    expect(created?.sql).toContain('"tags" VARIANT');
    expect(memory.statements.some((statement) => statement.sql.includes("PARSE_JSON(COLUMN"))).toBe(
      true,
    );
    expect(
      memory.statements.some((statement) => statement.binds.includes(JSON.stringify(["x"]))),
    ).toBe(true);
    expect(JSON.stringify(memory.statements)).not.toContain(secrets.password);
    expect(JSON.stringify(memory.statements)).not.toContain(config.account);
    await client.close();
  });

  it("stores dates and sized decimals in native columns, whatever the session's formats", async () => {
    const memory = new MemorySnowflake();
    const client = open(memory);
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

    await client.write("types.native", [row], { columns });

    const sql = memory.statements.map((statement) => statement.sql);
    const insert = memory.statements.find((statement) => statement.sql.startsWith("insert"));

    expect(sql.find((text) => text.startsWith("create or replace table"))).toContain(
      `"price" NUMBER(12,2) COMMENT 'decimal(12,2)', "total" VARCHAR COMMENT 'decimal', ` +
        `"at" TIMESTAMP_TZ(9) COMMENT 'timestamptz', "local" TIMESTAMP_NTZ(9) COMMENT 'timestamp', ` +
        `"day" DATE COMMENT 'date'`,
    );
    expect(insert?.sql).toContain(
      "select TO_NUMBER(COLUMN1, 12, 2), COLUMN2, TO_TIMESTAMP_TZ(COLUMN3, 'AUTO'), " +
        "TO_TIMESTAMP_NTZ(COLUMN4, 'AUTO'), TO_DATE(COLUMN5, 'AUTO') from values",
    );
    expect(insert?.binds).toEqual([
      "10.50",
      "1.230",
      "2026-06-01T09:00:00.5+00:00",
      "2026-06-01T09:00:00",
      "2026-06-01",
    ]);

    const read = await client.read("types.native");

    expect(read).toEqual([row]);
    expect(read.columns).toEqual(columns);
    await client.close();
  });

  it("stores a json string without added quotes", async () => {
    const client = open();
    const when = new Date("2020-01-01T00:00:00.000Z");

    await client.write("lake.notes", [{ note: when }]);

    expect(await client.read("lake.notes")).toEqual([{ note: when.toISOString() }]);
    await client.close();
  });

  it("stores a null column as varchar and reads null", async () => {
    const memory = new MemorySnowflake();
    const client = open(memory);

    const written = await client.write("lake.nulls", [{ n: null }]);

    expect(written.observed_schema).toEqual([{ name: "n", type: "null" }]);
    expect(memory.statements.some((statement) => statement.sql.includes('"n" VARCHAR'))).toBe(true);
    expect(await client.read("lake.nulls")).toEqual([{ n: null }]);
    await client.close();
  });

  it("replaces the table, and a second write of the same rows does not duplicate them", async () => {
    const memory = new MemorySnowflake();
    const client = open(memory);
    const ref = "lake.orders";

    await client.write(ref, [{ id: 1 }]);
    await client.write(ref, rows);
    await client.write(ref, rows);

    expect(stable(await client.read(ref))).toEqual(stable(rows));
    expect(
      memory.statements.filter((statement) => statement.sql.includes(" swap with ")),
    ).toHaveLength(2);
    expect(
      memory.statements.some(
        (statement) => statement.sql === 'drop table if exists "analytics"."lake"."orders"',
      ),
    ).toBe(false);
    await client.close();
  });

  it("keeps the previous table when the load fails", async () => {
    const memory = new MemorySnowflake();
    const client = open(failInserts(memory, 1));
    const ref = "lake.orders";

    await client.write(ref, [{ id: 1, note: "kept" }]);
    await expect(client.write(ref, [{ id: 2, note: "lost" }])).rejects.toThrow("insert rejected");

    expect(await client.read(ref)).toEqual([{ id: 1, note: "kept" }]);
    await expect(client.read("lake.orders__staging")).rejects.toThrow(/does not exist/);
    await client.close();
  });

  it("reads an async iterable twice and keeps every batch", async () => {
    const client = open();
    const ref = "lake.batches";
    const written = await client.write(ref, restartable([[{ id: 1 }], [], [{ id: 2 }]]));

    expect(written.stats.row_count).toBe(2);
    expect(stable(await client.read(ref))).toEqual(stable([{ id: 1 }, { id: 2 }]));
    await client.close();
  });

  it("splits an insert at 16384 expressions", async () => {
    const memory = new MemorySnowflake();
    const client = open(memory);
    const count = 16_385;
    const batch = Array.from({ length: count }, (_, index) => ({ id: index }));

    await client.write("lake.wide", batch);

    const inserts = memory.statements.filter((statement) =>
      statement.sql.startsWith("insert into"),
    );

    expect(inserts).toHaveLength(2);
    expect(inserts[0]?.binds).toHaveLength(16_384);
    expect(inserts[1]?.binds).toHaveLength(1);

    const read = await client.read("lake.wide");

    expect(read).toHaveLength(count);
    expect(read.some((row) => row["id"] === 0)).toBe(true);
    expect(read.some((row) => row["id"] === count - 1)).toBe(true);
    await client.close();
  });

  it("runs query against the table it wrote", async () => {
    const memory = new MemorySnowflake();
    const client = open(memory);
    const sql = 'select * from "analytics"."lake"."orders" where id = ?';

    await client.write("lake.orders", [{ id: 1, note: "a" }]);

    expect(await client.query(sql, [1])).toEqual([{ id: 1, note: "a" }]);
    expect(memory.statements.at(-1)).toEqual({ sql, binds: [1] });
    await client.close();
  });

  it("reports null when Snowflake has no byte count", async () => {
    const client = new Client(config, secrets, {
      connect: async () => ({
        async execute(sql: string) {
          if (sql.includes('bytes as "bytes"')) return [{ bytes: null }];

          return [];
        },
        async close() {
          return undefined;
        },
      }),
    });
    const written = await client.write("lake.orders", [{ id: 1 }]);

    expect(written.stats.bytes).toBeNull();
    expect(written.stats.row_count).toBe(1);
    await client.close();
  });

  it("turns a driver bigint into a number, or a decimal string past the safe range", async () => {
    const client = new Client(config, secrets, {
      connect: async () => ({
        async execute() {
          return [{ n: 9_007_199_254_740_991n, big: 9_007_199_254_740_993n }];
        },
        async close() {
          return undefined;
        },
      }),
    });

    expect(await client.query("select n, big")).toEqual([
      { n: 9_007_199_254_740_991, big: "9007199254740993" },
    ]);
    await client.close();
  });

  it("drops the table, its pages, and a commit marker, and a second drop does nothing", async () => {
    const client = open();
    const ref = "lake.orders";
    const key = pageKeyFor([], { page: 1 });
    const page = pageStorageRef(ref, key);

    await client.write(ref, [{ id: 1 }]);
    await client.write(page, [{ id: 2 }]);
    await client.write(pageIndexRef(ref), [{ keys: key }]);
    await client.write(commitStorageRef(ref), [{ ok: true }]);
    await client.drop(ref);
    await client.drop(ref);

    await expect(client.read(ref)).rejects.toThrow(/does not exist/);
    await expect(client.read(page)).rejects.toThrow(/does not exist/);
    await expect(client.read(pageIndexRef(ref))).rejects.toThrow(/does not exist/);
    await expect(client.read(commitStorageRef(ref))).rejects.toThrow(/does not exist/);
    await client.close();
  });

  it("leaves append pages in place when pages is false", async () => {
    const client = open();
    const ref = "lake.orders";
    const page = pageStorageRef(ref, pageKeyFor([], { page: 1 }));

    await client.write(ref, [{ id: 1 }]);
    await client.write(page, [{ id: 2 }]);
    await client.write(commitStorageRef(ref), [{ ok: true }]);
    await client.drop(ref, { pages: false });

    expect(await client.read(page)).toEqual([{ id: 2 }]);
    await expect(client.read(ref)).rejects.toThrow(/does not exist/);
    await expect(client.read(commitStorageRef(ref))).rejects.toThrow(/does not exist/);
    await client.close();
  });

  it("rejects a storage ref that is not schema.table", async () => {
    const client = open();

    await expect(client.write("orders", [])).rejects.toThrow(
      'malformed snowflake storage_ref: orders (want "<schema>.<table>")',
    );
    await expect(client.read("a.b.c")).rejects.toThrow("malformed snowflake storage_ref");
    await client.close();
  });

  it("does not connect until a statement runs, and close closes the session", async () => {
    const client = new Client(config, secrets, {
      connect: () => Promise.reject(new Error("connected")),
    });

    await client.close();

    let closed = false;
    const used = new Client(config, secrets, {
      connect: async () => ({
        async execute() {
          return [];
        },
        async close() {
          closed = true;
        },
      }),
    });

    await used.query("select 1");
    await used.close();
    expect(closed).toBe(true);
  });

  it("sends the private key only to the driver", async () => {
    const memory = new MemorySnowflake();
    let seen: string | undefined;
    const client = new Client(
      config,
      { private_key: pem, password: "s3cret" },
      {
        connect: async (options) => {
          seen = options.privateKey;
          expect(options.password).toBeUndefined();
          expect(options.authenticator).toBe("SNOWFLAKE_JWT");

          return memory;
        },
      },
    );

    await client.write("lake.orders", [{ id: 1 }]);

    const blob = JSON.stringify(memory.statements);

    expect(seen).toBe(pem);
    expect(blob).not.toContain(pem);
    expect(blob).not.toContain("s3cret");
    await client.close();
  });
});

/** `write` walks the iterable twice, so each pass starts again. */
function restartable(pages: readonly Row[][]): AsyncIterable<Row[]> {
  return {
    [Symbol.asyncIterator](): AsyncGenerator<Row[]> {
      return (async function* () {
        for (const page of pages) yield page;
      })();
    },
  };
}

function failInserts(memory: MemorySnowflake, after: number): SnowflakeSession {
  let inserts = 0;

  return {
    execute(sql, binds) {
      if (sql.startsWith("insert into")) {
        inserts += 1;

        if (inserts > after) return Promise.reject(new Error("insert rejected"));
      }

      return memory.execute(sql, binds);
    },
    close: () => memory.close(),
  };
}

function stable(rowsToSort: readonly Row[]): string[] {
  return rowsToSort
    .map((row) =>
      JSON.stringify(
        Object.fromEntries(Object.entries(row).sort(([left], [right]) => (left < right ? -1 : 1))),
      ),
    )
    .sort();
}
