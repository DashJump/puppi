import type { Row } from "@puppi/sdk";
import { describe, expect, it } from "vite-plus/test";

import { type ResultColumn, typedRows } from "../src/rows.js";

function column(name: string, type: string, precision = 0, scale = 0): ResultColumn {
  return {
    getName: () => name,
    getType: () => type,
    getPrecision: () => precision,
    getScale: () => scale,
  };
}

/** A driver `Date`: milliseconds in the value, the rest in `getNanoSeconds`. */
function driverDate(text: string, nanos = 0): Date {
  const date = new Date(text);

  return Object.assign(date, {
    getEpochSeconds: () => Math.floor(date.getTime() / 1000),
    getNanoSeconds: () => nanos,
  });
}

describe("a result", () => {
  it("has decimals and dates as exact text, and other numbers as numbers", () => {
    const row: Row = {
      price: "9999999999.90",
      n: "7",
      big: "9007199254740993",
      f: "1.5",
      none: "NULL",
      word: "NULL",
      day: driverDate("2026-12-01T00:00:00Z"),
      local: driverDate("2026-06-01T09:00:00Z"),
      at: driverDate("1969-12-31T23:59:59Z", 1_000),
    };
    const rows = typedRows(
      [row],
      [
        column("price", "fixed", 12, 2),
        column("n", "fixed", 38),
        column("big", "fixed", 38),
        column("f", "real"),
        column("none", "fixed", 38),
        column("word", "text"),
        column("day", "date"),
        column("local", "timestamp_ntz"),
        column("at", "timestamp_tz"),
      ],
    );

    expect(rows).toEqual([
      {
        price: "9999999999.90",
        n: 7,
        big: "9007199254740993",
        f: 1.5,
        none: null,
        word: "NULL",
        day: "2026-12-01",
        local: "2026-06-01 09:00:00",
        at: "1969-12-31 23:59:59.000001+00",
      },
    ]);
    expect(rows.columns).toEqual([
      { name: "price", type: "decimal", precision: 12, scale: 2 },
      { name: "day", type: "date" },
      { name: "local", type: "timestamp" },
      { name: "at", type: "timestamptz" },
    ]);
  });
});
