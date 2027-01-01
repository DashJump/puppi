import { createSign } from "node:crypto";

/** The assertion is used once, at once. Google accepts at most one hour. */
const LIFETIME_S = 300;

/**
 * An RS256 JWT for the RFC 7523 `assertion` form field, valid for five
 * minutes. `privateKey` is PEM. The thrown error does not carry the key.
 */
export function signedJwt(
  privateKey: string,
  claims: Readonly<Record<string, string>>,
  keyId?: string,
): string {
  const iat = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT", ...(keyId ? { kid: keyId } : {}) };
  const unsigned = `${encode(header)}.${encode({ ...claims, iat, exp: iat + LIFETIME_S })}`;

  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(privateKey, "base64url")}`;
}

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}
