import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { pageStorageRef } from "@puppi/adapter-storage";
import { assertConformant, runStorageConformance } from "@puppi/conformance";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { Client } from "../src/index.js";

const prefix = "puppi_sales_0123456789";
const ref = `${prefix}.shop_orders__12345678_87654321_e1`;
let root: string;
let adapter: Client;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "puppi-sqlite-"));
  adapter = new Client({ root, prefix });
});

afterEach(async () => {
  await adapter.close();
  rmSync(root, { recursive: true, force: true });
});

it("conforms to the shared storage contract and digest", async () => {
  const checks = await runStorageConformance({ adapter, prefix, sharedDigest: true });
  assertConformant(checks);
  expect(checks.filter((c) => c.status === "skipped").map((c) => c.name)).toEqual([
    "dropPrefix empties the whole prefix",
  ]);
});

it("lets a later worker query the qualified source and deliver its model", async () => {
  await adapter.write(ref, [
    { amount: 40, status: "paid" },
    { amount: 25, status: "paid" },
    { amount: 15, status: "cancelled" },
  ]);
  await adapter.close();
  adapter = new Client({ root, prefix });
  const rows = await adapter.query(`SELECT sum(amount) AS revenue FROM ${ref} WHERE status = ?`, [
    "paid",
  ]);
  expect(rows).toEqual([{ revenue: 65 }]);
  await adapter.write(`${prefix}.sales`, rows);
  expect(await adapter.read(`${prefix}.sales`)).toEqual([{ revenue: 65 }]);
  await expect(adapter.query(`DELETE FROM ${ref}`)).rejects.toThrow();
  await expect(adapter.drop(`other.orders`)).rejects.toThrow(/outside/);
});

async function* orders() {
  yield [{ amount: 40 }];
  yield [{ amount: "15", 'shop"id': true }];
}

it("retains numeric text and late columns across streamed batches", async () => {
  const result = await adapter.write(ref, orders());
  expect(result.observed_schema).toEqual([
    { name: "amount", type: "json" },
    { name: 'shop"id', type: "boolean|null" },
  ]);
  expect(await adapter.read(ref)).toEqual([
    { amount: 40, 'shop"id': null },
    { amount: "15", 'shop"id': true },
  ]);
});

it("keeps the previous version when replacement fails after the drop", async () => {
  await adapter.write(ref, [{ amount: 65 }]);
  await expect(adapter.write(ref, [{ amount: 80, AMOUNT: 15 }])).rejects.toThrow(
    /duplicate column/i,
  );
  expect(await adapter.read(ref)).toEqual([{ amount: 65 }]);
});

it("keeps checkpoint pages on a retry and drops them on final cleanup", async () => {
  const parent = `${prefix}.orders`;
  const page = pageStorageRef(parent, "a".repeat(32));
  await adapter.write(page, [{ id: 7 }]);
  await adapter.drop(parent, { pages: false });
  expect(await adapter.read(page)).toEqual([{ id: 7 }]);
  await adapter.drop(parent);
  await expect(adapter.read(page)).rejects.toThrow(/no such table/);
});
