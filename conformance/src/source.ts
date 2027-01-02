/**
 * Checks an HTTP source against a fake `fetch` and its pinned `openapi.json`.
 *
 * Page walks and a 200 body that means failure are the connector's own test.
 * This suite cannot know what those look like.
 */

import { readFileSync } from "node:fs";

import { classifyOperations, secretFieldsFor, type Operation } from "@puppi/sdk";

import { type ConformanceCheck, equal, message, run } from "./report.js";

/**
 * The catalog module contract. The default export is the `defineConnector`
 * definition. `Client` implements `Source`: `close()` and `check()` are
 * required. `defineConfig` and `puppi build` read that default export.
 */
export interface SourceConnector {
  default: {
    type: string;
    docs: string;
    configSchema: Readonly<Record<string, string>>;
    secretFields: readonly string[];
    auth: {
      scheme: string;
      secret?: string;
      header?: string;
      parameter?: string;
      username?: string;
      usernameSuffix?: string;
    };
    apiVersions: readonly string[];
    defaultApiVersion: string;
    defaultBaseUrl?: string;
  };
  Client: new (
    config: Record<string, unknown>,
    secrets: Record<string, string>,
    options: { fetch: typeof fetch },
  ) => {
    close(): Promise<void>;
    check(): Promise<unknown>;
  };
}

/** The definition plus `Client`, which is how the rest of the suite addresses it. */
type CatalogSource = SourceConnector["default"] & Pick<SourceConnector, "Client">;

export interface SourceConformanceOptions {
  connector: SourceConnector;
  /** `src/operations.ts`, which has to be what generate writes from the spec. */
  operations: Record<string, Operation>;
  /** The package directory, holding `package.json` and `openapi.json`. */
  root: URL;
  /** Binding config the client is built with; point `base_url` at a fake host. */
  config: Record<string, unknown>;
  /** These values replace the stand-in secret in fields the client parses, such as a JSON key file. */
  secrets?: Record<string, string>;
}

/** Stands in for the credential, so the suite can look for it where it must not be. */
const SECRET = "conformance-secret-7f3a";

/** Stand-in username for basic auth. Distinct from `SECRET`, so a swapped pair fails. */
const BASIC_USER = "conformance-user@example.test";

/** `auth` does not name the secrets of these schemes, so the suite reads `secretFields` instead. */
function listsOwnSecrets(scheme: string): boolean {
  return scheme === "client" || scheme === "oauth";
}

interface Walkable {
  check(): Promise<{ ok: boolean; reason?: string; message?: string }>;
  close?(): Promise<void>;
}

interface Reply {
  body: unknown;
  status?: number;
  statusText?: string;
  headers?: Record<string, string>;
}

export async function runSourceConformance(
  options: SourceConformanceOptions,
): Promise<ConformanceCheck[]> {
  const source = new Source(options);
  const connector = source.connector;
  const checks: ConformanceCheck[] = [];

  checks.push(
    await run("the module exports the source interface", async () => {
      assertSourceExports(options.connector);
    }),
  );
  checks.push(
    await run(`the package is @puppi/adapter-${connector.type}`, async () => {
      equal(source.packageName, `@puppi/adapter-${connector.type}`, "package.json name");
    }),
  );
  if (connector.auth.scheme === "oauth") {
    checks.push(
      await run("secretFields names a secret to exchange", async () => {
        if (!connector.secretFields?.length) throw new Error("secretFields is empty");
      }),
    );
  } else if (connector.auth.scheme !== "client") {
    checks.push(
      await run("secretFields names what auth reads", async () => {
        equal(
          connector.secretFields,
          secretFieldsFor(connector.auth, connector.configSchema),
          "secretFields",
        );
      }),
    );
  }
  checks.push(
    await run("the default API version is listed, and any other fails construction", () =>
      apiVersions(source),
    ),
  );
  checks.push(
    await run(
      "a non-default API version is a path segment or header value, and the default is not",
      () => versionedRequest(source),
    ),
  );
  checks.push(
    await run("operations.ts is what generate writes from openapi.json", async () => {
      equal(options.operations, classifyOperations(source.spec), "operations.ts has drifted");
    }),
  );

  const credentialChecks: [string, (source: Source) => Promise<void>][] = [
    ["check passes on a 200 from its operation", checkPasses],
    [
      connector.auth.scheme === "client"
        ? "client credentials stay out of the URL"
        : connector.auth.scheme === "api_key_query"
          ? "the credential appears only in the declared query parameter"
          : "the credential is a header from the secrets argument, never the URL",
      credential,
    ],
    ["every request carries a user agent", userAgent],
    ["check reports 401 as authentication and 403 as authorization", checkRefusals],
    ["check throws on a 429 and a 503, naming the status, not the secret", checkThrows],
  ];

  if (connector.auth.scheme === "oauth") {
    credentialChecks.push([
      "check reports a refused token exchange as authentication",
      checkTokenRefusal,
    ]);
  }

  for (const [name, body] of credentialChecks) {
    checks.push(await runCredential(connector, name, () => body(source)));
  }

  return checks;
}

/** The package under test: its files, and a client wired to a fake server. */
class Source {
  readonly connector: CatalogSource;
  readonly operations: Record<string, Operation>;
  readonly spec: Parameters<typeof classifyOperations>[0];
  readonly packageName: string;
  private readonly config: Record<string, unknown>;
  private readonly secrets: Record<string, string>;

  constructor(options: SourceConformanceOptions) {
    this.connector = { ...options.connector.default, Client: options.connector.Client };
    this.operations = options.operations;
    this.config = options.config;
    this.secrets = options.secrets ?? {};
    this.spec = readJson(new URL("openapi.json", options.root)) as Parameters<
      typeof classifyOperations
    >[0];
    this.packageName = String(
      (readJson(new URL("package.json", options.root)) as { name?: unknown }).name,
    );
  }

  client(server: Server, config: Record<string, unknown> = {}): Walkable {
    const binding = this.binding(config);

    return new this.connector.Client(binding.config, binding.secrets, {
      fetch: server.fetch,
    }) as Walkable;
  }

  /**
   * Config and secrets passed to the client. A basic username in
   * `configSchema` is config. Any other username is a secret: a second
   * secret when a password is named, and the only secret when it is not.
   */
  binding(config: Record<string, unknown> = {}): {
    config: Record<string, unknown>;
    secrets: Record<string, string>;
  } {
    const auth = this.connector.auth;
    const merged = { ...this.config, ...config };
    const secrets: Record<string, string> = {};

    if (auth.secret) secrets[auth.secret] = SECRET;
    if (listsOwnSecrets(auth.scheme)) {
      for (const field of this.connector.secretFields) {
        secrets[field] = this.secrets[field] ?? `${SECRET}-${field}`;
      }
    }

    if (auth.scheme !== "basic" || !auth.username) return { config: merged, secrets };

    if (auth.username in this.connector.configSchema) {
      const given = merged[auth.username];
      const username = typeof given === "string" && given !== "" ? given : BASIC_USER;

      return { config: { ...merged, [auth.username]: username }, secrets };
    }

    const username = auth.secret ? BASIC_USER : SECRET;

    return { config: merged, secrets: { ...secrets, [auth.username]: username } };
  }

  /**
   * The operation `check()` requested. The suite does not read a CHECK
   * export: the client has to call a path the operation table contains.
   */
  checkOperation(url: string): Operation {
    const path = new URL(url).pathname;
    const operation = Object.values(this.operations).find((candidate) =>
      new RegExp(`${candidate.path.replace(/\{[^}]+}/g, "[^/]+")}$`).test(path),
    );

    if (!operation) throw new Error(`check requested ${path}, which operations.ts does not have`);

    return operation;
  }
}

/** Answers each request with the next queued reply, and records what was asked. */
class Server {
  readonly calls: { url: string; headers: Headers }[] = [];
  readonly tokenUrls: string[] = [];
  tokenReply: Reply = { body: { access_token: SECRET } };
  private readonly replies: (Reply | ((url: string) => Reply))[];

  constructor(...replies: (Reply | ((url: string) => Reply))[]) {
    this.replies = replies;
  }

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);

    // Only a token exchange sends a form, so this request is not an API call to record.
    if (init?.body instanceof URLSearchParams) {
      this.tokenUrls.push(url);

      // Every grant sends a field, so an empty form cannot carry a credential.
      if (init.body.size === 0) return replyResponse({ body: {}, status: 400 });

      return replyResponse(this.tokenReply);
    }

    this.calls.push({ url, headers: new Headers(init?.headers) });

    return replyResponse(this.reply(url));
  }) as typeof fetch;

  /** A lone function answers every request, so a 429 can be retried. */
  private reply(url: string): Reply | undefined {
    const only = this.replies.length === 1 ? this.replies[0] : undefined;

    if (typeof only === "function") return only(url);

    const next = this.replies.shift();

    return typeof next === "function" ? next(url) : next;
  }
}

/**
 * A non-default `api_version` has to appear as its own path segment or as
 * a whole header value on the first request from `check()`, and the default
 * version must not. That request is the sample, not a call through the
 * operation table. The operation path can still contain the default,
 * because the client replaces that prefix before it sends. Segment
 * equality, so `v1` does not match `v10`. One listed version has no other
 * request to make.
 */
async function versionedRequest(source: Source): Promise<void> {
  const { apiVersions: versions, defaultApiVersion: fallback } = source.connector;

  for (const version of versions) {
    if (version === fallback) continue;

    const server = new Server(() => ({ body: {} }));
    const client = source.client(server, { api_version: version });

    try {
      await client.check();
    } catch (error: unknown) {
      if (server.calls.length === 0) throw error;
    }

    const call = server.calls[0];

    if (!call) throw new Error(`api_version ${JSON.stringify(version)} made no request`);

    if (!carries(call.url, call.headers, version) || carries(call.url, call.headers, fallback)) {
      const path = new URL(call.url).pathname;
      const names = [headerCarrying(call.headers, version), headerCarrying(call.headers, fallback)]
        .filter((name): name is string => name !== undefined)
        .join(", ");
      const via = names === "" ? "" : ` via ${names}`;

      throw new Error(
        `api_version ${JSON.stringify(version)} requested ${path}${via}; that request must carry ${JSON.stringify(version)} as a path segment or header value, and must not carry defaultApiVersion ${JSON.stringify(fallback)}`,
      );
    }
  }
}

/** `version` is a path segment or a whole header value. `v1` does not match `v10`. */
function carries(url: string, headers: Headers, version: string): boolean {
  const segments = new Set(new URL(url).pathname.split("/").filter((segment) => segment !== ""));

  if (segments.has(version)) return true;

  for (const value of headers.values()) {
    if (value === version) return true;
  }

  return false;
}

function headerCarrying(headers: Headers, version: string): string | undefined {
  for (const [name, value] of headers) {
    if (value === version) return name;
  }

  return undefined;
}

async function apiVersions(source: Source): Promise<void> {
  const { apiVersions: versions, defaultApiVersion: fallback } = source.connector;

  if (!versions.includes(fallback)) {
    throw new Error(`defaultApiVersion ${JSON.stringify(fallback)} is not in apiVersions`);
  }

  try {
    source.client(new Server(), { api_version: "conformance-unlisted" });
  } catch {
    return;
  }

  throw new Error("an api_version the package does not list built a client");
}

async function checkPasses(source: Source): Promise<void> {
  const server = new Server({ body: {} });

  equal(await source.client(server).check(), { ok: true }, "check on a 200");
  equal(server.calls.length, 1, "check requests");
  source.checkOperation(server.calls[0]!.url);
}

async function credential(source: Source): Promise<void> {
  const server = new Server({ body: {} });

  await source.client(server).check();

  const call = server.calls[0];

  if (!call) throw new Error("check made no request");

  source.checkOperation(call.url);
  const auth = source.connector.auth;
  if (auth.scheme === "api_key_query") {
    const url = new URL(call.url);
    const parameter = auth.parameter ?? "";
    const values = url.searchParams.getAll(parameter);
    if (values.length !== 1 || values[0] !== SECRET) {
      throw new Error(`expected the secret once in query parameter ${parameter}`);
    }
    url.searchParams.delete(parameter);
    assertSecretNotInUrl(url.href, source);
    for (const value of call.headers.values()) {
      if (value.includes(SECRET)) throw new Error("the query secret is also in a header");
    }
    return;
  }
  for (const url of [call.url, ...server.tokenUrls]) assertSecretNotInUrl(url, source);
  if (auth.scheme !== "client") assertSchemeHeader(call.headers, source);
}

/** The secret value, and a secret username, stay out of the URL. The Basic encoding does too. */
function assertSecretNotInUrl(url: string, source: Source): void {
  const auth = source.connector.auth;
  const forbidden = [SECRET, ...Object.values(source.binding().secrets)].flatMap((value) => [
    value,
    encodeURIComponent(value),
  ]);

  if (auth.scheme === "basic") {
    const password = auth.secret ? SECRET : "";

    forbidden.push(btoa(`${basicUsername(source)}:${password}`));

    if (auth.secret && auth.username && !(auth.username in source.connector.configSchema)) {
      forbidden.push(BASIC_USER);
    }
  }

  // `URLSearchParams` writes a space as `+`, so the decoded query is searched too.
  const places = [url, ...[...new URL(url).searchParams].flat()];

  for (const value of forbidden) {
    if (value !== "" && places.some((place) => place.includes(value))) {
      throw new Error("the secret is in the URL");
    }
  }
}

/**
 * The header value the scheme requires. Bearer is `Authorization: Bearer`
 * and the secret. An API key header is that header set to the secret.
 * Basic is `Authorization: Basic` of `username:secret`, or `username:` when
 * basic names no password. `usernameSuffix` is appended when the username
 * does not already end with it.
 */
function assertSchemeHeader(headers: Headers, source: Source): void {
  const auth = source.connector.auth;

  switch (auth.scheme) {
    case "bearer":
    case "oauth":
      expectHeader(headers, "authorization", `Bearer ${SECRET}`);
      return;
    case "api_key_header":
      expectHeader(headers, auth.header ?? "", SECRET);
      return;
    case "basic":
      expectHeader(
        headers,
        "authorization",
        `Basic ${btoa(`${basicUsername(source)}:${auth.secret ? SECRET : ""}`)}`,
      );
      return;
    default:
      throw new Error(`scheme ${auth.scheme} has no credential check`);
  }
}

function expectHeader(headers: Headers, name: string, expected: string): void {
  const value = headers.get(name);

  if (value !== expected) {
    throw new Error(`${name} is ${JSON.stringify(value)}, not ${JSON.stringify(expected)}`);
  }
}

/** The username the client must send: the field the suite supplied, plus any suffix. */
function basicUsername(source: Source): string {
  const auth = source.connector.auth;
  const binding = source.binding();
  const field = auth.username ?? "";
  const supplied =
    field in source.connector.configSchema ? binding.config[field] : binding.secrets[field];
  const username = typeof supplied === "string" ? supplied : "";
  const suffix = auth.usernameSuffix ?? "";

  if (username === "" || suffix === "" || username.endsWith(suffix)) return username;

  return `${username}${suffix}`;
}

async function runCredential(
  connector: CatalogSource,
  name: string,
  body: () => Promise<void>,
): Promise<ConformanceCheck> {
  const fields = listsOwnSecrets(connector.auth.scheme)
    ? connector.secretFields
    : secretFieldsFor(connector.auth, connector.configSchema);
  if (!fields?.length) {
    return skipped(name, "no auth secret");
  }
  return run(name, body);
}

async function userAgent(source: Source): Promise<void> {
  const server = new Server({ body: {} });

  await source.client(server).check();

  const call = server.calls[0];

  if (!call) throw new Error("check made no request");

  source.checkOperation(call.url);

  if (!call.headers.get("user-agent")) throw new Error("no user-agent header");
}

async function checkRefusals(source: Source): Promise<void> {
  const named = source.connector.auth;
  const fields = listsOwnSecrets(named.scheme)
    ? source.connector.secretFields
    : [named.secret ?? named.username];

  for (const [status, reason] of [
    [401, "authentication"],
    [403, "authorization"],
  ] as const) {
    const result = await source.client(new Server(() => ({ body: "nope", status }))).check();

    equal({ ok: result.ok, reason: result.reason }, { ok: false, reason }, `check on a ${status}`);

    if (!fields.some((field) => field && result.message?.includes(field))) {
      throw new Error(
        `the ${status} message does not name ${fields.join(" or ")}: ${result.message}`,
      );
    }
    if (JSON.stringify(result).includes(SECRET)) {
      throw new Error(`the ${status} result contains the secret`);
    }
  }
}

async function checkTokenRefusal(source: Source): Promise<void> {
  const server = new Server({ body: {} });
  server.tokenReply = { body: { error: "invalid_client", error_description: SECRET }, status: 400 };

  const result = await source.client(server).check();

  equal(
    { ok: result.ok, reason: result.reason },
    { ok: false, reason: "authentication" },
    "check on a refused exchange",
  );
  if (JSON.stringify(result).includes(SECRET)) {
    throw new Error("the refused exchange result contains the secret");
  }
}

async function checkThrows(source: Source): Promise<void> {
  // A 429 from this server carries Retry-After: 0, so the client retries at once.
  await expectStatus(
    source,
    429,
    (calls) => {
      if (calls < 2) {
        throw new Error(
          `check should send at least 2 requests for a 429 (the first try plus a wait), but sent ${calls}`,
        );
      }
    },
    { "retry-after": "0" },
  );
  await expectStatus(source, 503, (calls) => {
    if (calls !== 3) {
      throw new Error(
        `check should send 3 requests for a 503 (the first try plus 2 retries), but sent ${calls}`,
      );
    }
  });
}

async function expectStatus(
  source: Source,
  status: number,
  assertCalls: (calls: number) => void,
  headers?: Record<string, string>,
): Promise<void> {
  const server = new Server(() => ({ body: "busy", status, headers }));
  const thrown = await thrownBy(source, server);

  if (!message(thrown).includes(String(status))) {
    throw new Error(
      `check should name status ${status} in the error, but said: ${message(thrown)}`,
    );
  }
  if (message(thrown).includes(SECRET)) {
    throw new Error(`check should leave the secret out of the ${status} error`);
  }

  assertCalls(server.calls.length);
}

async function thrownBy(source: Source, server: Server): Promise<unknown> {
  try {
    await source.client(server).check();
  } catch (error: unknown) {
    return error;
  }

  throw new Error("check did not throw");
}

function replyResponse(reply: Reply | undefined): Response {
  if (!reply) return new Response("the conformance suite queued no reply", { status: 404 });

  return new Response(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body), {
    status: reply.status ?? 200,
    statusText: reply.statusText ?? "",
    headers: reply.headers,
  });
}

const SCHEMES = [
  "none",
  "client",
  "oauth",
  "bearer",
  "api_key_header",
  "api_key_query",
  "basic",
] as const;
const CONFIG_VALUES = ["string", "integer", "boolean", "json"] as const;

/**
 * The default export and `Client`. A package can typecheck its own helpers
 * and still not be something `defineConfig` can register. Read as `unknown`
 * so a cast at the call site does not skip the check.
 */
function assertSourceExports(connector: SourceConnector): void {
  const exported = connector as unknown as Record<string, unknown>;
  const definition = exported["default"];

  if (!isRecord(definition)) throw new Error("default is not the connector definition");

  assertText(definition["type"], "type is not a connection type name");
  assertDocs(definition["docs"]);
  assertAuth(definition["auth"]);
  assertConfigSchema(definition["configSchema"]);
  assertSecretFields(definition["secretFields"]);
  assertVersions(definition["apiVersions"], definition["defaultApiVersion"]);
  assertBaseUrl(definition["defaultBaseUrl"]);
  assertClient(exported["Client"]);
}

function assertDocs(docs: unknown): void {
  if (typeof docs !== "string" || !docs.startsWith("https://")) {
    throw new Error("docs is not an https URL");
  }
}

function assertVersions(versions: unknown, fallback: unknown): void {
  if (!isStringList(versions) || versions.length === 0) {
    throw new Error("apiVersions is not a list of versions");
  }

  if (typeof fallback !== "string" || fallback === "") {
    throw new Error("defaultApiVersion is not a version");
  }
}

function assertBaseUrl(baseUrl: unknown): void {
  if (baseUrl !== undefined && typeof baseUrl !== "string") {
    throw new Error("defaultBaseUrl is not a string");
  }
}

function assertClient(Client: unknown): void {
  if (typeof Client !== "function") throw new Error("Client is not a constructor");

  if (!hasMethod(Client, "close") || !hasMethod(Client, "check")) {
    throw new Error("Client does not implement Source: close() and check() are required");
  }
}

function assertAuth(auth: unknown): void {
  if (!isRecord(auth) || !isScheme(auth["scheme"])) {
    throw new Error(
      `auth.scheme ${JSON.stringify(isRecord(auth) ? auth["scheme"] : auth)} is not a catalog scheme`,
    );
  }

  if (["none", "client", "oauth"].includes(auth["scheme"])) return;

  if (auth["scheme"] !== "basic" || auth["secret"] !== undefined) {
    assertText(auth["secret"], "auth.secret is missing");
  }
  assertSchemeDetail(auth, "api_key_header", "header");
  assertSchemeDetail(auth, "api_key_query", "parameter");
  assertSchemeDetail(auth, "basic", "username");
}

function assertSchemeDetail(auth: Record<string, unknown>, scheme: string, field: string): void {
  if (auth["scheme"] !== scheme) return;

  assertText(auth[field], `auth.${field} is missing`);
}

function assertConfigSchema(schema: unknown): void {
  if (!isStringRecord(schema)) throw new Error("configSchema is not an object");

  for (const [key, value] of Object.entries(schema)) {
    if (!(CONFIG_VALUES as readonly string[]).includes(value)) {
      throw new Error(
        `configSchema.${key} is ${JSON.stringify(value)}, not ${CONFIG_VALUES.join(" | ")}`,
      );
    }
  }
}

function assertText(value: unknown, why: string): void {
  if (typeof value !== "string" || value === "") throw new Error(why);
}

function assertSecretFields(value: unknown): void {
  if (!isStringList(value) || value.some((field) => !field.trim())) {
    throw new Error("secretFields is not a list of names");
  }
  if (new Set(value).size !== value.length)
    throw new Error("secretFields contains duplicate names");
}

function isScheme(value: unknown): value is (typeof SCHEMES)[number] {
  return typeof value === "string" && (SCHEMES as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((item) => typeof item === "string");
}

function isStringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * `Source` methods are prototype methods (`JsonClient` supplies `close`) or
 * instance fields (`check = () => ...`). A constructor that throws never
 * built an instance, so only the prototype result counts.
 */
function hasMethod(ctor: unknown, name: string): boolean {
  if (typeof ctor !== "function") return false;

  let onPrototype = false;
  let current: object | null = ctor.prototype as object | null;

  while (current && current !== Object.prototype) {
    if (typeof (current as Record<string, unknown>)[name] === "function") {
      onPrototype = true;
      break;
    }

    current = Object.getPrototypeOf(current) as object | null;
  }

  try {
    const instance: unknown = new (ctor as new (...args: unknown[]) => unknown)({}, {}, {});

    return onPrototype || functionField(instance, name);
  } catch {
    return onPrototype;
  }
}

function functionField(instance: unknown, name: string): boolean {
  return (
    typeof instance === "object" &&
    instance !== null &&
    typeof (instance as Record<string, unknown>)[name] === "function"
  );
}

function skipped(name: string, detail: string): ConformanceCheck {
  return { name, status: "skipped", detail };
}

function readJson(url: URL): unknown {
  return JSON.parse(readFileSync(url, "utf8"));
}
