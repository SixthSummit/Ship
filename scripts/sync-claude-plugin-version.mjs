import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageJsonPath = resolve(root, "packages/claude-plugin/package.json");
const pluginJsonPath = resolve(root, "packages/claude-plugin/.claude-plugin/plugin.json");

const packageManifest = JSON.parse(readFileSync(packageJsonPath, "utf8"));
const pluginManifest = JSON.parse(readFileSync(pluginJsonPath, "utf8"));

if (typeof packageManifest.version !== "string" || packageManifest.version.length === 0) {
  throw new Error("packages/claude-plugin/package.json must define a non-empty version string");
}

if (pluginManifest.version !== packageManifest.version) {
  pluginManifest.version = packageManifest.version;
  writeFileSync(pluginJsonPath, `${JSON.stringify(pluginManifest, null, 2)}\n`, "utf8");
}
