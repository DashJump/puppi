import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client as Filesystem } from "@puppi/adapter-filesystem";
import { Client as Postgres } from "@puppi/adapter-postgres";
import { deriveSchema } from "@puppi/adapter-storage";
import type { Column, Row, Rows } from "@puppi/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { execute } from "../src/execute.js";
import type { ExecutorEvent, ExecutorInput, ResultEvent } from "../src/protocol.js";
import { bundleCarryingStorage } from "./support/storage-adapters.js";

/**
 * A Postgres column keeps its type from `select *` to the destination table,
 * through each path rows can take in the executor. Integration test against
 * the local postgres. The worker's zone is not UTC, because a `Date` shifts
 * a `date` only there.
 */
const config = {
  host: process.env["PGHOST"] ?? "127.0.0.1",
  port: Number(process.env["PGPORT"] ?? 5432),
  database: process.env["PGDATABASE"] ?? "postgres",
  user: process.env["PGUSER"] ?? "postgres",
};
const secrets = { password: process.env["PGPASSWORD"] ?? "postgres" };

const SCHEMA = "types_test";
const root = mkdtempSync(join(tmpdir(), "puppi-types-"));
const zone = process.env["TZ"];
const db = new Postgres(config, secrets);
const lake = new Filesystem({ root });

const ORDERS: Row[] = [
  {
    id: 1,
    total: "12345678901234567890.1234567890",
    placed_at: "2026-12-31 23:59:59.123456+00",
    local_at: "2026-03-29 02:30:00.000001",
    day: "2026-12-01",
    ref: "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
    shipped_at: null,
  },
  {
    id: 2,
    total: "10.50",
    placed_at: "2026-06-01 09:00:00+00",
    local_at: null,
    day: null,
    ref: null,
    shipped_at: null,
  },
];
const TYPES = [
  { name: "id", type: "integer" },
  { name: "total", type: "decimal" },
  { name: "placed_at", type: "timestamptz" },
  { name: "local_at", type: "timestamp|null" },
  { name: "day", type: "date|null" },
  { name: "ref", type: "uuid|null" },
  { name: "shipped_at", type: "timestamptz|null" },
];
const DDL = [
  "id bigint",
  "total numeric",
  "placed_at timestamp with time zone",
  "local_at timestamp without time zone",
  "day date",
  "ref uuid",
  "shipped_at timestamp with time zone",
];

/** `bson` is the filesystem returning a stored `Date` as a `Date`, which MongoDB does. */
type Storage = "postgres" | "filesystem" | "bson";

const BSON = `
  const { filesystem } = storageAdapters;
  const iso = /^\\d{4}-\\d{2}-\\d{2}T.*Z$/;
  storageAdapters.filesystem = { ...filesystem, Client: class extends filesystem.Client {
    async read(ref) {
      const rows = await super.read(ref);
      for (const row of rows) {
        for (const [name, value] of Object.entries(row)) if (iso.test(value)) row[name] = new Date(value);
      }
      return rows;
    }
  } };
`;

beforeAll(async () => {
  process.env["TZ"] = "Asia/Jerusalem";
  await db.query(`drop schema if exists ${SCHEMA} cascade`);
  await db.query(`create schema ${SCHEMA}`);
  await db.query(
    `create table ${SCHEMA}.orders (id int4, total numeric, placed_at timestamptz,
       local_at timestamp, day date, ref uuid, shipped_at timestamptz)`,
  );

  for (const row of ORDERS) {
    await db.query(
      `insert into ${SCHEMA}.orders values ($1, $2, $3, $4, $5, $6, $7)`,
      Object.values(row),
    );
  }
});

afterAll(async () => {
  if (zone === undefined) delete process.env["TZ"];
  else process.env["TZ"] = zone;

  await db.query(`drop schema if exists ${SCHEMA} cascade`);
  await db.close();
  rmSync(root, { recursive: true, force: true });
});

describe.each<Storage>(["postgres", "filesystem", "bson"])("types stored in %s", (storage) => {
  it("reach the source output and the destination copy", async () => {
    const source = `${SCHEMA}.source_${storage}`;
    const copy = `${SCHEMA}.copy_${storage}`;
    const first = await run(storage, source, `await ctx.emit(await shop("select * from orders"));`);
    const second = await run(storage, copy, null, { inputs: source });

    for (const [ref, result] of [
      [source, first],
      [copy, second],
    ] as const) {
      expect(result.observed_schema).toEqual(TYPES);
      expect(await stored(storage, ref)).toEqual(ORDERS);
      if (storage === "postgres") expect(await ddl(ref)).toEqual(DDL);
    }
  });

  it("survive the disk spool", async () => {
    const ref = `${SCHEMA}.spooled_${storage}`;
    const many = `select o.* from orders o, generate_series(1, 5001) order by o.id`;
    const result = await run(storage, ref, `await ctx.emit(await shop("${many}"));`);
    const rows = await stored(storage, ref);

    expect(result.stats.row_count).toBe(10_002);
    expect(result.observed_schema).toEqual(TYPES);
    expect(rows.filter((row) => row["total"] === ORDERS[0]!["total"])).toHaveLength(5001);
    if (storage === "postgres") expect(await ddl(ref)).toEqual(DDL);
  });

  it("survive a retry whose first page was stored by an earlier attempt", async () => {
    const ref = `${SCHEMA}.resumed_${storage}`;
    const walk = `
      if (!ctx.checkpointState) {
        ctx.checkpoint({ id: 1, page: "p2" });
        await ctx.emit(await shop("select * from orders where id = 1"));
        throw new Error("lost connection");
      }
      ctx.checkpoint({ id: 2, page: null });
      await ctx.emit([{ id: 2, total: "10.50" }]);`;
    const failed = await attempt(storage, ref, walk, { append: true });
    const result = await run(storage, ref, walk, { append: true, checkpoint: failed.checkpoint });

    expect(failed.error?.message).toBe("lost connection");
    expect(result.observed_schema).toContainEqual({ name: "total", type: "decimal" });
    expect(result.observed_schema).toContainEqual({ name: "placed_at", type: "timestamptz|null" });
    expect((await stored(storage, ref))[0]).toEqual(ORDERS[0]);
  });

  it("join a page stored while dates were still Date, without a second copy", async () => {
    const ref = `${SCHEMA}.upgraded_${storage}`;
    const before = `
      const [row] = await shop("select * from orders where id = 1");
      const date = (text) => new Date(text.slice(0, 23).replace(" ", "T") + "Z");
      ctx.checkpoint({ id: 1, page: "p2" });
      await ctx.emit([{
        ...row,
        placed_at: date(row.placed_at),
        local_at: new Date(2026, 2, 29, 2, 30),
        day: new Date(2026, 11, 1),
      }]);
      throw new Error("lost connection");`;
    const after = `
      if (ctx.checkpointState.page) {
        throw Object.assign(new Error("gone"), { [Symbol.for("puppi.expired_page_token")]: true });
      }
      ctx.checkpoint({ id: 2, page: null });
      await ctx.emit(await shop("select * from orders order by id"));`;
    const { checkpoint } = await attempt(storage, ref, before, { append: true });
    const result = await run(storage, ref, after, { append: true, checkpoint });

    expect(result.observed_schema).toEqual(TYPES);
    expect(await stored(storage, ref)).toEqual([
      // The old page had already lost the microseconds.
      { ...ORDERS[0], placed_at: "2026-12-31 23:59:59.123+00", local_at: "2026-03-29 02:30:00" },
      ORDERS[1],
    ]);
  });

  it("fall back to the values when the rows carry none", async () => {
    const ref = `${SCHEMA}.untyped_${storage}`;
    const result = await run(
      storage,
      ref,
      `await ctx.emit((await shop("select * from orders order by id")).map((row) => ({ ...row })));`,
    );

    expect(result.observed_schema).toEqual(deriveSchema(ORDERS));
  });
});

describe("rows that change their types", () => {
  it("keep them when emit is given the columns", async () => {
    const ref = `${SCHEMA}.mapped`;

    await run(
      "postgres",
      ref,
      `const rows = await shop("select * from orders order by id");
       await ctx.emit(rows.map((row) => ({ ...row, id: row.id + 1 })), { columns: rows.columns });`,
    );

    expect(await ddl(ref)).toEqual(DDL);
  });

  it("fail the attempt, naming the column and not the value", async () => {
    const conflict = await attempt(
      "postgres",
      `${SCHEMA}.conflict`,
      `await ctx.emit(await shop("select total from orders"));
       await ctx.emit(await shop("select placed_at as total from orders"));`,
    );
    const changed = await attempt(
      "postgres",
      `${SCHEMA}.changed`,
      `const rows = await shop("select total from orders");
       for (const row of rows) row.total = Number(row.total);
       await ctx.emit(rows);`,
    );

    expect(conflict.error?.message).toBe(
      "column total is decimal in one batch and timestamptz in another",
    );
    expect(changed.error?.message).toMatch(/^column total is decimal, but a row has a number/);
    expect(changed.error?.message).not.toContain("10.5");
  });
});

describe("a declared schema", () => {
  const price = { name: "total", type: "decimal", precision: 12, scale: 2 };

  it("sets the type of the columns it names, over the source's, and no others", async () => {
    const ref = `${SCHEMA}.declared`;
    const result = await run(
      "postgres",
      ref,
      `await ctx.emit(await shop("select id, 10.5::numeric as total, total as raw, day::text as day, 1::numeric(6,3) as own from orders where id = 1"));`,
      {
        schema: [
          price,
          { name: "day", type: "Date | null" },
          { name: "own", type: "decimal" },
          { name: "id", type: "string" },
        ],
      },
    );

    expect(await ddl(ref)).toEqual([
      "id bigint",
      "total numeric(12,2)",
      "raw numeric",
      "day date",
      "own numeric(6,3)",
    ]);
    expect((await db.read(ref))[0]).toMatchObject({ total: "10.50", day: "2026-12-01" });
    // The engine refuses a column with any other field.
    expect(result.observed_schema[1]).toEqual({ name: "total", type: "decimal" });
  });

  it("fails on a value that does not fit or has no exact text, naming only the column", async () => {
    const options = { schema: [price] };
    const ref = `${SCHEMA}.misfit`;
    const long = await attempt("postgres", ref, `await ctx.emit([{ total: "10.505" }]);`, options);
    const number = await attempt("postgres", ref, `await ctx.emit([{ total: 77.25 }]);`, options);

    expect(long.error?.message).toMatch(
      /^column total is decimal\(12,2\), but a row has a value that column cannot hold(?!.*505)/,
    );
    expect(number.error?.message).toMatch(
      /^column total is decimal, but a row has a number(?!.*77)/,
    );
  });

  it("does not add a second copy of a stored row whose decimal gained a zero", async () => {
    const ref = `${SCHEMA}.declared_resume`;
    const options = { append: true, schema: [price] };
    const before = `
      ctx.checkpoint({ id: 1, page: "p2" });
      await ctx.emit([{ id: 1, total: "10.5" }]);
      throw new Error("lost connection");`;
    const after = `
      if (ctx.checkpointState.page) {
        throw Object.assign(new Error("gone"), { [Symbol.for("puppi.expired_page_token")]: true });
      }
      ctx.checkpoint({ id: 2, page: null });
      await ctx.emit([{ id: 1, total: "10.5" }, { id: 2, total: "3" }]);`;
    const { checkpoint } = await attempt("postgres", ref, before, options);

    await run("postgres", ref, after, { ...options, checkpoint });

    expect(await stored("postgres", ref)).toEqual([
      { id: 1, total: "10.50" },
      { id: 2, total: "3.00" },
    ]);
  });
});

interface Options {
  append?: boolean;
  /** `schema.columns` of the asset. */
  schema?: Column[];
  checkpoint?: Record<string, unknown> | null;
  /** The upstream ref, for a destination. */
  inputs?: string;
}

async function run(
  storage: Storage,
  ref: string,
  body: string | null,
  options: Options = {},
): Promise<ResultEvent> {
  const { result, error } = await attempt(storage, ref, body, options);

  if (!result) throw error;

  return result;
}

async function attempt(
  storage: Storage,
  ref: string,
  body: string | null,
  options: Options = {},
): Promise<{
  result?: ResultEvent;
  error?: Error;
  checkpoint: Record<string, unknown> | null;
}> {
  const shop = { type: "postgres", config, secrets, mode: "live" as const };
  const input: ExecutorInput = {
    bundle_ref: bundle(ref, body, options.append === true, storage, options.schema),
    sdk_version: "0.2.0",
    asset_key: "shop/orders",
    partition: "",
    inputs: options.inputs
      ? { "shop/source": { storage_ref: options.inputs, materialization_id: "m1" } }
      : {},
    checkpoint: options.checkpoint ?? null,
    cursor_from: null,
    bindings: {
      shop,
      lake:
        storage === "postgres"
          ? shop
          : { type: "filesystem", config: { root }, secrets: {}, mode: "live" },
    },
    storage_connection: "lake",
    output_storage_ref: ref,
    connections: { shop: "read_write" },
  };
  let checkpoint: Record<string, unknown> | null = null;
  const emit = (event: ExecutorEvent): void => {
    if (event.event === "checkpoint") checkpoint = event.state;
  };

  try {
    return { result: await execute(input, emit), checkpoint };
  } catch (error) {
    return { error: error as Error, checkpoint };
  }
}

/** A null `body` is a destination that copies `shop/source`. */
function bundle(
  ref: string,
  body: string | null,
  append: boolean,
  storage: Storage,
  schema?: Column[],
): string {
  const path = join(root, `${ref}-${Math.random()}.mjs`);
  const producer =
    body === null
      ? `role: "destination", config: { from: "shop/source" },`
      : `role: "source", config: ${append ? `{ mode: "append", cursor: "id" }` : "{}"},
         run: async (ctx) => {
           const shop = (sql) => ctx.connection("shop").query(
             sql.replaceAll(" orders", " ${SCHEMA}.orders"));
           ${body}
         },`;

  writeFileSync(
    path,
    bundleCarryingStorage(`${storage === "bson" ? BSON : ""}export default {
      adapters: {},
      assets: { "shop/orders": {
        key: "shop/orders", group: "default", visibility: "project", producer: "ts",
        deps: [], connections: [], partitioning: {}, checks: {},
        ${schema ? `schema: ${JSON.stringify({ columns: schema })},` : ""} ${producer}
      } },
    };`),
  );

  return path;
}

async function stored(storage: Storage, ref: string): Promise<Rows> {
  const rows = await (storage === "postgres" ? db : lake).read(ref);

  return rows.sort((left, right) => Number(left["id"]) - Number(right["id"]));
}

async function ddl(ref: string): Promise<string[]> {
  const rows = await db.query(
    `select attname || ' ' || format_type(atttypid, atttypmod) as line
     from pg_attribute where attrelid = $1::regclass and attnum > 0 order by attnum`,
    [ref],
  );

  return rows.map((row) => String(row["line"]));
}
