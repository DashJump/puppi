/**
 * Storage adapters share one layout.
 *
 * A package that depends on `@puppi/adapter-storage` is a storage adapter.
 * `src/define.ts` declares it, `src/index.ts` exports `Client`, and
 * `test/conformance.test.ts` runs `runStorageConformance` with
 * `sharedDigest: true`. A third-party driver is imported only from
 * `src/driver.ts`. The in-memory double, when there is one, is
 * `test/memory.ts`, never `test/driver.ts`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const PUPPI = "@puppi/";

export function storageLayoutErrors(root) {
  const connectors = join(root, "connectors");

  if (!existsSync(connectors)) return [];

  const errors = [];

  for (const name of readdirSync(connectors).sort()) {
    const dir = join(connectors, name);
    const manifestPath = join(dir, "package.json");

    if (!statSync(dir).isDirectory() || !existsSync(manifestPath)) continue;

    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const dependencies = manifest.dependencies ?? {};

    if (!Object.hasOwn(dependencies, "@puppi/adapter-storage")) continue;

    errors.push(...adapterErrors(root, name, dir, thirdParty(dependencies)));
  }

  return errors;
}

function thirdParty(dependencies) {
  return Object.keys(dependencies)
    .filter((name) => !name.startsWith(PUPPI))
    .sort();
}

function adapterErrors(root, name, dir, drivers) {
  const errors = [];
  const where = (path) => relative(root, path).split(sep).join("/");

  if (!existsSync(join(dir, "src/define.ts"))) {
    errors.push(`${where(dir)}: add src/define.ts that default-exports defineConnector(...).`);
  }

  const indexPath = join(dir, "src/index.ts");

  if (!existsSync(indexPath)) {
    errors.push(`${where(dir)}: add src/index.ts that exports Client.`);
  } else if (!exportsClient(readFileSync(indexPath, "utf8"))) {
    errors.push(
      `${where(indexPath)}: export the adapter as Client (export class Client, or export { Name as Client }).`,
    );
  }

  const conformance = join(dir, "test/conformance.test.ts");

  if (!existsSync(conformance) || !runsSharedConformance(readFileSync(conformance, "utf8"))) {
    errors.push(
      `${where(dir)}: test/conformance.test.ts must call runStorageConformance with sharedDigest: true and assertConformant.`,
    );
  }

  if (existsSync(join(dir, "test/driver.ts"))) {
    errors.push(
      `${where(dir)}: rename test/driver.ts to test/memory.ts. src/driver.ts is the third-party driver; the in-memory double is test/memory.ts.`,
    );
  }

  if (drivers.length === 0) return errors;

  const driverPath = join(dir, "src/driver.ts");
  const listed = drivers.map((pkg) => JSON.stringify(pkg)).join(", ");

  if (!existsSync(driverPath)) {
    errors.push(
      `${where(dir)}: add src/driver.ts for ${listed}. Move that import out of src/index.ts, and import it from ./driver.js.`,
    );
  } else if (!existsSync(indexPath) || !importsDriver(readFileSync(indexPath, "utf8"))) {
    errors.push(`${where(join(dir, "src/index.ts"))}: import the driver from ./driver.js.`);
  }

  for (const file of sourceFiles(join(dir, "src"))) {
    if (file.endsWith(`${sep}driver.ts`)) continue;

    const imported = importedDrivers(readFileSync(file, "utf8"), drivers);

    for (const pkg of imported) {
      errors.push(
        `${where(file)}: imports ${JSON.stringify(pkg)}. Move that import into src/driver.ts.`,
      );
    }
  }

  if (!existsSync(join(dir, "test/client.test.ts"))) {
    errors.push(`${where(dir)}: add test/client.test.ts for the client and its connection config.`);
  }

  return errors;
}

function sourceFiles(dir) {
  if (!existsSync(dir)) return [];

  const files = [];

  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) files.push(...sourceFiles(path));
    else if (entry.endsWith(".ts")) files.push(path);
  }

  return files;
}

function exportsClient(source) {
  const code = stripComments(source);

  return (
    /export\s+class\s+Client\b/.test(code) ||
    /export\s*\{[^}]*\bas\s+Client\b/.test(code) ||
    /export\s*\{[^}]*\bClient\b/.test(code)
  );
}

function runsSharedConformance(source) {
  const code = stripComments(source);

  return (
    code.includes("runStorageConformance") &&
    code.includes("assertConformant") &&
    /sharedDigest\s*:\s*true/.test(code)
  );
}

function importsDriver(source) {
  return specifiers(source).includes("./driver.js");
}

function importedDrivers(source, drivers) {
  const found = [];

  for (const specifier of specifiers(source)) {
    for (const driver of drivers) {
      if (specifier === driver || specifier.startsWith(`${driver}/`)) found.push(driver);
    }
  }

  return [...new Set(found)];
}

function specifiers(source) {
  const code = stripComments(source);
  const found = [];

  for (const match of code.matchAll(
    /\bfrom\s+["']([^"']+)["']|^\s*import\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/gm,
  )) {
    found.push(match[1] ?? match[2] ?? match[3]);
  }

  return found;
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
}
