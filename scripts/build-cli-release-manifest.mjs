#!/usr/bin/env node

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageDirectories = ["kernel", "hono", "contract"];

const manifests = await Promise.all(
  packageDirectories.map(async (directory) =>
    JSON.parse(
      await readFile(resolve(repositoryRoot, "packages", directory, "package.json"), "utf8"),
    ),
  ),
);
const rootManifest = JSON.parse(await readFile(resolve(repositoryRoot, "package.json"), "utf8"));
const cliManifest = JSON.parse(
  await readFile(resolve(repositoryRoot, "packages/cli/package.json"), "utf8"),
);
const honoManifest = manifests.find(({ name }) => name === "@sixthsummit/ship-hono");
const honoPeerRange = honoManifest?.peerDependencies?.hono;
if (typeof honoPeerRange !== "string" || !honoPeerRange.startsWith("^")) {
  throw new Error("@sixthsummit/ship-hono must declare hono as a caret peer dependency");
}
const honoNodeServerRange = rootManifest.devDependencies?.["@hono/node-server"];
if (typeof honoNodeServerRange !== "string" || honoNodeServerRange.length === 0) {
  throw new Error('root package.json must declare devDependencies["@hono/node-server"]');
}
const zodRange = rootManifest.devDependencies?.zod;
if (typeof zodRange !== "string" || zodRange.length === 0) {
  throw new Error("root package.json must declare devDependencies.zod");
}

const manifest = {
  schemaVersion: 1,
  packageManager: rootManifest.packageManager,
  packages: Object.fromEntries(manifests.map(({ name, version }) => [name, version])),
  dependencies: {
    "@hono/node-server": honoNodeServerRange,
    // The scaffold owns the Hono copy: a caret range inside ship-hono's peer
    // range, next to exact Ship pins, so the two cannot drift apart.
    hono: honoPeerRange,
    zod: zodRange,
  },
  devDependencies: {
    "@biomejs/biome": rootManifest.devDependencies["@biomejs/biome"],
    "@sixthsummit/ship-cli": cliManifest.version,
    "@types/node": rootManifest.devDependencies["@types/node"],
    "@vitest/coverage-v8": rootManifest.devDependencies["@vitest/coverage-v8"],
    tsx: rootManifest.devDependencies.tsx,
    typescript: rootManifest.devDependencies.typescript,
    vitest: rootManifest.devDependencies.vitest,
  },
};

const target = resolve(repositoryRoot, "packages/cli/lib/release-manifest.json");
await mkdir(dirname(target), { recursive: true });
await writeFile(target, `${JSON.stringify(manifest, null, 2)}\n`);
