import { describe, expect, it, vi } from "vite-plus/test";

import { Client } from "../src/index.js";
import { pools, reset } from "./driver.js";

vi.mock("mysql2/promise", async () => {
  const driver = await import("./driver.js");

  return { createPool: driver.createPool };
});

function cast(): (field: CastField, next: () => unknown) => unknown {
  reset();

  const opened = new Client({}, {});

  expect(opened).toBeInstanceOf(Client);

  const typeCast = pools.at(-1)?.typeCast;

  if (typeof typeCast !== "function") throw new Error("typeCast missing");

  return typeCast;
}

interface CastField {
  type: string;
  length: number;
  extendedFormat?: string;
  string: () => string | null;
}

describe("column values", () => {
  it("keeps an unsafe bigint as a string and a safe one as a number", () => {
    const typeCast = cast();
    const unsafe = "9007199254740993";

    expect(
      typeCast(
        field("LONGLONG", () => "9007199254740991"),
        () => {
          throw new Error("next");
        },
      ),
    ).toBe(9_007_199_254_740_991);
    expect(
      typeCast(
        field("LONGLONG", () => unsafe),
        () => {
          throw new Error("next");
        },
      ),
    ).toBe(unsafe);
    expect(
      typeCast(
        field("LONGLONG", () => null),
        () => {
          throw new Error("next");
        },
      ),
    ).toBeNull();
  });

  it("reads TINYINT(1) as a boolean", () => {
    const typeCast = cast();

    expect(
      typeCast(
        field("TINY", () => "1", 1),
        () => 1,
      ),
    ).toBe(true);
    expect(
      typeCast(
        field("TINY", () => "0", 1),
        () => 0,
      ),
    ).toBe(false);
    expect(
      typeCast(
        field("TINY", () => null, 1),
        () => null,
      ),
    ).toBeNull();
  });

  it("keeps a date as text, and reads a zero date as null", () => {
    const typeCast = cast();
    const at = "2026-12-31 23:59:59.123456";

    expect(
      typeCast(
        field("DATETIME", () => at),
        unreached,
      ),
    ).toBe(at);
    expect(
      typeCast(
        field("DATE", () => "2026-12-31"),
        unreached,
      ),
    ).toBe("2026-12-31");
    expect(
      typeCast(
        field("DATETIME", () => "0000-00-00 00:00:00"),
        unreached,
      ),
    ).toBeNull();
    expect(
      typeCast(
        field("DATE", () => "2026-00-10"),
        unreached,
      ),
    ).toBeNull();
    expect(
      typeCast(
        field("DATE", () => null),
        unreached,
      ),
    ).toBeNull();
  });

  it("leaves JSON to the driver, including MariaDB's LONG_BLOB form", () => {
    const typeCast = cast();
    const parsed = { a: true };

    expect(
      typeCast(
        field("JSON", () => {
          throw new Error("string");
        }),
        () => parsed,
      ),
    ).toEqual(parsed);
    expect(
      typeCast(
        field(
          "LONG_BLOB",
          () => {
            throw new Error("string");
          },
          10,
          "json",
        ),
        () => parsed,
      ),
    ).toEqual(parsed);
  });
});

function unreached(): never {
  throw new Error("next");
}

function field(
  type: string,
  string: () => string | null,
  length = 20,
  extendedFormat?: string,
): CastField {
  return {
    type,
    length,
    ...(extendedFormat === undefined ? {} : { extendedFormat }),
    string,
  };
}
