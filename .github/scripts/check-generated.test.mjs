/**
 * Every OpenAPI connector declares the full generate script (including formatting),
 * and its committed `src/openapi.ts` and `src/operations.ts` match `openapi.json`.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const connectorsDir = join(root, "connectors");
const vpBin = join(root, "node_modules", ".bin", process.platform === "win32" ? "vp.cmd" : "vp");

const OPENAPI_FLAGS = [
  "--export-type",
  "--root-types",
  "--empty-objects-unknown",
  "--default-non-nullable=false",
];

const EXPECTED_GENERATE = `openapi-typescript openapi.json -o src/openapi.ts ${OPENAPI_FLAGS.join(" ")} && puppi-write-operations openapi.json src/operations.ts && vp fmt --write src/openapi.ts src/operations.ts`;

function listOpenApiConnectors() {
  return readdirSync(connectorsDir)
    .sort()
    .filter((name) => existsSync(join(connectorsDir, name, "openapi.json")));
}

function runOpenApiTypescript(connectorDir, specPath, outPath) {
  const bin = join(
    connectorDir,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "openapi-typescript.cmd" : "openapi-typescript",
  );

  return new Promise((resolve, reject) => {
    const child = spawn(bin, [specPath, "-o", outPath, ...OPENAPI_FLAGS], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`openapi-typescript failed (${code}) for ${specPath}\n${stderr}`));
    });
  });
}

void test("every OpenAPI connector generate script formats its generated outputs", () => {
  const connectors = listOpenApiConnectors();
  assert.ok(connectors.length > 0, "expected at least one OpenAPI connector");

  const mismatched = [];

  for (const name of connectors) {
    const pkgPath = join(connectorsDir, name, "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));

    if (pkg.scripts?.generate !== EXPECTED_GENERATE) {
      mismatched.push(
        `connectors/${name}/package.json: scripts.generate is ${JSON.stringify(pkg.scripts?.generate)}, expected ${JSON.stringify(EXPECTED_GENERATE)}`,
      );
    }
  }

  assert.deepEqual(
    mismatched,
    [],
    `OpenAPI connectors must use the standard generate script (including \`vp fmt --write src/openapi.ts src/operations.ts\`):\n${mismatched.join("\n")}`,
  );
});

void test("every OpenAPI connector's src/openapi.ts and src/operations.ts match openapi.json", async () => {
  const { classifyOperations, operationsModule } = await import(
    pathToFileURL(join(root, "sdk", "dist", "http", "openapi.js")).href
  );
  const connectors = listOpenApiConnectors();
  const tempRoot = mkdtempSync(join(tmpdir(), "puppi-generated-"));

  try {
    const queue = [...connectors];
    const concurrency = Math.min(8, queue.length);

    async function worker() {
      while (queue.length > 0) {
        const name = queue.shift();
        const connectorDir = join(connectorsDir, name);
        const outDir = join(tempRoot, name);
        mkdirSync(outDir, { recursive: true });

        const specPath = join(connectorDir, "openapi.json");
        await runOpenApiTypescript(connectorDir, specPath, join(outDir, "openapi.ts"));

        const spec = JSON.parse(readFileSync(specPath, "utf8"));
        writeFileSync(join(outDir, "operations.ts"), operationsModule(classifyOperations(spec)));
      }
    }

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    execFileSync(vpBin, ["fmt", "--write", tempRoot], { cwd: root, stdio: "pipe" });

    const drifted = [];

    for (const name of connectors) {
      const pkg = JSON.parse(readFileSync(join(connectorsDir, name, "package.json"), "utf8"));

      for (const file of ["openapi.ts", "operations.ts"]) {
        const actualPath = join(connectorsDir, name, "src", file);
        const actual = existsSync(actualPath) ? readFileSync(actualPath, "utf8") : undefined;
        const expected = readFileSync(join(tempRoot, name, file), "utf8");

        if (actual !== expected) {
          drifted.push(
            `connectors/${name}/src/${file} is out of sync with openapi.json — run \`vp run --filter ${pkg.name} generate\``,
          );
        }
      }
    }

    assert.deepEqual(
      drifted,
      [],
      `Generated OpenAPI files must match openapi.json without hand edits:\n${drifted.join("\n")}`,
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
