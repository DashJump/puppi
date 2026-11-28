import { assertConformant, runStorageConformance } from "@puppi/conformance";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { Client } from "../src/index.js";
import { MemorySnowflake } from "./memory.js";

const config = {
  account: "xy12345.us-east-1",
  user: "loader",
  warehouse: "etl",
  database: "analytics",
  schema: "public",
  role: "transformer",
};
const secrets = { password: "s3cret" };
const memory = new MemorySnowflake();
const adapter = new Client(config, secrets, { connect: async () => memory });

afterAll(async () => {
  await adapter.close();
});

describe("the snowflake adapter", () => {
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
  });
});
