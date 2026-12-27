import { spawn, type ChildProcess } from "node:child_process";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

import {
  type Api,
  type Environment,
  type PoolView,
  type PoolWorker,
  type Secret,
  type WorkerToken,
  envPath,
} from "./api.js";
import { type Args, flag, has, UsageError } from "./args.js";
import { type Command, type Outcome, done, helpBlock, requireApi } from "./command.js";
import { declaredConnectionType, getEnvironmentDetails, signEnvironment } from "./env.js";
import { poolEntry } from "./harness.js";
import {
  createSigningKeyFile,
  resolveSigningKeyPath,
  loadSigningKey,
  ensureCredentialIgnoredByGit,
  signSubject,
} from "./keys.js";
import { err, note, out, table, zoned } from "./print.js";
import { suggest } from "./suggest.js";

interface WorkerListed {
  queue_depth: number;
  workers: (PoolWorker & { missing_secrets: string[] })[];
}

/** Revoke returns an id. `name` belongs to a created token, so it stays off here. */
interface WorkerRevoked {
  id: string;
  name?: undefined;
}

type WorkerResult = WorkerToken[] | WorkerToken | WorkerListed | WorkerRevoked | null;

async function workerCommand(
  api: Api,
  environment: string | undefined,
  args: Args,
  dir: string,
  engineUrl: string,
): Promise<Outcome<WorkerResult>> {
  const [subcommand, ...rest] = args.positional;

  if (subcommand !== "setup" && has(args, "signing-key")) {
    throw new UsageError("Only worker setup takes --signing-key. Workers use public keys.");
  }

  switch (subcommand) {
    case "setup":
      if (!environment || rest.length || has(args, "json") || has(args, "slots"))
        throw new UsageError(
          "Use puppi worker setup --env <name> [--signing-key <file>] interactively.",
        );
      await setupWorker(api, environment, dir, flag(args, "signing-key"));
      return done(null);

    case "list":
      return listWorkers(api, environment);

    case "start":
      return done(null, await startWorker(dir, args, engineUrl));

    case "token":
      return tokenCommand(api, rest);

    default: {
      const meant = subcommand
        ? suggest(subcommand, ["setup", "list", "start", "token"])
        : undefined;

      throw new UsageError(
        "puppi worker: expected setup, list, start, or token create|list|revoke, " +
          `got ${subcommand ?? "nothing"}` +
          (meant ? `. did you mean \`puppi worker ${meant}\`?` : ""),
      );
    }
  }
}

async function setupWorker(
  api: Api,
  name: string,
  dir: string,
  explicitKeyPath?: string,
): Promise<void> {
  const { environment, bindings, deployment, secrets } = (await getEnvironmentDetails(api, name))
    .data;
  const lines = createInterface({ input: process.stdin, output: process.stderr });
  const answers = lines[Symbol.asyncIterator]();
  const ask = async (message: string) => {
    process.stderr.write(`${message} `);
    const answer = await answers.next();
    if (answer.done) throw new UsageError("Setup cancelled.");
    return answer.value.trim();
  };
  const confirm = async (message: string) => /^y(es)?$/i.test(await ask(`${message} [y/N]`));
  try {
    const path = resolveSigningKeyPath(dir, explicitKeyPath);
    let key = await loadSigningKey(dir, explicitKeyPath);
    if (key) await ensureCredentialIgnoredByGit(dir, await realpath(path));
    else {
      if (!(await confirm(`Create a private signing key at ${path}?`))) return;
      key = await createSigningKeyFile(dir, path);
    }
    note(`Private key: ${path} (keep on this computer). Fingerprint: ${key.fingerprint}`);
    const expected = signSubject(
      { kind: "environment", name, storage_prefix: environment.storage_prefix },
      key,
    );
    const needsSignature =
      environment.signature !== expected.signature || environment.signing_key !== key.fingerprint;
    note(
      `${name} (${environment.executor}), storage ${environment.storage_prefix}: ${needsSignature ? `sign (currently ${environment.signing_key ?? "unsigned"})` : "signed"}`,
    );
    const bindingsToSign = [];
    for (const binding of bindings) {
      const type = await declaredConnectionType(dir, binding.name);
      if (!type)
        throw new UsageError(`Declare ${binding.name} in the pipeline config before signing.`);
      const { config, secret_refs, mode, from_environment_id } = binding;
      const subject = {
        kind: "binding" as const,
        name: binding.name,
        type,
        config,
        secret_refs,
        mode,
      };
      const signed = signSubject(subject, key);
      if (binding.signature === signed.signature && binding.signing_key === signed.signing_key) {
        note(`${binding.name}: signed`);
        continue;
      }
      note(`Sign ${JSON.stringify(subject)} (currently ${binding.signing_key ?? "unsigned"})`);
      bindingsToSign.push({
        name: binding.name,
        body: { config, secret_refs, mode, from_environment_id, ...signed },
      });
    }
    const needsDeployment = !deployment?.signature || deployment.signing_key !== key.fingerprint;
    if (needsDeployment)
      note(`Run puppi deploy --env ${name} with this key before switching to remote.`);
    if (needsSignature || bindingsToSign.length) {
      if (!(await confirm("Sign the settings above, replacing any listed signatures?"))) return;
    }
    const id = await ask("Worker name:");
    if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(id))
      throw new UsageError(
        "Use 1–63 lowercase letters, digits, underscores or hyphens, starting with a letter or digit.",
      );
    const folder = join(dir, `puppi-worker-${id}`);
    const tokenPath = join(folder, "worker-token");
    const composePath = join(folder, "compose.yaml");
    const compose = `services:
  worker:
    image: ghcr.io/dashjump/puppi-worker:0.5
    user: "1000:1000"
    restart: unless-stopped
    stop_grace_period: 900s
    read_only: true
    tmpfs: [/tmp]
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    environment:
      PUPPI_ENGINE_URL: ${JSON.stringify(api.origin.replaceAll("$", "$$$$"))}
      PUPPI_WORKER_ID: ${JSON.stringify(id)}
      PUPPI_WORKER_TOKEN_FILE: /run/puppi/worker-token
      PUPPI_TRUSTED_KEYS: ${key.id}
      PUPPI_RESIDENCY: strict
      PUPPI_SECRETS_DIR: /run/puppi/secrets
    volumes:
      - ./worker-token:/run/puppi/worker-token:ro
      - ./secrets:/run/puppi/secrets:ro
`;
    const tokens = await api.get<WorkerToken[]>("/worker-tokens");
    if (tokens.some((token) => token.name === id)) {
      if (
        !(await lstat(folder)).isDirectory() ||
        !(await lstat(tokenPath)).isFile() ||
        (await readFile(composePath, "utf8")) !== compose
      )
        throw new UsageError(`Worker ${id} already exists. Check its files or use another name.`);
      await ensureCredentialIgnoredByGit(dir, tokenPath);
      note(`Reusing ${folder}. No new token created.`);
    } else {
      await mkdir(folder, { mode: 0o700 });
      await ensureCredentialIgnoredByGit(dir, tokenPath);
      await writeFile(composePath, compose, { flag: "wx" });
      const token = await api.post<WorkerToken>("/worker-tokens", { name: id });
      if (!token.token) throw new Error(`No token returned. Check puppi worker token list.`);
      try {
        await writeFile(tokenPath, `${token.token}\n`, { flag: "wx", mode: 0o600 });
      } catch (error) {
        err(`Could not save the token. Run puppi worker token revoke ${token.id}.`);
        throw error;
      }
    }

    // A conflicting worker configuration must leave the existing signatures intact.
    if (needsSignature) await signEnvironment(api, environment, key);
    for (const change of bindingsToSign)
      await api.put(envPath(name, `/bindings/${encodeURIComponent(change.name)}`), change.body);

    note(
      `Securely copy only compose.yaml and worker-token from ${folder} to the worker. Create secrets/ beside them. Give UID 1000 access to the token and secret files.`,
    );
    for (const secret of secrets)
      note(
        `secrets/${secret.name}${secret.backend === "worker" ? "" : `: declare with puppi env secret ${secret.name} --on-worker --env ${name} before using strict mode`}`,
      );
    note(`On the worker: docker compose up -d\nOn this computer: puppi worker list --env ${name}`);
    if (environment.executor !== "hosted") return;
    const worker = (await listWorkers(api, name)).data.workers.find((w) => w.id === id);
    const refs = bindings.flatMap((b) => Object.values(b.secret_refs));
    if (
      needsDeployment ||
      worker?.residency !== "strict" ||
      !worker.trusted_keys.includes(key.fingerprint) ||
      worker.missing_secrets.length ||
      refs.some(
        (ref) =>
          !worker.secrets.includes(ref) ||
          !secrets.some((s) => s.name === ref && s.backend === "worker"),
      )
    ) {
      note(
        `Still hosted. Once the signed deployment, strict worker and secrets are ready, rerun setup with the same worker name.`,
      );
      return;
    }
    if (await confirm(`Move ${name} from hosted to the shared remote pool?`)) {
      await api.post(envPath(name, "/placement"), { executor: "remote" });
      note(`${name} now runs on the remote pool.`);
    }
  } finally {
    lines.close();
  }
}

async function tokenCommand(
  api: Api,
  rest: string[],
): Promise<Outcome<WorkerToken | WorkerToken[] | WorkerRevoked>> {
  const [action, name] = rest;

  switch (action) {
    case "create":
      return createToken(api, name);

    case "list":
      return listTokens(api);

    case "revoke":
      return revokeToken(api, name);

    default:
      throw new UsageError(
        "puppi worker token: expected create <name>, list, or revoke <id>, " +
          `got ${action ?? "nothing"}`,
      );
  }
}

async function createToken(api: Api, name: string | undefined): Promise<Outcome<WorkerToken>> {
  if (!name) {
    throw new UsageError(
      "puppi worker token create needs a name: `puppi worker token create droplet-1`",
    );
  }

  return done(await api.post<WorkerToken>("/worker-tokens", { name }));
}

async function listTokens(api: Api): Promise<Outcome<WorkerToken[]>> {
  return done(await api.get<WorkerToken[]>("/worker-tokens"));
}

async function revokeToken(api: Api, id: string | undefined): Promise<Outcome<WorkerRevoked>> {
  if (!id) {
    throw new UsageError("puppi worker token revoke needs the token id");
  }

  return done(await api.delete<{ id: string }>(`/worker-tokens/${encodeURIComponent(id)}`));
}

/**
 * Connected workers, plus any worker-held secret this environment declared
 * that the worker did not list. The engine reports the names a worker holds.
 * The missing ones are the declared `backend: worker` secrets it does not.
 */
async function listWorkers(
  api: Api,
  environment: string | undefined,
): Promise<Outcome<WorkerListed>> {
  const [pool, declared] = await Promise.all([
    api.get<PoolView>("/workers"),
    declaredSecrets(api, environment),
  ]);

  return done({
    queue_depth: pool.queue_depth,
    workers: pool.workers.map((worker) => ({
      ...worker,
      missing_secrets: missingSecrets(worker, declared),
    })),
  });
}

function renderWorker(data: WorkerResult): void {
  if (data === null) return;

  if (Array.isArray(data)) {
    table(
      ["id", "name", "last used"],
      data.map((token) => [
        token.id,
        token.name,
        token.last_used_at ? zoned(token.last_used_at) : "never",
      ]),
    );
    return;
  }

  if ("queue_depth" in data) {
    out(`queue depth ${data.queue_depth}`);
    out();
    table(
      ["worker", "free slots", "version", "residency", "trusted key", "missing"],
      data.workers.map((worker) => [
        worker.id,
        worker.free_slots,
        worker.version ?? "",
        worker.residency,
        worker.trusted_keys.join(", "),
        worker.missing_secrets.join(", "),
      ]),
      80,
    );

    if (data.workers.length === 0) note("no workers connected");
    return;
  }

  if ("name" in data && typeof data.name === "string") {
    // The plaintext is shown once. On its own line so a script can take it.
    out(typeof data.token === "string" ? data.token : "");
    err(`token ${data.id} (${data.name}) shown once`);
    return;
  }

  const revoked: WorkerRevoked = data;

  note(`revoked ${revoked.id}`);
}

async function declaredSecrets(api: Api, environment: string | undefined): Promise<string[]> {
  const names = environment
    ? [environment]
    : (await api.get<Environment[]>("/environments")).map((env) => env.name);
  const lists = await Promise.all(
    names.map((name) => api.get<Secret[]>(envPath(name, "/secrets"))),
  );

  return [
    ...new Set(
      lists.flatMap((secrets) =>
        secrets.filter((secret) => secret.backend === "worker").map((secret) => secret.name),
      ),
    ),
  ].sort();
}

function missingSecrets(worker: PoolWorker, declared: string[]): string[] {
  const held = new Set(worker.secrets);

  return declared.filter((name) => !held.has(name));
}

/**
 * Runs the pool worker until it exits. `--slots` sets `PUPPI_WORKER_SLOTS`
 * for the child. The engine URL is the one this command resolved, so
 * `--engine-url` reaches the process the pool reads.
 */
async function startWorker(dir: string, args: Args, engineUrl: string): Promise<number> {
  if (args.positional.length > 1) {
    throw new UsageError("puppi worker start takes no other arguments");
  }

  const slots = flag(args, "slots");

  if (slots !== undefined && !/^[1-9]\d*$/.test(slots)) {
    throw new UsageError("--slots is a positive integer");
  }

  if (!process.env["PUPPI_WORKER_TOKEN"] && !process.env["PUPPI_WORKER_TOKEN_FILE"]) {
    throw new UsageError("puppi worker start needs PUPPI_WORKER_TOKEN or PUPPI_WORKER_TOKEN_FILE");
  }

  const entry = poolEntry(dir);
  const child: ChildProcess = spawn(process.execPath, [entry], {
    stdio: "inherit",
    env: supervisorEnv(process.env, engineUrl, slots),
  });
  const code = await new Promise<number | null>((resolve) => {
    child.on("close", resolve);
  });

  return code ?? 1;
}

/** What the pool process itself reads. Anything else named `PUPPI_*` is dropped. */
const WORKER_ENV = new Set([
  "PUPPI_ENGINE_URL",
  "PUPPI_WORKER_TOKEN",
  "PUPPI_WORKER_TOKEN_FILE",
  "PUPPI_WORKER_ID",
  "PUPPI_WORKER_SLOTS",
  "PUPPI_RESIDENCY",
  "PUPPI_BUNDLE_CACHE",
  "PUPPI_SECRETS_DIR",
  "PUPPI_TRUSTED_KEYS",
  "PUPPI_VERIFY_SIGNATURES",
]);

/** Server secret-store settings. They are not worker-held pipeline secrets. */
const ENGINE_SECRET = new Set([
  "PUPPI_SECRET_KEY",
  "PUPPI_SECRET_KEY_PREVIOUS",
  "PUPPI_SECRET_BACKEND",
]);

/**
 * The pool supervisor's environment. A child can read this process through
 * `/proc/<ppid>/environ`, so the signing seed does not cross.
 * Worker-held `PUPPI_SECRET_<NAME>` values stay; the server master key does not.
 */
function supervisorEnv(
  source: NodeJS.ProcessEnv,
  engineUrl: string,
  slots: string | undefined,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...source,
    PUPPI_ENGINE_URL: engineUrl,
    ...(slots ? { PUPPI_WORKER_SLOTS: slots } : {}),
  };

  for (const key of Object.keys(env)) {
    if (!key.startsWith("PUPPI_")) continue;
    if (key.startsWith("PUPPI_SECRET_") && !ENGINE_SECRET.has(key)) continue;
    if (WORKER_ENV.has(key)) continue;

    delete env[key];
  }

  return env;
}

export const worker: Command<WorkerResult> = {
  name: "worker",
  help: [
    helpBlock(250, [
      "  puppi worker setup --env <name>      sign settings and prepare Docker Compose [--signing-key <file>]",
      "  puppi worker token create <name>     a pool token, printed once",
      "  puppi worker token list              this tenant's tokens",
      "  puppi worker token revoke <id>       revoke one, and close its sockets",
      "  puppi worker list                    connected workers, and secrets they are missing",
      "  puppi worker start [--slots N]       the pool worker, for development",
      "                                       Set PUPPI_TRUSTED_KEYS to verify signed work (default).",
      "                                       Only standard workers can opt out with PUPPI_VERIFY_SIGNATURES=off.",
    ]),
  ],
  flags: [
    { name: "slots", valued: true },
    { name: "signing-key", valued: true },
  ],
  stream: (args) => args.positional[0] === "start",
  run: (ctx) => workerCommand(requireApi(ctx), ctx.environment, ctx.args, ctx.dir, ctx.engineUrl),
  render: renderWorker,
};
