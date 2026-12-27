/** The CLI signs locally and sends the engine only the signature and public key fingerprint. */

import { spawnSync } from "node:child_process";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";
import {
  appendFile,
  lstat,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

import { signingPayload, type SigningSubject } from "@puppi/sdk";

import { type Args, flag, has, UsageError } from "./args.js";
import { type Command, type Outcome, done, helpBlock } from "./command.js";
import { err, out } from "./print.js";

const UNSIGNED_WARNING =
  "NOT SIGNED. A worker with trusted keys will refuse this. " +
  "Set --signing-key, PUPPI_SIGNING_KEY_FILE, or puppi-signing-key.";

const REMOTE_UNSIGNED =
  "A remote worker with trusted keys will refuse this unsigned row until you set --signing-key, PUPPI_SIGNING_KEY_FILE, or puppi-signing-key.";

export function warnUnsigned(executor?: string): void {
  if (executor === "hosted") return;

  err(executor === "remote" ? REMOTE_UNSIGNED : UNSIGNED_WARNING);
}

export const SIGNING_KEY_FILE = "puppi-signing-key";

// Node expects DER headers, but the CLI encodes only the raw seed and public key.
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export interface SigningKey {
  /** The worker trusts the public key in `ed25519:<base64>` format. */
  id: string;
  /** The worker reports the SHA-256 digest of the raw public key in hex. */
  fingerprint: string;
  /** The private seed uses the same text format as the public key. Never print it. */
  material: string;
  privateKey: KeyObject;
}

export interface Signature {
  signature: string;
  signing_key: string;
}

function createSigningKey(): SigningKey {
  const { privateKey } = generateKeyPairSync("ed25519");
  const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" });

  return keyFromSeed(Buffer.from(pkcs8).subarray(pkcs8.length - 32));
}

export function signSubject(subject: SigningSubject, key: SigningKey): Signature {
  return {
    signature: sign(null, Buffer.from(signingPayload(subject)), key.privateKey).toString("base64"),
    signing_key: key.fingerprint,
  };
}

export function resolveSigningKeyPath(dir: string, explicitPath?: string): string {
  return resolve(
    explicitPath ?? (process.env["PUPPI_SIGNING_KEY_FILE"]?.trim() || join(dir, SIGNING_KEY_FILE)),
  );
}

/** Only a missing default file means the user hasn't configured a key. */
export async function loadSigningKey(
  dir: string,
  explicitPath?: string,
): Promise<SigningKey | undefined> {
  const path = resolveSigningKeyPath(dir, explicitPath);
  const optional = explicitPath === undefined && !process.env["PUPPI_SIGNING_KEY_FILE"]?.trim();

  try {
    return parseSigningKey(await readFile(path, "utf8"), path);
  } catch (error: unknown) {
    if (optional && isMissing(error)) return undefined;

    if (isMissing(error)) throw new UsageError(`no signing key at ${path}`);

    throw error;
  }
}

interface KeysResult {
  public_key: string;
  fingerprint: string;
  path: string;
}

async function keysCommand(args: Args, dir: string): Promise<Outcome<KeysResult>> {
  const [subcommand] = args.positional;

  if (args.positional.length !== 1 || (subcommand !== "create" && subcommand !== "show")) {
    throw new UsageError("puppi keys: expected create or show");
  }
  const create = subcommand === "create";
  if (has(args, "out") && !flag(args, "out")) throw new UsageError("--out needs a file");
  if (create ? has(args, "signing-key") : has(args, "out") || has(args, "force")) {
    throw new UsageError("Use --out and --force with keys create, --signing-key with keys show.");
  }
  const explicitKeyPath = flag(args, "signing-key");
  const path = create
    ? resolve(flag(args, "out") ?? join(dir, SIGNING_KEY_FILE))
    : resolveSigningKeyPath(dir, explicitKeyPath);
  const key = create
    ? await createSigningKeyFile(dir, path, has(args, "force"))
    : await loadSigningKey(dir, explicitKeyPath);
  if (!key)
    throw new UsageError(
      `No signing key at ${path}. Use --signing-key <file> or puppi keys create.`,
    );
  return done({ public_key: key.id, fingerprint: key.fingerprint, path });
}

function renderKeys(row: KeysResult): void {
  out(row.public_key);

  err(`private key file ${row.path}`);
  err(`fingerprint ${row.fingerprint}`);
}

export async function ensureCredentialIgnoredByGit(dir: string, path: string): Promise<void> {
  const parent = await realpath(dirname(path));
  const name = basename(path);
  if (name === ".gitignore" || /[\r\n]/.test(name)) throw new UsageError(`Cannot protect ${path}`);
  const git = (...args: string[]) =>
    spawnSync("git", ["--literal-pathspecs", ...args], {
      cwd: parent,
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
    });
  const repo = git("rev-parse", "--show-toplevel");
  if (repo.status !== 0 && !repo.stderr?.includes("not a git repository"))
    throw new UsageError(`Cannot check Git tracking for ${path}`);
  const inside = repo.status === 0;
  const rel = relative(await realpath(dir), parent);
  if (!inside && (rel === ".." || rel.startsWith(`..${sep}`))) return;
  if (inside) {
    const tracked = git("ls-files", "--", name);
    if (tracked.status !== 0) throw new UsageError(`Cannot check Git tracking for ${path}`);
    if (tracked.stdout)
      throw new UsageError(
        `${path} is tracked by Git. Ignoring it won't remove it from history. Rotate any exposed credential.`,
      );
  }
  const ignore = join(parent, ".gitignore");
  const info = await lstat(ignore).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
  });
  if (info && !info.isFile()) throw new UsageError(`Cannot update ${ignore}`);
  const text = info ? await readFile(ignore, "utf8") : "";
  const rule = "/" + name.replace(/[\\*?[\] ]/g, "\\$&");
  const isIgnoredByGit = () =>
    spawnSync("git", ["check-ignore", "-q", "--", name], { cwd: parent }).status === 0;
  if (
    !text.split(/\r?\n/).some((line) => line === rule || line === rule.slice(1)) ||
    (inside && !isIgnoredByGit())
  ) {
    await appendFile(ignore, `${text && !text.endsWith("\n") ? "\n" : ""}${rule}\n`);
  }
  if (inside && !isIgnoredByGit()) throw new UsageError(`Git does not ignore ${path}`);
}

export async function createSigningKeyFile(
  dir: string,
  path: string,
  force = false,
): Promise<SigningKey> {
  const existing = await lstat(path).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
  });
  if (existing && (!force || !existing.isFile()))
    throw new UsageError(`${path} already exists. Pass --force to overwrite a regular file.`);
  await ensureCredentialIgnoredByGit(dir, path);
  const key = createSigningKey();
  const temp = existing ? await mkdtemp(join(dirname(path), ".puppi-key-")) : undefined;
  try {
    const target = temp ? join(temp, "key") : path;
    await writeFile(target, `${key.material}\n`, { mode: 0o600, flag: "wx" });
    if (temp) await rename(target, path);
  } finally {
    if (temp) await rm(temp, { recursive: true, force: true });
  }
  return key;
}

function parseSigningKey(text: string, source: string): SigningKey {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));

  const material = lines[0];

  if (lines.length !== 1 || !material?.startsWith("ed25519:")) {
    throw new Error(`${source} must be one line, ed25519:<base64 of the 32-byte seed>`);
  }

  let seed: Buffer;

  try {
    seed = Buffer.from(material.slice("ed25519:".length), "base64");
  } catch {
    throw new Error(`${source} is not base64`);
  }

  if (seed.length !== 32 || seed.toString("base64") !== material.slice("ed25519:".length)) {
    throw new Error(`${source} must be a 32-byte Ed25519 seed`);
  }

  return keyFromSeed(seed);
}

function keyFromSeed(seed: Buffer): SigningKey {
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  const spki = Buffer.from(createPublicKey(privateKey).export({ type: "spki", format: "der" }));
  const rawPublic = spki.subarray(spki.length - 32);

  if (rawPublic.length !== 32 || !spki.subarray(0, SPKI_PREFIX.length).equals(SPKI_PREFIX)) {
    throw new Error("ed25519 public key was not the expected length");
  }

  return {
    id: `ed25519:${rawPublic.toString("base64")}`,
    fingerprint: createHash("sha256").update(rawPublic).digest("hex"),
    material: `ed25519:${seed.toString("base64")}`,
    privateKey,
  };
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

export const keys: Command<KeysResult> = {
  name: "keys",
  offline: true,
  help: [
    helpBlock(230, [
      "  puppi keys create                    an Ed25519 key. Prints the public key.",
      "                                       [--out <file>] [--force]",
      "  puppi keys show [--signing-key <file>]  print the public key, fingerprint and private key path",
    ]),
    helpBlock(240, [""]),
  ],
  flags: [{ name: "out", valued: true }, { name: "force" }, { name: "signing-key", valued: true }],
  run: (ctx) => keysCommand(ctx.args, ctx.dir),
  render: renderKeys,
};
