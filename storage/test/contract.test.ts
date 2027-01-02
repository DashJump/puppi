import { describe, expect, it } from "vite-plus/test";

import { columnsOf, contentHash, deriveSchema, mergeColumns, withColumns } from "../src/index.js";

/**
 * The content digest backs "did this full_refresh source actually change?".
 * Two properties pull in opposite directions, so both are pinned here:
 * order must not matter, duplicates must. Postgres and the object stores
 * call this function; they do not keep a second copy of it.
 */
describe("contentHash", () => {
  it("ignores row order — a reordered result is not a change", () => {
    const a = contentHash([
      { id: "1", name: "ada" },
      { id: "2", name: "grace" },
    ]);
    const b = contentHash([
      { id: "2", name: "grace" },
      { id: "1", name: "ada" },
    ]);

    expect(a).toBe(b);
  });

  it("ignores key order within a row", () => {
    expect(contentHash([{ id: "1", name: "ada" }])).toBe(contentHash([{ name: "ada", id: "1" }]));
  });

  it("counts duplicates — two identical rows are not one", () => {
    // The trap: combining per-row hashes with XOR would make these equal,
    // because identical rows cancel out.
    expect(contentHash([{ id: "1" }])).not.toBe(contentHash([{ id: "1" }, { id: "1" }]));
  });

  it("changes when a value changes, or a column is added", () => {
    expect(contentHash([{ id: "1", plan: "pro" }])).not.toBe(
      contentHash([{ id: "1", plan: "free" }]),
    );
    expect(contentHash([{ id: "1" }])).not.toBe(contentHash([{ id: "1", plan: "pro" }]));
  });
});

describe("deriveSchema", () => {
  it("observes the one JS type a column's values share", () => {
    expect(deriveSchema([{ n: 1, f: 0.5, s: "x", b: true, j: { k: 1 } }])).toEqual([
      { name: "n", type: "integer" },
      { name: "f", type: "float" },
      { name: "s", type: "string" },
      { name: "b", type: "boolean" },
      { name: "j", type: "json" },
    ]);
  });

  it("widens integer and float to float, anything else to json, and marks missing values nullable", () => {
    expect(
      deriveSchema([
        { a: 1, b: 1, c: null },
        { a: 1.5, b: "x", d: 2 },
      ]),
    ).toEqual([
      { name: "a", type: "float" },
      { name: "b", type: "json" },
      { name: "c", type: "null" },
      { name: "d", type: "integer|null" },
    ]);
  });

  it("is empty for no rows and for rows with no columns", () => {
    expect(deriveSchema([])).toEqual([]);
    expect(deriveSchema([{}, {}])).toEqual([]);
  });
});

describe("declared column types", () => {
  const columns = [
    { name: "total", type: "decimal" },
    { name: "at", type: "timestamptz" },
  ];

  it("win over the guess, also for a column with no values", () => {
    expect(deriveSchema([{ id: 1, total: "1.10", at: null }], columns)).toEqual([
      { name: "id", type: "integer" },
      { name: "total", type: "decimal" },
      { name: "at", type: "timestamptz|null" },
    ]);
  });

  it("do not add a column the rows lack", () => {
    expect(deriveSchema([{ id: 1 }], columns)).toEqual([{ name: "id", type: "integer" }]);
    expect(deriveSchema([], columns)).toEqual([]);
  });

  it.each([
    ["decimal", ["0", "-1.50", "NaN", "-Infinity"], [1, "1e5", "", "+1"]],
    [
      "timestamptz",
      ["2026-01-02 03:04:05.123456+00", "0044-03-15 12:00:00+00 BC", "infinity"],
      ["2026-01-02 03:04:05+02", "2026-01-02T03:04:05Z", "2026-01-02 03:04:05.10+00", new Date(0)],
    ],
    [
      "timestamp",
      ["2026-01-02 23:59:59"],
      [
        "2026-01-02 03:04:05+00",
        "2026-01-02",
        "2026-01-02 24:00:00",
        "2026-01-02 12:60:00",
        "2026-01-02 12:00:60",
      ],
    ],
    ["date", ["2026-01-02", "12026-01-02"], ["2026-01-02 00:00:00", "02.01.2026"]],
    [
      "uuid",
      ["a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11"],
      ["A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11", "a0eebc999c0b4ef8bb6d6bb9bd380a11"],
    ],
    ["integer", [1, "9007199254740993"], [1.5, "x"]],
  ])("accept one form of %s and name the column for any other", (type, valid, invalid) => {
    const declared = [{ name: "c", type }];

    for (const value of valid) {
      expect(deriveSchema([{ c: value }], declared)).toEqual(declared);
    }

    for (const value of invalid) {
      expect(() => deriveSchema([{ c: value }], declared)).toThrow(`column c is ${type}, but`);
    }
  });

  it("refuse an unknown name and a second type for one column", () => {
    expect(() => mergeColumns([], [{ name: "c", type: "money" }])).toThrow(
      /^column c has unknown type money; the types are string, .*uuid$/,
    );
    expect(() => mergeColumns(columns, [{ name: "at", type: "date" }])).toThrow(
      "column at is timestamptz in one batch and date in another",
    );
    expect(mergeColumns(columns, [{ name: "at", type: "timestamptz|null" }])).toEqual(columns);
  });

  it("refuse a day the calendar lacks, without showing it", () => {
    const day = [{ name: "c", type: "date" }];

    for (const c of ["2024-02-29", "2000-02-29", "0001-02-29 BC"]) {
      expect(deriveSchema([{ c }], day)).toEqual(day);
    }

    for (const c of ["2026-02-29", "1900-02-29", "2026-13-01", "2026-00-10", "0000-01-01"]) {
      expect(() => deriveSchema([{ c }], day)).toThrow(/^column c is date, but(?!.*\d)/);
    }
  });

  it("hold a decimal to its size, by digits and not by length", () => {
    const price = [{ name: "c", type: "decimal", precision: 4, scale: 2 }];

    for (const value of ["99.99", "-99.9", "0.01", "007.5000", "NaN"]) {
      expect(deriveSchema([{ c: value }], price)).toEqual(price);
    }

    for (const value of ["100.00", "-100", "0.001"]) {
      expect(() => deriveSchema([{ c: value }], price)).toThrow(
        /^column c is decimal\(4,2\), but a row has a value that column cannot hold\./,
      );
    }

    expect(() => mergeColumns([], [{ ...price[0]!, scale: 5 }])).toThrow("column c has");
    expect(() => mergeColumns([], [{ ...price[0]!, precision: 0, scale: 0 }])).toThrow(
      "column c has",
    );
  });

  it("refuse a scale without a precision", () => {
    expect(() => mergeColumns([], [{ name: "c", type: "decimal", scale: 2 }])).toThrow(
      "column c has a scale and no precision",
    );
  });

  it("drop a size two batches disagree on", () => {
    const small = { name: "c", type: "decimal", precision: 4, scale: 2 };
    const bare = { name: "c", type: "decimal" };

    expect(mergeColumns([small], [small])).toEqual([small]);
    expect(mergeColumns([small], [{ ...small, precision: 9 }])).toEqual([bare]);
    expect(mergeColumns([small], [bare])).toEqual([bare]);
    expect(mergeColumns([bare], [small])).toEqual([bare]);
  });

  it("give a sized decimal one digest, with or without its trailing zeros", () => {
    const price = [{ name: "c", type: "decimal", precision: 9, scale: 2 }];
    const hash = (c: string) => contentHash([{ c }], price);

    expect(hash("10.5")).toBe(hash("10.50"));
    expect(hash("-0")).toBe(hash("0.00"));
    expect(hash("-000.0100")).toBe(hash("-0.01"));
    expect(hash("-0.01")).not.toBe(hash("0.01"));
    expect(hash("10.5")).not.toBe(hash("10.05"));
    expect(contentHash([{ c: "10.5" }])).not.toBe(contentHash([{ c: "10.50" }]));
  });

  it("ride on a result without showing up in it", () => {
    const rows = withColumns([{ total: "1" }], [...columns, { name: "n", type: "integer" }]);

    expect(columnsOf(rows)).toEqual(columns);
    expect(Object.keys(rows)).toEqual(["0"]);
    expect(columnsOf(rows.map((row) => row))).toBeUndefined();
  });

  it("are not read from an array that lists its header names", () => {
    expect(columnsOf(Object.assign([{ a: "1" }], { columns: ["a"] }))).toBeUndefined();
  });
});
