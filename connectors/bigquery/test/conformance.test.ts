import { readFileSync } from "node:fs";

import { assertConformant, runStorageConformance } from "@puppi/conformance";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { Client } from "../src/index.js";
import { MemoryDriver } from "./memory.js";

const credentials = readFileSync(new URL("fixtures/service-account.json", import.meta.url), "utf8");
const driver = new MemoryDriver();
const adapter = new Client(
  { project_id: "puppi-project", dataset: "analytics", location: "US" },
  { credentials },
  { driver },
);

afterAll(async () => {
  await adapter.close();
});

describe("the bigquery adapter", () => {
  it("does everything it declares", async () => {
    const checks = await runStorageConformance({
      adapter,
      prefix: "conformance",
      sharedDigest: true,
    });

    assertConformant(checks);
    expect(checks.filter((check) => check.status === "skipped").map((check) => check.name)).toEqual(
      ["dropPrefix empties the whole prefix"],
    );
    expect(driver.loads.every((load) => load.writeDisposition === "WRITE_TRUNCATE")).toBe(true);
  });
});
