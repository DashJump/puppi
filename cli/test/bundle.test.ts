import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { bundle } from "../src/bundle.js";
import { collect } from "../src/collect.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = resolve(here, "fixtures/dynamic-import");

describe("bundle", () => {
  let parent: string | undefined;

  afterEach(async () => {
    if (!parent) return;

    await rm(parent, { recursive: true, force: true });
    parent = undefined;
  });

  it("writes one bundle.js that runs a dynamic import()", async () => {
    parent = await mkdtemp(join(here, ".puppi-fixture-bundle-"));
    const dir = join(parent, "project");

    await cp(fixture, dir, { recursive: true });

    const outDir = join(dir, "out");
    const outFile = join(outDir, "bundle.js");

    await bundle({
      entry: join(dir, "src/pipeline.ts"),
      config: join(dir, "puppi.config.ts"),
      outFile,
    });

    const jsFiles = (await readdir(outDir)).filter((name) => name.endsWith(".js")).sort();

    expect(jsFiles).toEqual(["bundle.js"]);

    const collected = await collect(outFile);

    expect(Object.keys(collected.registry.assets)).toEqual(["raw/rows"]);
  }, 60_000);
});
