/** The client sends an assertion right after signing it. Google accepts at most one hour. */
const LIFETIME_S = 300;

/**
 * Signs an RS256 JWT for the RFC 7523 `assertion` form field, valid for five
 * minutes. `privateKey` is a PKCS#8 PEM, which starts `BEGIN PRIVATE KEY`.
 * A key it cannot read throws an error that does not quote the key.
 */
export async function signedJwt(
  privateKey: string,
  claims: Readonly<Record<string, string>>,
  keyId?: string,
): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT", ...(keyId ? { kid: keyId } : {}) };
  const unsigned = `${encode(header)}.${encode({ ...claims, iat, exp: iat + LIFETIME_S })}`;
  const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("pkcs8", der(privateKey), algorithm, false, ["sign"]);
  const signature = await crypto.subtle.sign(
    algorithm.name,
    key,
    new TextEncoder().encode(unsigned),
  );

  return `${unsigned}.${base64url(new Uint8Array(signature))}`;
}

function der(pem: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(pem.replace(/-----[^-]+-----/g, "")), (char) => char.charCodeAt(0));
}

function encode(value: unknown): string {
  return base64url(new TextEncoder().encode(JSON.stringify(value)));
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}
