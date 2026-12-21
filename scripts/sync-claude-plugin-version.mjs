import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageJsonPath = resolve(root, "packages/claude-plugin/package.json");
const pluginJsonPath = resolve(root, "packages/claude-plugin/.claude-plugin/plugin.json");

const packageManifest = JSON.parse(readFileSync(packageJsonPath, "utf8"));
const rawPluginJson = readFileSync(pluginJsonPath, "utf8");
const pluginManifest = JSON.parse(rawPluginJson);

if (typeof packageManifest.version !== "string" || packageManifest.version.length === 0) {
  throw new Error("packages/claude-plugin/package.json must define a non-empty version string");
}

if (pluginManifest.version !== packageManifest.version) {
  const updated = rawPluginJson.replace(
    /("version"\s*:\s*)"[^"]*"/u,
    `$1${JSON.stringify(packageManifest.version)}`,
  );
  if (JSON.parse(updated).version !== packageManifest.version) {
    throw new Error(
      "packages/claude-plugin/.claude-plugin/plugin.json could not update version field in place",
    );
  }
  writeFileSync(pluginJsonPath, updated, "utf8");
}
