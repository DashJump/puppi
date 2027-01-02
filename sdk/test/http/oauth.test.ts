import { createVerify, generateKeyPairSync } from "node:crypto";
import { inspect } from "node:util";

import { describe, expect, it } from "vite-plus/test";

import {
  isTerminal,
  isTransient,
  JsonClient,
  signedJwt,
  storedRetryAfter,
  type TokenRequest,
} from "../../src/index.js";

const API = "https://api.example.test";
const TOKEN_URL = "https://login.example.test/token";
const SECRET = "client-secret-91c2";

interface Options {
  /** Each token answers this many API calls, and then gets a 401. */
  uses?: number;
  token?: (nth: number, form: URLSearchParams) => Response | undefined;
  refusal?: (bearer: string) => Response;
}

function vendor(options: Options = {}) {
  const calls: string[] = [];
  const inits: RequestInit[] = [];
  const left = new Map<string, number>();
  let issued = 0;

  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    await Promise.resolve();

    if (input === TOKEN_URL) {
      issued += 1;
      calls.push(`token ${issued}`);
      inits.push(init);

      const custom = options.token?.(issued, init.body as URLSearchParams);

      if (custom) return custom;

      left.set(`token-${issued}`, options.uses ?? Infinity);

      return Response.json({ access_token: `token-${issued}` });
    }

    const bearer = new Headers(init.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    const remaining = left.get(bearer) ?? 0;

    calls.push(`${init.method} ${bearer} ${remaining > 0 ? 200 : 401}`);

    if (remaining <= 0)
      return options.refusal?.(bearer) ?? new Response("expired", { status: 401 });

    left.set(bearer, remaining - 1);

    return Response.json({ ok: true });
  }) as typeof fetch;

  const token: TokenRequest = {
    url: TOKEN_URL,
    form: () => ({ grant_type: "client_credentials", client_secret: SECRET }),
  };

  return { calls, inits, client: new Probe(fetchImpl, token) };
}

class Probe extends JsonClient {
  constructor(fetchImpl: typeof fetch, token: TokenRequest) {
    super({}, { fetch: fetchImpl }, { api: "acme", baseUrl: API, token });
  }

  prove() {
    return this.checkGet("/rows", "client_id and client_secret");
  }

  one(method: "GET" | "POST" = "GET") {
    return this.send("/rows", { method });
  }
}

/** The connection drops inside this response, with the error code undici sets. */
function dropped(): Response {
  return new Response(
    new ReadableStream({
      start: (controller) =>
        controller.error(Object.assign(new Error("terminated"), { code: "UND_ERR_SOCKET" })),
    }),
  );
}

async function thrown(promise: Promise<unknown>): Promise<Error> {
  return promise.then(
    () => Promise.reject(new Error("did not throw")),
    (error: unknown) => error as Error,
  );
}

describe("an oauth client", () => {
  it("renews an expired token and repeats the refused call", async () => {
    const { calls, client } = vendor({ uses: 2 });

    for (let i = 0; i < 3; i += 1) await client.one();

    expect(calls).toEqual([
      "token 1",
      "GET token-1 200",
      "GET token-1 200",
      "GET token-1 401",
      "token 2",
      "GET token-2 200",
    ]);
  });

  it("repeats a refused POST once", async () => {
    const { calls, client } = vendor({ uses: 1 });

    await client.one("POST");
    await client.one("POST");

    expect(calls.slice(2)).toEqual(["POST token-1 401", "token 2", "POST token-2 200"]);
  });

  it("shares one exchange between concurrent calls, at the start and on expiry", async () => {
    const { calls, client } = vendor({ uses: 3 });

    await Promise.all([client.one(), client.one(), client.one()]);
    await Promise.all([client.one(), client.one(), client.one()]);

    expect(calls.filter((call) => call.startsWith("token"))).toEqual(["token 1", "token 2"]);
  });

  it("stops after one renewal when the new token is refused too", async () => {
    const { calls, client } = vendor({ uses: 0 });
    const error = await thrown(client.one());

    expect(error).toMatchObject({ status: 401 });
    expect(calls).toEqual(["token 1", "GET token-1 401", "token 2", "GET token-2 401"]);

    await thrown(client.one());

    expect(calls.slice(4, 6)).toEqual(["token 3", "GET token-3 401"]);
  });

  it("does not cache a failed exchange", async () => {
    const { client } = vendor({
      token: (nth) =>
        nth === 1 ? Response.json({ error: "invalid_client" }, { status: 400 }) : undefined,
    });

    await thrown(client.one());

    await expect(client.one()).resolves.toMatchObject({ data: { ok: true } });
  });

  it("is terminal when the grant is refused, and names only the OAuth code", async () => {
    const { client, calls } = vendor({
      token: (_nth, form) =>
        Response.json(
          { error: "invalid_grant", error_description: `no such ${form.get("client_secret")}` },
          { status: 400 },
        ),
    });
    const error = await thrown(client.one());

    expect(error.message).toBe(`acme token endpoint answered 400  for ${TOKEN_URL}: invalid_grant`);
    expect(calls).toEqual(["token 1"]);
  });

  it("is terminal on every refusal, so a checkpoint does not make a 401 retryable", async () => {
    for (const status of [400, 401, 403]) {
      const { client } = vendor({ token: () => new Response("", { status }) });

      expect(isTerminal(await thrown(client.one()))).toBe(true);
    }
  });

  it("is transient when the connection drops inside the token or the API body", async () => {
    for (const options of [{ token: dropped }, { uses: 0, refusal: dropped }]) {
      expect(isTransient(await thrown(vendor(options).client.one()))).toBe(true);
    }
  });

  it("does not print a submitted credential even when it looks like an OAuth code", async () => {
    const token = { url: TOKEN_URL, form: () => ({ client_secret: "secretvalue" }) };
    for (const error of ["secretvalue", "bad_secretvalue", "bad secretvalue"]) {
      const client = new Probe(async () => Response.json({ error }, { status: 400 }), token);

      expect(await client.prove()).toMatchObject({ ok: false, reason: "authentication" });
      expect(inspect(await thrown(client.one()))).not.toContain("secretvalue");
    }
  });

  it("reports a refused exchange from check as authentication, naming the secret fields", async () => {
    for (const status of [400, 401, 403]) {
      const { client } = vendor({
        token: () => Response.json({ error: "invalid_client" }, { status }),
      });

      expect(await client.prove()).toEqual({
        ok: false,
        reason: "authentication",
        message: expect.stringMatching(/invalid_client \(check client_id and client_secret\)$/),
      });
    }
  });

  it("throws from check when the token endpoint is missing", async () => {
    const { client } = vendor({ token: () => new Response("", { status: 404 }) });

    expect(await thrown(client.prove())).toMatchObject({ status: 404 });
  });

  it("does not quote a token that cannot be a header", async () => {
    const { client, calls } = vendor({
      token: () => Response.json({ access_token: "leaky\ntoken" }),
    });

    expect((await thrown(client.one())).message).toBe(
      "acme token endpoint returned no usable access_token",
    );
    expect(calls).toEqual(["token 1"]);
  });

  it("waits out a rate-limited token endpoint and keeps a long Retry-After", async () => {
    const { client } = vendor({
      token: () => new Response("", { status: 429, headers: { "retry-after": "120" } }),
    });

    expect(storedRetryAfter(await thrown(client.one()))).toBe(120_000);
  });

  it("masks the access token when the API quotes it, also across the 200-character cut", async () => {
    for (const pad of [0, 195]) {
      const { client } = vendor({
        uses: 0,
        refusal: (bearer) => new Response(`${"x".repeat(pad)}${bearer}`, { status: 401 }),
      });
      const { message } = await thrown(client.one());

      expect(message).toContain("x".repeat(pad));
      expect(message).not.toContain("token-2");
      expect(message).not.toMatch(/toke/);
    }
  });

  it("masks the access token in a reason phrase and in a body that is not JSON", async () => {
    for (const refusal of [
      (bearer: string) => new Response("", { status: 403, statusText: bearer }),
      (bearer: string) => new Response(bearer),
    ]) {
      const error = await thrown(vendor({ uses: 0, refusal }).client.one());

      expect(inspect(error)).not.toContain("token-1");
    }
  });

  it("does not print the reason phrase of the token endpoint", async () => {
    const { client } = vendor({
      token: () => new Response("", { status: 400, statusText: SECRET }),
    });

    expect(inspect(await thrown(client.one()))).not.toContain(SECRET);
  });

  it("posts the form in the body and refuses a redirect", async () => {
    const { client, inits } = vendor();

    await client.one();

    expect(inits[0]).toMatchObject({ method: "POST", redirect: "error" });
    expect(new URLSearchParams(inits[0]?.body as URLSearchParams).toString()).toBe(
      `grant_type=client_credentials&client_secret=${SECRET}`,
    );
  });
});

describe("signedJwt", () => {
  it("verifies against the public key and expires within an hour", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" });
    const jwt = await signedJwt(pem, { iss: "ä", aud: "b" }, "k1");
    const [head = "", body = "", signature = ""] = jwt.split(".");
    const claims = JSON.parse(Buffer.from(body, "base64url").toString()) as Record<string, number>;

    expect(JSON.parse(Buffer.from(head, "base64url").toString())).toEqual({
      alg: "RS256",
      typ: "JWT",
      kid: "k1",
    });
    expect(
      createVerify("RSA-SHA256")
        .update(`${head}.${body}`)
        .verify(publicKey, signature, "base64url"),
    ).toBe(true);
    expect(jwt).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(claims).toMatchObject({ iss: "ä", aud: "b" });
    expect(Math.abs((claims["iat"] ?? 0) - Date.now() / 1000)).toBeLessThan(5);
    expect((claims["exp"] ?? 0) - (claims["iat"] ?? 0)).toBeGreaterThan(0);
    expect((claims["exp"] ?? 0) - (claims["iat"] ?? 0)).toBeLessThanOrEqual(3600);
  });

  it("does not quote a key it cannot read", async () => {
    for (const key of ["", "not a key", "bm90IGEga2V5", "-----BEGIN PRIVATE KEY-----\\nbm90"]) {
      const error = await thrown(signedJwt(key, {}));

      if (key) expect(inspect(error)).not.toContain(key);
    }
  });
});
