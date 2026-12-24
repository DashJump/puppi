import { readFileSync } from "node:fs";

import { assertConformant, runSourceConformance } from "@puppi/conformance";
import { describe, expect, it } from "vite-plus/test";

import * as connector from "../src/index.js";
import { Client } from "../src/index.js";
import { operations } from "../src/operations.js";

const { auth, docs } = connector.default;

const TOKEN = "segment-token-test";
const CURSOR = "Mw==";

const RESOURCES = [
  { name: "sources", operation: "listSources", path: "/sources", fixture: "sources", id: "src" },
  {
    name: "destinations",
    operation: "listDestinations",
    path: "/destinations",
    fixture: "destinations",
    id: "dst",
  },
  {
    name: "warehouses",
    operation: "listWarehouses",
    path: "/warehouses",
    fixture: "warehouses",
    id: "wh",
  },
  {
    name: "trackingPlans",
    operation: "listTrackingPlans",
    path: "/tracking-plans",
    fixture: "tracking-plans",
    id: "tp",
  },
] as const;

type ResourceName = (typeof RESOURCES)[number]["name"];

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));
}

function harness(
  pages: unknown[],
  config: Record<string, unknown> = { base_url: "https://segment.test" },
  secrets: Record<string, string> = { token: TOKEN },
) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: input instanceof Request ? input.url : String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    const payload = pages.shift();

    if (payload === undefined) return new Response("missing", { status: 404 });

    return new Response(JSON.stringify(payload), { status: 200 });
  }) as typeof fetch;

  return { calls, client: new Client(config, secrets, { fetch: fetchImpl }) };
}

function list(client: Client, name: ResourceName, args: { limit?: number; cursor?: string } = {}) {
  switch (name) {
    case "sources":
      return client.sources(args);
    case "destinations":
      return client.destinations(args);
    case "warehouses":
      return client.warehouses(args);
    case "trackingPlans":
      return client.trackingPlans(args);
  }
}

describe("segment connector", () => {
  it("is a conformant source", async () => {
    assertConformant(
      await runSourceConformance({
        connector,
        operations,
        root: new URL("..", import.meta.url),
        config: { base_url: "https://segment.test" },
      }),
    );
  });

  it("declares bearer auth and the list operations", () => {
    expect(auth).toEqual({ scheme: "bearer", secret: "token" });
    expect(docs).toBe("https://docs.segmentapis.com/#tag/Sources/operation/listSources");

    for (const resource of RESOURCES) {
      const operation = operations[resource.operation];

      expect(operation).toMatchObject({ method: "get", path: resource.path });
      expect(operation?.query).toEqual(
        resource.name === "trackingPlans" ? ["type", "pagination"] : ["pagination"],
      );
    }
  });

  it("sends the token as a bearer and proves it with one source", async () => {
    const { calls, client } = harness([fixture("sources-page-1")]);

    expect(await client.check()).toEqual({ ok: true });
    expect(calls[0]?.url).toBe("https://segment.test/sources?pagination.count=1");
    expect(calls[0]?.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]?.url).not.toContain(TOKEN);
  });

  it("sends no authorization header when the token is empty", async () => {
    const { calls, client } = harness(
      [fixture("sources-empty")],
      { base_url: "https://segment.test" },
      {
        token: "",
      },
    );

    expect(await client.check()).toEqual({ ok: true });
    expect(calls[0]?.headers["authorization"]).toBeUndefined();
  });

  it("resolves the US host, the EU host, and a base_url override", async () => {
    const hosts: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      hosts.push(input instanceof Request ? input.url : String(input));

      return new Response(JSON.stringify(fixture("sources-empty")), { status: 200 });
    }) as typeof fetch;

    const cases: { config: Record<string, unknown>; url: string }[] = [
      { config: {}, url: "https://api.segmentapis.com/sources?pagination.count=1" },
      { config: { region: "us" }, url: "https://api.segmentapis.com/sources?pagination.count=1" },
      {
        config: { region: "eu" },
        url: "https://eu1.api.segmentapis.com/sources?pagination.count=1",
      },
      {
        config: { region: "eu", base_url: "https://override.example/" },
        url: "https://override.example/sources?pagination.count=1",
      },
    ];

    for (const { config, url } of cases) {
      hosts.length = 0;
      const segment = new Client(config, { token: TOKEN }, { fetch: fetchImpl });

      expect(await segment.check()).toEqual({ ok: true });
      expect(hosts).toEqual([url]);
    }
  });

  it("rejects a region other than us or eu before any request", () => {
    const fetchImpl = (() => {
      throw new Error("request");
    }) as typeof fetch;

    expect(() => new Client({ region: "ap" }, { token: TOKEN }, { fetch: fetchImpl })).toThrow(
      "segment region must be us or eu",
    );
  });

  it("sends the default count when the caller omits limit", async () => {
    const { calls, client } = harness([fixture("sources-page-2")]);
    const seen = [];

    for await (const page of client.sources()) {
      seen.push(page.data.map((row) => row.id));
    }

    expect(seen).toEqual([["src_2"]]);
    expect(new URL(calls[0]!.url).searchParams.get("pagination.count")).toBe("200");
    expect(new URL(calls[0]!.url).searchParams.has("pagination.cursor")).toBe(false);
  });

  it("sends tracking plan type when the caller passes one", async () => {
    const { calls, client } = harness([fixture("tracking-plans-page-2")]);
    const seen = [];

    for await (const page of client.trackingPlans({ type: "LIVE", limit: 10 })) {
      seen.push(page.data.map((row) => row.id));
    }

    expect(seen).toEqual([["tp_2"]]);
    expect(new URL(calls[0]!.url).pathname).toBe("/tracking-plans");
    expect(new URL(calls[0]!.url).searchParams.get("type")).toBe("LIVE");
    expect(new URL(calls[0]!.url).searchParams.get("pagination.count")).toBe("10");
    expect(new URL(calls[0]!.url).searchParams.has("pagination.cursor")).toBe(false);
  });

  it("yields nothing for an empty list", async () => {
    const { calls, client } = harness([fixture("sources-empty")]);
    const seen = [];

    for await (const page of client.sources({ limit: 50 })) {
      seen.push(page);
    }

    expect(seen).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!.url).searchParams.get("pagination.count")).toBe("50");
  });

  describe.each(RESOURCES)("$name", (resource) => {
    it("unwraps two pages and resumes from the cursor", async () => {
      const { calls, client } = harness([
        fixture(`${resource.fixture}-page-1`),
        fixture(`${resource.fixture}-page-2`),
      ]);
      const seen: { cursor: string | number | null; ids: (string | undefined)[] }[] = [];

      for await (const page of list(client, resource.name, { limit: 1 })) {
        seen.push({ cursor: page.cursor, ids: page.data.map((row) => row.id) });
      }

      expect(seen).toEqual([
        { cursor: CURSOR, ids: [`${resource.id}_1`] },
        { cursor: null, ids: [`${resource.id}_2`] },
      ]);
      expect(calls).toHaveLength(2);
      expect(new URL(calls[0]!.url).pathname).toBe(resource.path);
      expect(new URL(calls[0]!.url).searchParams.get("pagination.count")).toBe("1");
      expect(new URL(calls[0]!.url).searchParams.get("pagination.cursor")).toBeNull();
      expect(new URL(calls[1]!.url).searchParams.get("pagination.cursor")).toBe(CURSOR);
      expect(new URL(calls[1]!.url).searchParams.get("pagination.count")).toBe("1");
      expect(calls[1]?.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
      expect(calls[1]?.url).not.toContain(TOKEN);

      const resume = harness([fixture(`${resource.fixture}-page-2`)]);
      const again = [];

      for await (const page of list(resume.client, resource.name, { limit: 1, cursor: CURSOR })) {
        again.push(page.data.map((row) => row.id));
      }

      expect(again).toEqual([[`${resource.id}_2`]]);
      expect(resume.calls).toHaveLength(1);
      expect(new URL(resume.calls[0]!.url).searchParams.get("pagination.cursor")).toBe(CURSOR);
    });
  });
});
