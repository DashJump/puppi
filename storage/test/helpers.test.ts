import { describe, expect, it } from "vite-plus/test";

import {
  commitStorageRef,
  dropTables,
  indexedPageKeys,
  pageIndexRef,
  pageStorageRef,
  safeInteger,
} from "../src/index.js";

describe("safeInteger", () => {
  it("keeps a bigint past Number.MAX_SAFE_INTEGER as a string", () => {
    expect(safeInteger("9007199254740991")).toBe(9_007_199_254_740_991);
    expect(safeInteger("9007199254740993")).toBe("9007199254740993");
    expect(safeInteger("-9007199254740993")).toBe("-9007199254740993");
  });
});

describe("indexedPageKeys", () => {
  it("splits a page-index keys value and drops anything that is not a page key", () => {
    const first = "0".repeat(32);
    const second = "a".repeat(32);

    expect(indexedPageKeys(`${first},not-a-key,${second}`)).toEqual([first, second]);
    expect(indexedPageKeys("")).toEqual([]);
    expect(indexedPageKeys(undefined)).toEqual([]);
  });
});

describe("dropTables", () => {
  it("always includes the materialization and commit marker, and pages only when asked", () => {
    const storageRef = "prod.core_x__abc";
    const page = pageStorageRef(storageRef, "0".repeat(32));
    const pageTable = page.split(".")[1] ?? "";
    const indexTable = pageIndexRef(storageRef).split(".")[1] ?? "";
    const commitTable = commitStorageRef(storageRef).split(".")[1] ?? "";

    expect(dropTables(storageRef, { pages: false, siblings: [pageTable] })).toEqual({
      schema: "prod",
      tables: ["core_x__abc", commitTable],
    });
    expect(
      dropTables(storageRef, {
        siblings: [pageTable, indexTable],
        indexedPages: [pageTable],
      }).tables,
    ).toEqual(["core_x__abc", commitTable, indexTable, pageTable]);
  });
});
