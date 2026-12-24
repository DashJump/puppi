import { assertConformant, runStorageConformance } from "@puppi/conformance";
import { describe, expect, it } from "vite-plus/test";

import { Client } from "../src/index.js";
import { MemoryKusto } from "./memory.js";

const config = {
  cluster_url: "https://events.eastus.kusto.windows.net",
  database: "app",
  tenant_id: "tenant",
  client_id: "client",
};
const secrets = { client_secret: "super-secret-value" };

describe("the kusto adapter", () => {
  it("does everything it declares", async () => {
    const adapter = new Client(config, secrets, { driver: new MemoryKusto() });
    const checks = await runStorageConformance({
      adapter,
      prefix: "kusto_conf",
      sharedDigest: true,
    });

    assertConformant(checks);
    expect(checks.filter((check) => check.status === "skipped").map((check) => check.name)).toEqual(
      ["dropPrefix empties the whole prefix"],
    );

    await adapter.close();
  });
});
