/**
 * The storage-adapter layout check passes on this repo and names the fix
 * when an adapter folds its driver into src/index.ts.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { storageLayoutErrors } from "./storage-layout.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

const CONFORMANCE = `import { assertConformant, runStorageConformance } from "@puppi/conformance";

void runStorageConformance({ adapter, prefix: "conf", sharedDigest: true });
void assertConformant([]);
`;

void test("every storage adapter in this repo matches the layout", () => {
  assert.deepEqual(storageLayoutErrors(root), []);
});

void test("a driver folded into src/index.ts is refused, and the error names src/driver.ts", () => {
  const dir = fixture({
    dependencies: {
      "@puppi/adapter-storage": "workspace:*",
      "@puppi/sdk": "workspace:*",
      "acme-sdk": "1.0.0",
    },
    files: {
      "src/define.ts": `export default {};\n`,
      "src/index.ts": `import { connect } from "acme-sdk";\nexport class Client { constructor() { connect(); } }\n`,
      "test/client.test.ts": `export {};\n`,
      "test/conformance.test.ts": CONFORMANCE,
      "test/driver.ts": `export {};\n`,
    },
  });

  try {
    const errors = storageLayoutErrors(dir);

    assert.equal(errors.length, 3);
    assert.match(errors[0], /rename test\/driver\.ts to test\/memory\.ts/);
    assert.match(errors[1], /add src\/driver\.ts for "acme-sdk"/);
    assert.match(
      errors[2],
      /src\/index\.ts: imports "acme-sdk"\. Move that import into src\/driver\.ts/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("a driver imported only from src/driver.ts passes", () => {
  const dir = fixture({
    dependencies: {
      "@puppi/adapter-storage": "workspace:*",
      "acme-sdk": "1.0.0",
    },
    files: {
      "src/define.ts": `export default {};\n`,
      "src/driver.ts": `import { connect } from "acme-sdk";\nexport const open = connect;\n`,
      "src/index.ts": `import { open } from "./driver.js";\nexport class Client { constructor() { open(); } }\n`,
      "test/client.test.ts": `export {};\n`,
      "test/conformance.test.ts": CONFORMANCE,
    },
  });

  try {
    assert.deepEqual(storageLayoutErrors(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("an object-store adapter with no third-party driver passes", () => {
  const dir = fixture({
    dependencies: { "@puppi/adapter-storage": "workspace:*", "@puppi/sdk": "workspace:*" },
    files: {
      "src/define.ts": `export default {};\n`,
      "src/index.ts": `export class Client {}\n`,
      "test/conformance.test.ts": CONFORMANCE,
    },
  });

  try {
    assert.deepEqual(storageLayoutErrors(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("a conformance file that skips the shared suite is refused", () => {
  const dir = fixture({
    dependencies: { "@puppi/adapter-storage": "workspace:*" },
    files: {
      "src/define.ts": `export default {};\n`,
      "src/index.ts": `export class Client {}\n`,
      "test/conformance.test.ts": `export {};\n`,
    },
  });

  try {
    const errors = storageLayoutErrors(dir);

    assert.equal(errors.length, 1);
    assert.match(
      errors[0],
      /test\/conformance\.test\.ts must call runStorageConformance with sharedDigest: true and assertConformant/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fixture({ dependencies, files }) {
  const dir = mkdtempSync(join(tmpdir(), "puppi-layout-"));
  const connector = join(dir, "connectors/acme");

  mkdirSync(connector, { recursive: true });
  writeFileSync(
    join(connector, "package.json"),
    JSON.stringify({ name: "@puppi/adapter-acme", dependencies }),
  );

  for (const [path, contents] of Object.entries(files)) {
    const file = join(connector, path);

    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, contents);
  }

  return dir;
}
