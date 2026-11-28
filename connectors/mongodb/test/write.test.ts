import { readFileSync } from "node:fs";

import { commitStorageRef, pageIndexRef, pageKeyFor, pageStorageRef } from "@puppi/adapter-storage";
import type { Row } from "@puppi/sdk";
import { BSON } from "mongodb";
import { describe, expect, it } from "vite-plus/test";

import { Client } from "../src/index.js";
import { MemoryMongo } from "./memory.js";

const ATLAS = "mongodb+srv://user:secret@cluster0.example.mongodb.net/?retryWrites=true&w=majority";

function fixtureRows(): Row[] {
  return JSON.parse(readFileSync(new URL("fixtures/rows.json", import.meta.url), "utf8")) as Row[];
}

function open(): { client: Client; memory: MemoryMongo } {
  const memory = new MemoryMongo();
  const client = new Client({ database: "app" }, { url: ATLAS }, () => memory);

  return { client, memory };
}

function byId(rows: readonly Row[]): Row[] {
  return [...rows].sort((left, right) => String(left["id"]).localeCompare(String(right["id"])));
}

function pages(batches: readonly Row[][]): AsyncIterable<Row[]> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<Row[]> {
      let index = 0;

      return {
        next(): Promise<IteratorResult<Row[]>> {
          const value = batches[index];

          if (value === undefined) return Promise.resolve({ done: true, value: undefined });

          index += 1;
          return Promise.resolve({ done: false, value });
        },
      };
    },
  };
}

describe("writes", () => {
  it("reads back the rows that were written", async () => {
    const { client } = open();
    const rows = fixtureRows();

    try {
      const written = await client.write("prod.orders__ab", rows);

      expect(byId(await client.read(written.storage_ref))).toEqual(byId(rows));
      expect(written.stats.row_count).toBe(rows.length);
      expect(written.stats.bytes).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  });

  it("upserts the same documents when the same rows are written again", async () => {
    const { client, memory } = open();
    const rows = fixtureRows();
    const ref = "prod.orders__ab";

    try {
      await client.write(ref, rows);
      const first = memory.documents("app", ref).map((doc) => doc["_id"]);

      const reversed: Row[] = [];

      for (const row of rows) reversed.unshift(row);

      await client.write(ref, reversed);
      const second = memory.documents("app", ref).map((doc) => doc["_id"]);

      expect(second.sort()).toEqual([...first].sort());
      expect(second).toHaveLength(rows.length);
      expect(byId(await client.read(ref))).toEqual(byId(rows));
    } finally {
      await client.close();
    }
  });

  it("drops rows the next write does not contain", async () => {
    const { client, memory } = open();
    const ref = "prod.orders__ab";

    try {
      await client.write(ref, [{ id: "a" }, { id: "b" }]);
      await client.write(ref, [{ id: "b" }]);

      expect(await client.read(ref)).toEqual([{ id: "b" }]);
      expect(memory.documents("app", ref)).toHaveLength(1);
    } finally {
      await client.close();
    }
  });

  it("keeps duplicate rows", async () => {
    const { client } = open();

    try {
      await client.write("prod.orders__ab", [{ id: "a" }, { id: "a" }]);

      expect(await client.read("prod.orders__ab")).toEqual([{ id: "a" }, { id: "a" }]);
    } finally {
      await client.close();
    }
  });

  it("clears a collection when the next write is empty", async () => {
    const { client } = open();
    const ref = "prod.orders__ab";

    try {
      await client.write(ref, [{ id: "a" }]);
      const written = await client.write(ref, []);

      expect(written.stats.row_count).toBe(0);
      expect(await client.read(ref)).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("reads a restarted iterable twice and keeps every batch", async () => {
    const { client } = open();
    const rows = fixtureRows();

    try {
      await client.write("prod.orders__ab", pages([rows.slice(0, 2), rows.slice(2)]));

      expect(byId(await client.read("prod.orders__ab"))).toEqual(byId(rows));
    } finally {
      await client.close();
    }
  });

  it("removes pages and a commit marker, and leaves them when pages are kept", async () => {
    const { client } = open();
    const ref = "prod.orders__ab";
    const key = pageKeyFor([], { page: 1 });
    const page = pageStorageRef(ref, key);
    const neighbor = "prod.other__ab";

    try {
      await client.write(ref, [{ id: 1 }]);
      await client.write(page, [{ id: 2 }]);
      await client.write(pageIndexRef(ref), [{ keys: key }]);
      await client.write(commitStorageRef(ref), [{ mark: true }]);
      await client.write(neighbor, [{ id: 9 }]);
      await client.drop(ref, { pages: false });

      await expect(client.read(ref)).rejects.toThrow(`nothing at ${ref}`);
      await expect(client.read(commitStorageRef(ref))).rejects.toThrow(/nothing at/);
      expect(await client.read(page)).toEqual([{ id: 2 }]);

      await client.write(ref, [{ id: 1 }]);
      await client.write(commitStorageRef(ref), [{ mark: true }]);
      await client.drop(ref);

      await expect(client.read(page)).rejects.toThrow(`nothing at ${page}`);
      await expect(client.read(pageIndexRef(ref))).rejects.toThrow(/nothing at/);
      expect(await client.read(neighbor)).toEqual([{ id: 9 }]);
      await client.drop(ref);
    } finally {
      await client.close();
    }
  });

  it("refuses a storage ref that is not prefix.name", async () => {
    const { client } = open();

    try {
      await expect(client.write("orders", [])).rejects.toThrow(/malformed mongodb storage_ref/);
      await expect(client.query("select 1")).rejects.toThrow(/runs no queries/);
    } finally {
      await client.close();
    }
  });

  it("round-trips a stored document through BSON", () => {
    const row = fixtureRows()[0];
    const stored = { _id: "prod.orders__ab:hash", gen: "gen", row };
    const back = BSON.deserialize(BSON.serialize(stored));

    expect(back["row"]).toEqual(row);
    expect(back["_id"]).toBe(stored["_id"]);
  });
});
