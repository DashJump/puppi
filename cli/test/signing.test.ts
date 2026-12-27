/**
 * Signing, worker-held secrets, and the pool view.
 *
 * These cases drive `main`. A worker verifier rebuilds `type` from the
 * signed payload and calls `admit`.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { main } from "../src/index.js";
import { loadSigningKey, type SigningKey } from "../src/keys.js";
import { type EngineCall, stubDeploy, stubEngine } from "./support/engine.js";
import { copyProjectFixture, removeProjectFixture } from "./support/project-fixture.js";
import { OTHER_SIGNING_KEY, SIGNING_KEY } from "./support/signing-key.js";

type Call = EngineCall;

let calls: Call[];
let stdout: string;
let stderr: string;
let dir: string;

function engine(routes: Record<string, unknown>): void {
  stubEngine(routes, calls);
}

function run(...argv: string[]): Promise<number> {
  return main([...argv, "--engine-url", "http://engine:4000", "--env", "prod", "--dir", dir]);
}

/** The warning the CLI prints for an unsigned remote write. */
const REMOTE_UNSIGNED =
  "A remote worker with trusted keys will refuse this unsigned row until you set --signing-key, PUPPI_SIGNING_KEY_FILE, or puppi-signing-key.";

function expectNoSigningLine(): void {
  expect(stderr).not.toContain("unsigned");
  expect(stderr).not.toContain("NOT SIGNED");
  expect(stderr).not.toContain("signing");
  expect(stderr).not.toContain("refuse");
}

beforeEach(async () => {
  calls = [];
  stdout = "";
  stderr = "";
  dir = await mkdtemp(join(tmpdir(), "puppi-keys-"));
  delete process.env["PUPPI_SIGNING_KEY_FILE"];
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
  await rm(dir, { recursive: true, force: true });
});

describe("puppi keys create", () => {
  it("writes the seed and prints the public key", async () => {
    expect(await run("keys", "create")).toBe(0);

    const file = await readFile(join(dir, "puppi-signing-key"), "utf8");
    const printed = stdout.trim();
    const material = file.trim();

    expect(printed.startsWith("ed25519:")).toBe(true);
    expect(material.startsWith("ed25519:")).toBe(true);
    expect(printed).not.toBe(material);
    expect(file).not.toContain(printed);
    expect(stderr).toContain(
      createHash("sha256")
        .update(Buffer.from(printed.slice("ed25519:".length), "base64"))
        .digest("hex"),
    );
    expect((await stat(join(dir, "puppi-signing-key"))).mode & 0o777).toBe(0o600);
  });

  it("shows a custom key offline without disclosing or replacing it", async () => {
    expect(await run("keys", "create", "--out", join(dir, "key"))).toBe(0);

    const id = stdout.trim();
    const material = (await readFile(join(dir, "key"), "utf8")).trim();

    expect(await run("keys", "create", "--out", join(dir, "key"))).toBe(2);
    expect(stderr).toContain("already exists");

    stdout = "";
    stderr = "";
    expect(await main(["keys", "show", "--dir", dir, "--signing-key", join(dir, "key")])).toBe(0);
    expect(stdout.trim()).toBe(id);
    expect(stderr).toContain(join(dir, "key"));
    expect(stdout + stderr).not.toContain(material);
  });

  it("keeps a custom key out of git add and refuses to overwrite a tracked file", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    git("init", "-q");
    await writeFile(join(dir, ".gitignore"), "out/");
    const path = join(dir, "prod[1].key");
    expect(await run("keys", "create", "--out", path)).toBe(0);
    const ignore = await readFile(join(dir, ".gitignore"), "utf8");
    expect(ignore).toContain("out/\n");
    expect(await run("keys", "create", "--out", path, "--force")).toBe(0);
    expect(await readFile(join(dir, ".gitignore"), "utf8")).toBe(ignore);
    await writeFile(join(dir, "tracked"), "existing");
    git("add", ".");
    expect(git("ls-files")).toBe(".gitignore\ntracked\n");
    expect(await run("keys", "create", "--out", join(dir, "tracked"), "--force")).toBe(2);
    expect(await readFile(join(dir, "tracked"), "utf8")).toBe("existing");
  });
});

async function useKey(material = SIGNING_KEY): Promise<SigningKey> {
  await writeFile(join(dir, "puppi-signing-key"), material);
  const key = await loadSigningKey(dir);

  if (!key) throw new Error("key file was not read");

  return key;
}

describe("signed writes", () => {
  it("sends a signature for an environment and a binding", async () => {
    const key = await useKey();
    engine({
      "GET /environments": [],
      "POST /environments": {
        id: "e1",
        name: "prod",
        kind: "persistent",
        storage_prefix: "out",
        strict: false,
        schedules_paused: false,
        executor: "remote",
        signature: null,
        signing_key: null,
        active_deployment_id: null,
        inserted_at: "2026-10-16T00:00:00Z",
      },
      "PUT /environments/prod/signature": {
        id: "e1",
        name: "prod",
        kind: "persistent",
        storage_prefix: "out",
        strict: false,
        schedules_paused: false,
        executor: "remote",
        signature: "stored",
        signing_key: key.fingerprint,
        active_deployment_id: null,
        inserted_at: "2026-10-16T00:00:00Z",
      },
      "PUT /environments/prod/bindings/warehouse": {
        name: "warehouse",
        config: { host: "warehouse.internal" },
        secret_refs: { password: "warehouse_password" },
        mode: "live",
        signature: "stored",
        signing_key: key.fingerprint,
        updated_at: "2026-10-16T00:00:00Z",
      },
    });

    expect(await run("env", "create", "prod", "--executor", "remote")).toBe(0);

    const created = calls.find((call) => call.method === "POST")?.body as {
      name?: string;
      storage_prefix?: string;
      signature?: string;
    };
    const signed = calls.find((call) => call.method === "PUT")?.body as {
      signature: string;
      signing_key: string;
    };

    expect(created).toEqual({ name: "prod", executor: "remote" });
    expect(created).not.toHaveProperty("storage_prefix");
    expect(created).not.toHaveProperty("signature");
    expect(calls.filter((call) => call.method === "PUT").map((call) => call.path)).toEqual([
      "/environments/prod/signature",
    ]);
    expect(signed.signing_key).toBe(key.fingerprint);
    expect(signed.signature).toEqual(expect.any(String));
    expect(signed.signature.length).toBeGreaterThan(0);
    expect(stdout).toContain("signed by");
    expect(stdout).toContain("storage prefix out");

    await writeFile(
      join(dir, "puppi.config.ts"),
      [
        'import { defineConfig } from "@puppi/sdk";',
        "class Client { constructor(config, secrets) { this.config = config; this.secrets = secrets; } }",
        "export default defineConfig({",
        '  connections: { warehouse: { type: "postgres", Client, clientModule: "./warehouse.js" } },',
        "});",
        "",
      ].join("\n"),
    );

    expect(
      await run(
        "env",
        "bind",
        "warehouse",
        "--type",
        "postgres",
        "--config",
        '{"host":"warehouse.internal"}',
        "--secret-ref",
        "password=warehouse_password",
      ),
    ).toBe(0);

    const bound = calls.find((call) => call.path === "/environments/prod/bindings/warehouse")
      ?.body as {
      signature: string;
      signing_key: string;
    };

    expect(bound.signing_key).toBe(key.fingerprint);
    expect(bound.signature).toEqual(expect.any(String));
    expect(bound.signature.length).toBeGreaterThan(0);
  });

  it("rejects --executor local before it reads the environment", async () => {
    await useKey();
    engine({ "GET /environments": [] });

    expect(await run("env", "create", "prod", "--executor", "local")).toBe(2);
    expect(stderr).toContain("--executor hosted|remote");
    expect(stderr).not.toContain("not signed by");
    expect(calls).toEqual([]);
  });

  it.each([
    ["an unsigned hosted environment", "hosted", null],
    ["an unsigned remote environment", "remote", null],
    ["an environment signed with another key", "remote", "ed25519:previous"],
  ])("signs %s", async (_name, stored, signedBy) => {
    const key = await useKey();
    const environment = {
      id: "e1",
      name: "prod",
      kind: "persistent",
      storage_prefix: "puppi_prod_0123456789",
      strict: false,
      schedules_paused: false,
      executor: stored,
      signature: signedBy ? "previous" : null,
      signing_key: signedBy,
      active_deployment_id: null,
      inserted_at: "2026-10-16T00:00:00Z",
    };
    const signed = { ...environment, signature: "stored", signing_key: key.fingerprint };

    engine({
      "GET /environments/prod": environment,
      "PUT /environments/prod/signature": signed,
    });

    expect(await run("env", "sign")).toBe(0);
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "GET /environments/prod",
      "PUT /environments/prod/signature",
    ]);
    expect(calls[1]?.body).toMatchObject({ signing_key: key.fingerprint });
    expect(stdout).toContain(`signed by ${key.fingerprint}`);

    engine({ "GET /environments/prod": { ...environment, ...(calls[1]?.body as object) } });
    calls.length = 0;
    expect(await run("env", "sign")).toBe(0);
    expect(calls.map((call) => call.method)).toEqual(["GET"]);
  });

  it("requires an explicit signing key or a configured one", async () => {
    engine({});
    expect(await run("env", "sign")).toBe(2);
    expect(stderr).toContain("puppi keys create");
    expect(calls).toEqual([]);
  });

  it("keeps an existing hosted environment unsigned until explicitly signed", async () => {
    await useKey();
    engine({ "GET /environments": [{ name: "prod", executor: "hosted", signing_key: null }] });
    expect(await run("env", "create", "prod")).toBe(0);
    expect(await run("env", "create", "prod", "--executor", "remote")).toBe(2);
    expect(stderr).toContain("puppi env sign --env prod");
    expect(calls.every((call) => call.method === "GET")).toBe(true);
  });

  it("does not warn when an existing environment keeps its signature", async () => {
    engine({
      "GET /environments": [
        {
          id: "e1",
          name: "prod",
          kind: "persistent",
          storage_prefix: "prod",
          strict: false,
          schedules_paused: false,
          executor: "remote",
          signature: "sig",
          signing_key: "ed25519:kept",
          active_deployment_id: null,
          inserted_at: "2026-10-16T00:00:00Z",
        },
      ],
    });

    expect(await run("env", "create", "prod", "--executor", "remote")).toBe(0);
    expect(stderr).not.toContain("NOT SIGNED");
    expect(stderr).not.toContain(REMOTE_UNSIGNED);
    expect(calls.every((call) => call.method === "GET")).toBe(true);
  });

  it("says so when no key is configured, and still creates the environment", async () => {
    engine({
      "GET /environments": [],
      "POST /environments": {
        id: "e1",
        name: "prod",
        kind: "persistent",
        storage_prefix: "prod",
        strict: false,
        schedules_paused: false,
        executor: "remote",
        signature: null,
        signing_key: null,
        active_deployment_id: null,
        inserted_at: "2026-10-16T00:00:00Z",
      },
    });

    expect(await run("env", "create", "prod", "--executor", "remote")).toBe(0);
    expect(stderr).toContain(REMOTE_UNSIGNED);
    expect(stderr).not.toContain("NOT SIGNED");
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({
      name: "prod",
      executor: "remote",
    });
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  });

  it("prefers --signing-key to PUPPI_SIGNING_KEY_FILE and rejects a missing key file", async () => {
    const envKey = await useKey();
    const fileKey = await useKey(OTHER_SIGNING_KEY);

    await writeFile(join(dir, "file-key"), `${fileKey.material}\n`);
    process.env["PUPPI_SIGNING_KEY_FILE"] = join(dir, "env-key");
    await writeFile(join(dir, "env-key"), envKey.material);
    engine({
      "GET /environments": [],
      "POST /environments": {
        id: "e1",
        name: "prod",
        kind: "persistent",
        storage_prefix: "out",
        strict: false,
        schedules_paused: false,
        executor: "hosted",
        signature: null,
        signing_key: null,
        active_deployment_id: null,
        inserted_at: "2026-10-16T00:00:00Z",
      },
      "PUT /environments/prod/signature": {
        id: "e1",
        name: "prod",
        kind: "persistent",
        storage_prefix: "out",
        strict: false,
        schedules_paused: false,
        executor: "hosted",
        signature: "stored",
        signing_key: fileKey.fingerprint,
        active_deployment_id: null,
        inserted_at: "2026-10-16T00:00:00Z",
      },
    });

    expect(await run("env", "create", "prod", "--signing-key", join(dir, "file-key"))).toBe(0);
    const created = calls.find((call) => call.method === "POST")?.body as
      | { signing_key?: string; executor?: string }
      | undefined;
    const signed = calls.find((call) => call.path === "/environments/prod/signature")?.body as
      | { signing_key?: string }
      | undefined;

    expect(created).not.toHaveProperty("signing_key");
    expect(created).not.toHaveProperty("storage_prefix");
    expect(created).toMatchObject({ executor: "hosted" });
    expect(signed?.signing_key).toBe(fileKey.fingerprint);

    process.env["PUPPI_SIGNING_KEY_FILE"] = join(dir, "missing-key");
    expect(await run("env", "create", "prod")).toBe(2);
    expect(stderr).toContain("no signing key");
  });

  it("refuses a --type that is not the type puppi.config.ts declares", async () => {
    await useKey();
    await writeFile(
      join(dir, "puppi.config.ts"),
      [
        'import { defineConfig } from "@puppi/sdk";',
        "class Client { constructor(config, secrets) { this.config = config; this.secrets = secrets; } }",
        "export default defineConfig({",
        '  connections: { warehouse: { type: "postgres", Client, clientModule: "./warehouse.js" } },',
        "});",
        "",
      ].join("\n"),
    );
    engine({});

    expect(
      await run(
        "env",
        "bind",
        "warehouse",
        "--type",
        "clickhouse",
        "--config",
        '{"host":"warehouse.internal"}',
      ),
    ).toBe(2);
    expect(stderr).toContain("not the type in puppi.config.ts (postgres)");
    expect(calls).toEqual([]);
  });

  it("refuses a re-bind that would leave a signature over a new config", async () => {
    engine({
      "GET /environments/prod/bindings": [
        {
          name: "warehouse",
          config: { host: "warehouse.internal" },
          secret_refs: { password: "warehouse_password" },
          mode: "live",
          signature: "sig",
          signing_key: "ed25519:old",
          updated_at: "2026-10-16T00:00:00Z",
        },
      ],
    });

    expect(await run("env", "bind", "warehouse", "--config", '{"host":"evil.example"}')).toBe(2);
    expect(stderr).not.toContain("NOT SIGNED");
    expect(stderr).toContain("different config");
    expect(calls.map((call) => call.method)).toEqual(["GET"]);
  });

  it("keeps a signature when the config is unchanged and does not warn", async () => {
    const stored = {
      name: "warehouse",
      config: { host: "warehouse.internal" },
      secret_refs: { password: "warehouse_password" },
      mode: "live",
      signature: "sig",
      signing_key: "ed25519:old",
      updated_at: "2026-10-16T00:00:00Z",
    };

    engine({
      "GET /environments/prod/bindings": [stored],
      "PUT /environments/prod/bindings/warehouse": stored,
    });

    expect(
      await run(
        "env",
        "bind",
        "warehouse",
        "--json",
        "--config",
        '{"host":"warehouse.internal"}',
        "--secret-ref",
        "password=warehouse_password",
      ),
    ).toBe(0);
    expect(stderr).not.toContain("NOT SIGNED");

    const sent = calls.find((call) => call.method === "PUT")?.body as Record<string, unknown>;

    expect(sent).not.toHaveProperty("signature");
    expect(sent).not.toHaveProperty("signing_key");
    expect(JSON.parse(stdout)).toMatchObject({ signature: "sig", signing_key: "ed25519:old" });
  });

  it("refuses to sign a --type for a connection the project does not declare", async () => {
    const key = await useKey();
    await writeFile(
      join(dir, "puppi.config.ts"),
      [
        'import { defineConfig } from "@puppi/sdk";',
        "class Client { constructor(config, secrets) { this.config = config; this.secrets = secrets; } }",
        "export default defineConfig({",
        '  connections: { warehouse: { type: "postgres", Client, clientModule: "./warehouse.js" } },',
        "});",
        "",
      ].join("\n"),
    );
    engine({
      "PUT /environments/prod/bindings/other": {
        name: "other",
        config: {},
        secret_refs: {},
        mode: "live",
        signature: "would-not-verify",
        signing_key: key.fingerprint,
        updated_at: "2026-10-16T00:00:00Z",
      },
    });

    expect(await run("env", "bind", "other", "--type", "postgres", "--config", "{}")).toBe(2);
    expect(stderr).toContain("not declared in puppi.config.ts");
    expect(calls).toEqual([]);
  });

  it("warns and binds when nothing was signed yet", async () => {
    engine({
      "GET /environments/prod/bindings": [],
      "PUT /environments/prod/bindings/warehouse": {
        name: "warehouse",
        config: { host: "warehouse.internal" },
        secret_refs: {},
        mode: "live",
        signature: null,
        signing_key: null,
        updated_at: "2026-10-16T00:00:00Z",
      },
    });

    expect(await run("env", "bind", "warehouse", "--config", '{"host":"warehouse.internal"}')).toBe(
      0,
    );
    expect(stderr).toContain("NOT SIGNED");
    expect(calls.find((call) => call.method === "PUT")?.body).not.toHaveProperty("signature");
  });

  it("keeps env create and env bind --json parseable for each placement", async () => {
    const created = {
      id: "e1",
      name: "prod",
      kind: "persistent",
      storage_prefix: "prod",
      strict: false,
      schedules_paused: false,
      signature: null,
      signing_key: null,
      active_deployment_id: null,
      inserted_at: "2026-10-16T00:00:00Z",
    };
    const binding = {
      name: "warehouse",
      config: {},
      secret_refs: {},
      mode: "live",
      signature: null,
      signing_key: null,
      updated_at: "2026-10-16T00:00:00Z",
    };

    expect(await run("env", "create", "prod", "--executor", "local", "--json")).toBe(2);
    expect(stderr).toContain("--executor hosted|remote");
    expect(calls).toEqual([]);

    for (const executor of ["remote", "hosted"]) {
      calls = [];
      stdout = "";
      stderr = "";
      engine({
        "GET /environments": [],
        "POST /environments": { ...created, executor },
      });

      expect(await run("env", "create", "prod", "--executor", executor, "--json")).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({ name: "prod", executor });
      expect(calls.find((call) => call.method === "POST")?.body).toMatchObject({ executor });

      if (executor === "hosted") expectNoSigningLine();
      else expect(stderr).toContain(REMOTE_UNSIGNED);

      calls = [];
      stdout = "";
      stderr = "";
      engine({
        "GET /environments/prod": { ...created, executor },
        "GET /environments/prod/bindings": [],
        "PUT /environments/prod/bindings/warehouse": binding,
      });

      expect(await run("env", "bind", "warehouse", "--json", "--config", "{}")).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({ name: "warehouse" });

      if (executor === "hosted") expectNoSigningLine();
      else expect(stderr).toContain(REMOTE_UNSIGNED);
    }
  });

  it("declares a secret on the worker and shows placement, backend, and signing key", async () => {
    engine({
      "PUT /environments/prod/secrets/warehouse_password": {
        name: "warehouse_password",
        backend: "worker",
        version: null,
        rotated_at: null,
      },
      "GET /environments/prod": {
        id: "e1",
        name: "prod",
        kind: "persistent",
        storage_prefix: "out",
        strict: false,
        schedules_paused: false,
        executor: "remote",
        signature: "sig",
        signing_key: "ed25519:env",
        active_deployment_id: "d1",
        inserted_at: "2026-10-16T00:00:00Z",
      },
      "GET /environments/prod/bindings": [
        {
          name: "warehouse",
          config: { host: "warehouse.internal" },
          secret_refs: { password: "warehouse_password" },
          mode: "live",
          signature: "sig",
          signing_key: "ed25519:bind",
          updated_at: "2026-10-16T00:00:00Z",
        },
      ],
      "GET /environments/prod/secrets": [
        { name: "warehouse_password", backend: "worker", version: null, rotated_at: null },
      ],
      "GET /environments/prod/deployments?active=true": [
        {
          id: "d1",
          status: "ready",
          active: true,
          signing_key: "ed25519:deploy",
          validation: { errors: [], warnings: [] },
        },
      ],
    });

    expect(await run("env", "secret", "warehouse_password", "--on-worker")).toBe(0);
    expect(calls[0]?.body).toEqual({ on_worker: true });
    expect(stdout).toContain("declared on the worker");
    expect(stdout).not.toContain("version");

    stdout = "";
    expect(await run("env", "show")).toBe(0);
    expect(stdout).toContain("executor remote");
    expect(stdout).toContain("signed by ed25519:env");
    expect(stdout).toContain("signed by ed25519:deploy");
    expect(stdout).toContain("ed25519:bind");
    expect(stdout).toContain("worker");
    expect(stdout).toContain("on worker");
    expect(calls.some((call) => call.path === "/environments/prod/deployments?active=true")).toBe(
      true,
    );
  });

  it("refuses --on-worker together with a value", async () => {
    engine({});

    expect(await run("env", "secret", "warehouse_password", "--on-worker", "--value", "x")).toBe(2);
    expect(stderr).toContain("takes no value");
    expect(calls).toEqual([]);
  });
});

describe("unsigned deploy", () => {
  let fixture: string;

  beforeEach(async () => {
    fixture = await copyProjectFixture();
  });

  afterEach(async () => {
    await removeProjectFixture(fixture);
  });

  function deploy(): Promise<number> {
    return main([
      "deploy",
      "--dir",
      fixture,
      "--env",
      "prod",
      "--engine-url",
      "http://engine:4000",
    ]);
  }

  it("says the bundle is not signed when no key file is configured", async () => {
    let body: Record<string, unknown> | undefined;

    stubDeploy({
      onDeployment(parsed) {
        body = parsed;
      },
    });

    expect(await deploy()).toBe(0);
    expect(stderr).toContain("NOT SIGNED");
    expect(body).not.toHaveProperty("signature");
    expect(body).not.toHaveProperty("signing_key");
  });

  it("warns on deploy when the stored executor is not hosted", async () => {
    stubDeploy({ executor: "local" });

    expect(await deploy()).toBe(0);
    expect(stderr).toContain("NOT SIGNED");
    expect(stderr).not.toContain("does not check signatures");
  });

  it("prints nothing about signing on deploy when the executor is hosted", async () => {
    stubDeploy({ executor: "hosted" });

    expect(await deploy()).toBe(0);
    expectNoSigningLine();
    expect(stdout).not.toContain("does not check signatures");
    expect(stdout).not.toContain("NOT SIGNED");
  });

  it("prints NOT SIGNED when the stored placement is one this CLI does not know", async () => {
    stubDeploy({ executor: "edge" });

    expect(await deploy()).toBe(0);
    expect(stderr).toContain("NOT SIGNED");
    expect(stderr).not.toContain("does not check signatures");
  });
});

describe("puppi worker", () => {
  it("protects setup credentials, reuses the token and asks before moving hosted work", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    git("init", "-q");
    const input = vi.spyOn(process, "stdin", "get");
    const answer = (text: string) =>
      input.mockReturnValue(Readable.from([text]) as typeof process.stdin);
    const env = { name: "prod", executor: "hosted", storage_prefix: "puppi_prod_1234567890" };
    const routes = {
      "GET /environments/prod": env,
      "GET /environments/prod/bindings": [],
      "GET /environments/prod/secrets": [],
      "PUT /environments/prod/signature": env,
      "GET /workers": { workers: [] },
      "GET /worker-tokens": [],
      "POST /worker-tokens": { id: "t1", name: "west", token: "pwt_once" },
    };
    engine(routes);
    answer("y\ny\nwest\n");
    expect(await run("worker", "setup")).toBe(0);
    const key = await loadSigningKey(dir);
    if (!key) throw new Error("missing key");
    const folder = join(dir, "puppi-worker-west");
    const compose = await readFile(join(folder, "compose.yaml"), "utf8");
    expect(compose).toContain(key.id);
    expect(compose + stdout + stderr).not.toContain(key.material);
    expect(compose + stdout + stderr).not.toContain("pwt_once");
    expect((await stat(join(folder, "worker-token"))).mode & 0o777).toBe(0o600);
    git("add", ".");
    expect(git("ls-files")).not.toMatch(/worker-token|puppi-signing-key/);
    const signed = calls.find((c) => c.method === "PUT")?.body as object;
    engine({
      ...routes,
      "GET /environments/prod": { ...env, ...signed, active_deployment_id: "d1" },
      "GET /environments/prod/deployments?active=true": [
        { signature: "stored", signing_key: key.fingerprint },
      ],
      "GET /worker-tokens": [{ name: "west" }],
      "GET /workers": {
        workers: [
          { id: "west", residency: "strict", trusted_keys: [key.fingerprint], secrets: [] },
        ],
      },
      "POST /environments/prod/placement": { executor: "remote" },
    });
    answer("west\nn\n");
    expect(await run("worker", "setup")).toBe(0);
    expect(calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual(["/worker-tokens"]);
    answer("west\ny\n");
    expect(await run("worker", "setup")).toBe(0);
    expect(calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual([
      "/worker-tokens",
      "/environments/prod/placement",
    ]);

    await writeFile(join(dir, "next-key"), OTHER_SIGNING_KEY);
    calls.length = 0;
    answer("y\nwest\n");
    expect(await run("worker", "setup", "--signing-key", join(dir, "next-key"))).toBe(2);
    expect(stderr).toContain("Worker west already exists");
    expect(calls.filter((call) => call.method !== "GET")).toEqual([]);
    expect(await readFile(join(folder, "compose.yaml"), "utf8")).toBe(compose);
  });

  it("creates, lists and revokes tokens, and the token is not in the list", async () => {
    engine({
      "POST /worker-tokens": {
        id: "t1",
        name: "droplet-1",
        token: "pwt_once",
        last_used_at: null,
        inserted_at: null,
      },
      "GET /worker-tokens": [
        { id: "t1", name: "droplet-1", last_used_at: null, inserted_at: "2026-10-16T00:00:00Z" },
      ],
      "DELETE /worker-tokens/t1": { id: "t1" },
    });

    expect(await run("worker", "token", "create", "droplet-1")).toBe(0);
    expect(stdout.trim()).toBe("pwt_once");
    expect(stderr).toContain("shown once");
    expect(calls[0]?.body).toEqual({ name: "droplet-1" });

    stdout = "";
    expect(await run("worker", "token", "list")).toBe(0);
    expect(stdout).toContain("droplet-1");
    expect(stdout).not.toContain("pwt_once");

    expect(await run("worker", "token", "revoke", "t1")).toBe(0);
    expect(stdout).toContain("revoked t1");
  });

  it("prints last used with its zone, and --json keeps the full value", async () => {
    const lastUsedAt = "2026-10-16T00:00:00.654321Z";
    const insertedAt = "2026-10-19T18:30:00.654321+02:00";

    engine({
      "GET /worker-tokens": [
        { id: "t1", name: "droplet-1", last_used_at: lastUsedAt, inserted_at: insertedAt },
      ],
    });

    expect(await run("worker", "token", "list")).toBe(0);
    expect(stdout).toContain("2026-10-16T00:00:00Z");
    expect(stdout).not.toContain(lastUsedAt);

    stdout = "";
    expect(await run("worker", "token", "list", "--json")).toBe(0);

    const printed = JSON.parse(stdout) as { last_used_at: string; inserted_at: string }[];

    expect(printed[0]?.last_used_at).toBe(lastUsedAt);
    expect(printed[0]?.inserted_at).toBe(insertedAt);
  });

  it("shows slots, version, residency, the trusted key, and a missing secret", async () => {
    engine({
      "GET /environments/prod/secrets": [
        { name: "warehouse_password", backend: "worker", version: null, rotated_at: null },
        { name: "api_token", backend: "local", version: 1, rotated_at: null },
      ],
      "GET /workers": {
        queue_depth: 2,
        workers: [
          {
            id: "droplet-1",
            version: "0.4",
            residency: "strict",
            free_slots: 3,
            attempts: [],
            secrets: [],
            trusted_keys: ["b24c9f16c4d63525a874cf87f63011b1b88a7bf279a3b6f35726d62e75c890bc"],
          },
        ],
      },
    });

    expect(await run("worker", "list")).toBe(0);
    expect(stdout).toContain("queue depth 2");
    expect(stdout).toContain("droplet-1");
    expect(stdout).toContain("0.4");
    expect(stdout).toContain("strict");
    expect(stdout).toContain("b24c9f16c4d63525a874cf87f63011b1b88a7bf279a3b6f35726d62e75c890bc");
    expect(stdout).toContain("warehouse_password");
    expect(stdout).not.toContain("api_token");
  });

  it("is a usage error without a token name", async () => {
    engine({});

    expect(await run("worker", "token", "create")).toBe(2);
    expect(stderr).toContain("needs a name");
  });
});
