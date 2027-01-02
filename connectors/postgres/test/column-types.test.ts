import { afterAll, afterEach, describe, expect, it } from "vite-plus/test";

import { PostgresAdapter } from "../src/index.js";

/**
 * Dates and numerics as text. Integration test against the local postgres.
 * `PGOPTIONS` sets the session's zone, which decides how postgres prints a
 * `timestamptz`.
 */
const config = {
  host: process.env["PGHOST"] ?? "127.0.0.1",
  port: Number(process.env["PGPORT"] ?? 5432),
  database: process.env["PGDATABASE"] ?? "postgres",
  user: process.env["PGUSER"] ?? "postgres",
};
const secrets = { password: process.env["PGPASSWORD"] ?? "postgres" };
const options = process.env["PGOPTIONS"];
const opened: PostgresAdapter[] = [];

function open(zone: string): PostgresAdapter {
  process.env["PGOPTIONS"] = `-c timezone=${zone}`;
  const adapter = new PostgresAdapter(config, secrets);
  opened.push(adapter);

  return adapter;
}

afterEach(() => {
  if (options === undefined) delete process.env["PGOPTIONS"];
  else process.env["PGOPTIONS"] = options;
});

afterAll(async () => {
  await Promise.all(opened.map((adapter) => adapter.close()));
});

describe("a timestamptz", () => {
  it.each(["UTC", "Asia/Kathmandu", "America/St_Johns", "Africa/Monrovia"])(
    "is the same UTC text in a %s session",
    async (zone) => {
      const instants = [
        "2026-03-29 02:30:00.123456+00",
        "2026-01-01 00:00:00+00",
        "1900-01-01 00:10:00.5+00",
        "0001-01-01 00:00:00+00",
        "0044-03-15 12:00:00+00 BC",
        "12026-12-31 23:59:59+00",
        "infinity",
        "-infinity",
      ];
      const rows = await open(zone).query(
        "select at from unnest($1::timestamptz[]) with ordinality as t(at, n) order by n",
        [instants],
      );

      expect(rows.map((row) => row["at"])).toEqual(instants);
    },
  );
});

describe("the columns of a result", () => {
  it("name the types text values lose, and leave the rest to the values", async () => {
    const rows = await open("UTC").query(
      `select 1::int4 as n, 1.10::numeric as total, date '2026-01-02' as day,
              timestamp '2026-01-02 03:04:05' as at, now() as zoned,
              'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid as ref, 'x' as name`,
    );

    expect(rows.columns).toEqual([
      { name: "total", type: "decimal" },
      { name: "day", type: "date" },
      { name: "at", type: "timestamp" },
      { name: "zoned", type: "timestamptz" },
      { name: "ref", type: "uuid" },
    ]);
  });

  it("carry the size a numeric column declares, and none for the rest", async () => {
    const rows = await open("UTC").query(
      `select a, b, a * 2 as doubled, a::numeric(12,4) as cast_to, whole, rounded, tiny
       from (select 1::numeric(10,2) a, 1::numeric b, 1::numeric(5) whole,
                    12345::numeric(5,-2) rounded, 0.001::numeric(3,5) tiny) t`,
    );

    expect(rows.columns).toEqual([
      { name: "a", type: "decimal", precision: 10, scale: 2 },
      { name: "b", type: "decimal" },
      { name: "doubled", type: "decimal" },
      { name: "cast_to", type: "decimal", precision: 12, scale: 4 },
      { name: "whole", type: "decimal", precision: 5, scale: 0 },
      { name: "rounded", type: "decimal" },
      { name: "tiny", type: "decimal" },
    ]);
  });

  it("follow the last of two columns that share a name, as the rows do", async () => {
    const rows = await open("UTC").query("select 1.5::numeric as x, 2::int4 as x");

    expect(rows).toEqual([{ x: 2 }]);
    expect(rows.columns).toBeUndefined();
  });

  it("do not break a list of statements", async () => {
    await expect(open("UTC").query("select 1; select 2")).resolves.toBeUndefined();
  });
});
