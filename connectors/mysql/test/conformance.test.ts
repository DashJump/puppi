import { assertConformant, runStorageConformance } from "@puppi/conformance";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { Client } from "../src/index.js";
import { reset } from "./driver.js";

vi.mock("mysql2/promise", async () => {
  const driver = await import("./driver.js");

  return { createPool: driver.createPool };
});

/**
 * The same suite postgres runs, against the mocked driver. `dropPrefix`
 * stays optional.
 */
const SCHEMA = "conf";

let adapter: Client;

beforeAll(() => {
  reset();
  adapter = new Client({ host: "127.0.0.1", user: "root" }, { password: "secret" });
});

afterAll(async () => {
  await adapter.close();
});

describe("the mysql adapter", () => {
  it("does everything it declares", async () => {
    const checks = await runStorageConformance({
      adapter,
      prefix: SCHEMA,
      sharedDigest: true,
    });

    assertConformant(checks);
    expect(checks.filter((check) => check.status === "skipped").map((check) => check.name)).toEqual(
      ["dropPrefix empties the whole prefix"],
    );
  });
});
