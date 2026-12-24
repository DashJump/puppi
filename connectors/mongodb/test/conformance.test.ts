import { assertConformant, runStorageConformance } from "@puppi/conformance";
import { describe, expect, it } from "vite-plus/test";

import { Client } from "../src/index.js";
import { MemoryMongo } from "./memory.js";

/**
 * The same storage suite postgres runs, against an in-memory client.
 * The suite never opens a socket.
 */
describe("the mongodb adapter", () => {
  it("does everything it declares", async () => {
    const adapter = new Client(
      { database: "app" },
      {
        url: "mongodb+srv://user:secret@cluster0.example.mongodb.net/?retryWrites=true&w=majority",
      },
      () => new MemoryMongo(),
    );

    try {
      const checks = await runStorageConformance({
        adapter,
        prefix: "conformance",
        sharedDigest: true,
      });

      assertConformant(checks);
      expect(
        checks.filter((check) => check.status === "skipped").map((check) => check.name),
      ).toEqual(["dropPrefix empties the whole prefix"]);
    } finally {
      await adapter.close();
    }
  });
});
