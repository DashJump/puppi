/**
 * `puppi env create` and the first `puppi deploy` of `default`: the body
 * they send, the signature they store, and a 422's `details`.
 */

import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { signingPayload } from "@puppi/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { Deployment } from "../src/api.js";
import { main } from "../src/index.js";
import { loadSigningKey, signSubject, type SigningKey } from "../src/keys.js";
import { type EngineCall, stubAnswers } from "./support/engine.js";
import { copyProjectFixture, removeProjectFixture } from "./support/project-fixture.js";
import { SIGNING_KEY } from "./support/signing-key.js";

/** A prefix the server assigns. It is not derived from the name `hello-world`. */
const SERVER_PREFIX = "p9f3c1a0b7e24d6c8a1f05e9b3d7c2a4e6b8d0f1a3c5e7b9d1f3a5c7e9b1d3f5";

const REMOTE_UNSIGNED =
  "A remote worker with trusted keys will refuse this unsigned row until you set --signing-key, PUPPI_SIGNING_KEY_FILE, or puppi-signing-key.";

const ready: Deployment = {
  id: "d1",
  status: "ready",
  active: true,
  git: { branch: "main", sha: "abc" },
  created_by: "cli",
  validation: { errors: [], warnings: [] },
  allow_contract_changes: [],
  inserted_at: "2026-12-14T00:00:00Z",
};

let calls: EngineCall[];
let stdout: string;
let stderr: string;
let dir: string;

function environment(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "e1",
    name: "hello-world",
    kind: "persistent",
    storage_prefix: SERVER_PREFIX,
    strict: false,
    schedules_paused: false,
    executor: "remote",
    signature: null,
    signing_key: null,
    active_deployment_id: null,
    inserted_at: "2026-12-14T00:00:00Z",
    ...over,
  };
}

function run(...argv: string[]): Promise<number> {
  return main([...argv, "--engine-url", "http://engine:4000", "--dir", dir]);
}

function publicKey(id: string): KeyObject {
  const raw = Buffer.from(id.slice("ed25519:".length), "base64");

  return createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]),
    format: "der",
    type: "spki",
  });
}

function verifies(
  signature: string,
  key: SigningKey,
  storagePrefix: string,
  name: string,
): boolean {
  return verify(
    null,
    Buffer.from(signingPayload({ kind: "environment", name, storage_prefix: storagePrefix })),
    publicKey(key.id),
    Buffer.from(signature, "base64"),
  );
}

async function useKey(): Promise<SigningKey> {
  await writeFile(join(dir, "puppi-signing-key"), SIGNING_KEY);
  const key = await loadSigningKey(dir);

  if (!key) throw new Error("key file was not read");

  return key;
}

beforeEach(async () => {
  calls = [];
  stdout = "";
  stderr = "";
  dir = await mkdtemp(join(tmpdir(), "puppi-env-create-"));
  delete process.env["PUPPI_SIGNING_KEY_FILE"];
  delete process.env["PUPPI_ENV"];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env["PUPPI_SIGNING_KEY_FILE"];
  delete process.env["PUPPI_ENV"];
  await rm(dir, { recursive: true, force: true });
});

describe("puppi env create", () => {
  it("sends no prefix and signs the prefix from the 201", async () => {
    const key = await useKey();
    const signed = environment({ signature: "stored", signing_key: key.fingerprint });

    stubAnswers(
      {
        "GET /environments": { status: 200, body: { data: [] } },
        "POST /environments": { status: 201, body: { data: environment() } },
        "PUT /environments/hello-world/signature": { status: 200, body: { data: signed } },
      },
      calls,
    );

    expect(await run("env", "create", "hello-world", "--executor", "remote")).toBe(0);

    const post = calls.find((call) => call.method === "POST" && call.path === "/environments");
    const put = calls.find((call) => call.method === "PUT");

    expect(post?.body).toEqual({ name: "hello-world", executor: "remote" });
    expect(post?.body).not.toHaveProperty("storage_prefix");
    expect(post?.body).not.toHaveProperty("strict");
    expect(post?.body).not.toHaveProperty("signature");
    expect(post?.body).not.toHaveProperty("signing_key");
    expect(JSON.stringify(calls)).not.toContain("hello_world");
    expect(calls.filter((call) => call.method === "PUT").map((call) => call.path)).toEqual([
      "/environments/hello-world/signature",
    ]);
    expect(put?.body).toMatchObject({ signing_key: key.fingerprint });

    const signature = (put?.body as { signature?: string } | undefined)?.signature ?? "";

    expect(verifies(signature, key, SERVER_PREFIX, "hello-world")).toBe(true);
    expect(verifies(signature, key, "hello_world", "hello-world")).toBe(false);
    expect(verifies(signature, key, "hello-world", "hello-world")).toBe(false);
    expect(stdout).toContain(`environment hello-world created (storage prefix ${SERVER_PREFIX})`);
    expect(stdout).toContain(`signed by ${key.fingerprint}`);
  });

  it("keeps --json as the environment object, including the stored signature", async () => {
    const key = await useKey();

    stubAnswers(
      {
        "GET /environments": { status: 200, body: { data: [] } },
        "POST /environments": { status: 201, body: { data: environment({ executor: "hosted" }) } },
        "PUT /environments/hello-world/signature": {
          status: 200,
          body: {
            data: environment({
              executor: "hosted",
              signature: "stored",
              signing_key: key.fingerprint,
            }),
          },
        },
      },
      calls,
    );

    expect(await run("env", "create", "hello-world", "--json")).toBe(0);

    const printed = JSON.parse(stdout) as {
      name: string;
      storage_prefix: string;
      existed: boolean;
      updated: boolean;
      signing_key: string;
      signature: string;
    };

    expect(printed).toMatchObject({
      name: "hello-world",
      storage_prefix: SERVER_PREFIX,
      existed: false,
      updated: false,
      signing_key: key.fingerprint,
      signature: "stored",
    });
    expect(stdout.trim().startsWith("{")).toBe(true);

    const signature =
      (calls.find((call) => call.method === "PUT")?.body as { signature?: string } | undefined)
        ?.signature ?? "";

    expect(verifies(signature, key, SERVER_PREFIX, "hello-world")).toBe(true);
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({
      name: "hello-world",
      executor: "hosted",
    });
  });

  it("sends kind and nothing else when no signing key is configured", async () => {
    stubAnswers(
      {
        "GET /environments": { status: 200, body: { data: [] } },
        "POST /environments": {
          status: 201,
          body: { data: environment({ executor: "hosted", kind: "preview" }) },
        },
      },
      calls,
    );

    expect(await run("env", "create", "hello-world", "--kind", "preview")).toBe(0);
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({
      name: "hello-world",
      executor: "hosted",
      kind: "preview",
    });
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
    expect(stderr).not.toContain("NOT SIGNED");
    expect(stderr).not.toContain(REMOTE_UNSIGNED);
    expect(stdout).toContain(`storage prefix ${SERVER_PREFIX}`);
  });

  it("warns on a remote create and still sends no prefix", async () => {
    stubAnswers(
      {
        "GET /environments": { status: 200, body: { data: [] } },
        "POST /environments": { status: 201, body: { data: environment() } },
      },
      calls,
    );

    expect(await run("env", "create", "hello-world", "--executor", "remote")).toBe(0);
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({
      name: "hello-world",
      executor: "remote",
    });
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
    expect(stderr).toContain(REMOTE_UNSIGNED);
  });

  it("does not replace a current signature", async () => {
    const key = await useKey();
    const signed = signSubject(
      { kind: "environment", name: "hello-world", storage_prefix: SERVER_PREFIX },
      key,
    );

    stubAnswers(
      {
        "GET /environments": {
          status: 200,
          body: {
            data: [environment({ ...signed })],
          },
        },
      },
      calls,
    );

    expect(await run("env", "create", "hello-world", "--executor", "remote")).toBe(0);
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    expect(stdout).toContain("already exists");
  });

  it("rejects --storage-prefix before it talks to the engine", async () => {
    stubAnswers(
      {
        "GET /environments": { status: 200, body: { data: [] } },
        "POST /environments": { status: 201, body: { data: environment() } },
      },
      calls,
    );

    expect(await run("env", "create", "hello-world", "--storage-prefix", "hello_world")).toBe(2);
    expect(stderr).toContain("unknown flag --storage-prefix");
    expect(calls).toEqual([]);
  });

  it("drops the prefix flag from help", async () => {
    expect(await main(["env", "--help"])).toBe(0);
    expect(stdout).not.toContain("storage-prefix");
    expect(stdout).toContain("The engine assigns the storage prefix.");
  });

  it("says the engine assigns the storage prefix in the CLI readme", async () => {
    const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");

    expect(readme).not.toContain("--storage-prefix");
    expect(readme).not.toContain("storage-prefix");
    expect(readme).toContain("The engine assigns the storage prefix.");
  });
});

describe("refusal details", () => {
  it("prints each field of a 422 details map", async () => {
    stubAnswers(
      {
        "GET /environments": {
          status: 422,
          body: { error: "invalid", details: { name: ["has already been taken"] } },
        },
      },
      calls,
    );

    expect(await run("env", "list")).toBe(1);
    expect(stderr.trim()).toBe("engine answered 422 invalid: name: has already been taken");

    calls = [];
    stderr = "";
    stubAnswers(
      {
        "GET /environments": {
          status: 422,
          body: {
            error: "invalid",
            details: {
              name: ["has already been taken", "is invalid"],
            },
          },
        },
      },
      calls,
    );

    expect(await run("env", "list")).toBe(1);
    expect(stderr.trim()).toBe(
      "engine answered 422 invalid: name: has already been taken, is invalid",
    );

    calls = [];
    stderr = "";
    stubAnswers(
      {
        "GET /environments": {
          status: 422,
          body: {
            error: "invalid",
            details: {
              storage_prefix: ["is set by the server"],
              strict: ["is set by the server"],
            },
          },
        },
      },
      calls,
    );

    expect(await run("env", "list")).toBe(1);
    expect(stderr.trim()).toBe(
      "engine answered 422 invalid: storage_prefix: is set by the server; strict: is set by the server",
    );
  });

  it("keeps detail for a 404, local_not_allowed, and a 422 that has no details", async () => {
    stubAnswers(
      {
        "GET /environments": {
          status: 404,
          body: {
            error: "not found",
            detail: "no environment named prod",
            details: { name: ["has already been taken"] },
          },
        },
      },
      calls,
    );

    expect(await run("env", "list")).toBe(1);
    expect(stderr.trim()).toBe("engine answered 404 not found: no environment named prod");

    calls = [];
    stderr = "";
    stubAnswers(
      {
        "GET /environments": {
          status: 403,
          body: {
            error: "local_not_allowed",
            detail: ["local placement is only set with mix puppi.env.place_local"],
          },
        },
      },
      calls,
    );

    expect(await run("env", "list")).toBe(1);
    expect(stderr.trim()).toBe(
      "engine answered 403 local_not_allowed: local placement is only set with mix puppi.env.place_local",
    );

    calls = [];
    stderr = "";
    stubAnswers(
      {
        "GET /environments": {
          status: 422,
          body: { error: "unknown_asset_keys", detail: ["core/missing"] },
        },
      },
      calls,
    );

    expect(await run("env", "list")).toBe(1);
    expect(stderr.trim()).toBe("engine answered 422 unknown_asset_keys: core/missing");
  });
});

describe("the first puppi deploy of default", () => {
  let fixture: string;

  beforeEach(async () => {
    fixture = await copyProjectFixture();
  });

  afterEach(async () => {
    await removeProjectFixture(fixture);
  });

  it("creates default without a prefix and signs that prefix before deploy", async () => {
    const key = await useKey();
    await writeFile(join(fixture, "puppi-signing-key"), key.material);

    vi.stubGlobal("fetch", async (input: string | URL, request?: RequestInit) => {
      const method = request?.method ?? "GET";
      const url = new URL(input);
      const path = url.pathname.replace("/api/v1", "") + url.search;
      const body =
        typeof request?.body === "string" ? (JSON.parse(request.body) as unknown) : undefined;

      calls.push({
        method,
        path,
        headers: Object.fromEntries(new Headers(request?.headers).entries()),
        body,
      });

      if (method === "GET" && path === "/environments") return json(200, { data: [] });

      if (method === "POST" && path === "/environments") {
        return json(201, {
          data: environment({
            name: "default",
            executor: "hosted",
            signature: null,
            signing_key: null,
          }),
        });
      }

      if (method === "PUT" && path === "/environments/default/signature") {
        return json(200, {
          data: environment({
            name: "default",
            executor: "hosted",
            signature: "stored",
            signing_key: key.fingerprint,
          }),
        });
      }

      if (method === "HEAD" && path.startsWith("/bundles/")) {
        return new Response(null, { status: 404 });
      }

      if (method === "PUT" && path.startsWith("/bundles/")) {
        return new Response(null, { status: 201 });
      }

      if (method === "POST" && path === "/environments/default/deployments") {
        return json(201, { data: ready });
      }

      return json(404, { error: "not found" });
    });

    expect(await main(["deploy", "--dir", fixture, "--engine-url", "http://engine:4000"])).toBe(0);

    const post = calls.find((call) => call.method === "POST" && call.path === "/environments");
    const put = calls.find(
      (call) => call.method === "PUT" && call.path === "/environments/default/signature",
    );
    const order = calls.map((call) => `${call.method} ${call.path}`);
    const signedAt = order.indexOf("PUT /environments/default/signature");
    const deployedAt = order.indexOf("POST /environments/default/deployments");

    expect(post?.body).toEqual({ name: "default", executor: "hosted" });
    expect(signedAt).toBeGreaterThan(-1);
    expect(deployedAt).toBeGreaterThan(signedAt);

    const signature = (put?.body as { signature?: string } | undefined)?.signature ?? "";

    expect((put?.body as { signing_key?: string } | undefined)?.signing_key).toBe(key.fingerprint);
    expect(verifies(signature, key, SERVER_PREFIX, "default")).toBe(true);
    expect(verifies(signature, key, "default", "default")).toBe(false);
    expect(stdout).toContain(`storage prefix ${SERVER_PREFIX}`);
    expect(stdout).toContain("deployed d1 and activated it in default");
  });
});

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}
