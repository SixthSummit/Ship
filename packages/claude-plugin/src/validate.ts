import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const FORBIDDEN_LEGACY_TERMS = Object.freeze([
  "DrizzleEntityService",
  "/dev/routes.json",
  "list_routes",
  "describe_route",
  "find_route_collisions",
  "execute_route",
  "ship-api-mcp-server",
  "ship-api-claude-plugin",
  "hc(",
]);

export interface PluginValidationResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly skills: readonly string[];
  readonly commands: readonly string[];
}

/**
 * Return the absolute root directory of the `@sixthsummit/ship-claude-plugin` package.
 */
export function getPluginDirectory(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

/**
 * Validate a packed or workspace Ship Claude plugin directory against ADR-0020
 * metadata, MCP wiring, lean-layout, and legacy-removal invariants.
 */
export async function validatePluginPackage(
  pluginDirectory: string,
): Promise<PluginValidationResult> {
  const root = resolve(pluginDirectory);
  const errors: string[] = [];
  const skills: string[] = [];
  const commands: string[] = [];

  const packageJson = await readJsonObject(join(root, "package.json"), "package.json", errors);
  const manifest = await readJsonObject(
    join(root, ".claude-plugin", "plugin.json"),
    ".claude-plugin/plugin.json",
    errors,
  );
  const mcpConfig = await readJsonObject(join(root, ".mcp.json"), ".mcp.json", errors);

  if (manifest && packageJson) {
    if (manifest.version !== packageJson.version) {
      errors.push(
        `plugin version (${String(manifest.version)}) must match package.json version (${String(packageJson.version)})`,
      );
    }
    if (manifest.license !== "Apache-2.0") {
      errors.push(`plugin manifest license must be "Apache-2.0", got ${String(manifest.license)}`);
    }
    if ("hooks" in manifest) {
      errors.push("plugin manifest must not declare automatic hooks in the lean ADR-0020 release");
    }
    if (typeof manifest.name !== "string" || manifest.name.trim().length === 0) {
      errors.push("plugin manifest must declare a non-empty name");
    }
  }

  if (existsSync(join(root, "hooks"))) {
    errors.push(
      "plugin directory must not contain a hooks/ directory in the lean ADR-0020 release",
    );
  }

  if (mcpConfig) {
    const servers = mcpConfig.mcpServers;
    const shipServer =
      typeof servers === "object" && servers !== null && !Array.isArray(servers)
        ? (servers as Record<string, unknown>).ship
        : undefined;
    const command =
      typeof shipServer === "object" && shipServer !== null && !Array.isArray(shipServer)
        ? (shipServer as Record<string, unknown>).command
        : undefined;
    const args =
      typeof shipServer === "object" && shipServer !== null && !Array.isArray(shipServer)
        ? (shipServer as Record<string, unknown>).args
        : undefined;
    if (
      typeof command !== "string" ||
      command.trim().length === 0 ||
      !Array.isArray(args) ||
      !args.includes("ship-mcp-server")
    ) {
      errors.push(
        '.mcp.json must configure mcpServers.ship with a non-empty command pointing at "ship-mcp-server"',
      );
    }
  }

  const skillsDir = join(root, "skills");
  if (await isDirectory(skillsDir)) {
    for (const entry of (await readdir(skillsDir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isDirectory()) continue;
      const skillPath = join(skillsDir, entry.name, "SKILL.md");
      if (!existsSync(skillPath)) {
        errors.push(`skill directory skills/${entry.name} is missing SKILL.md`);
        continue;
      }
      const content = await readFile(skillPath, "utf8");
      validateMarkdownFrontmatter(
        content,
        `skills/${entry.name}/SKILL.md`,
        ["name", "description"],
        errors,
      );
      scanForbiddenTerms(content, `skills/${entry.name}/SKILL.md`, errors);
      skills.push(entry.name);
    }
  }
  if (skills.length === 0) {
    errors.push("plugin must include at least one skill under skills/*/SKILL.md");
  }

  const commandsDir = join(root, "commands");
  if (await isDirectory(commandsDir)) {
    for (const entry of (await readdir(commandsDir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const content = await readFile(join(commandsDir, entry.name), "utf8");
      validateMarkdownFrontmatter(content, `commands/${entry.name}`, ["description"], errors);
      scanForbiddenTerms(content, `commands/${entry.name}`, errors);
      commands.push(entry.name.slice(0, -3));
    }
  }
  if (commands.length === 0) {
    errors.push("plugin must include at least one command under commands/*.md");
  }

  return { ok: errors.length === 0, errors, skills, commands };
}

async function readJsonObject(
  path: string,
  label: string,
  errors: string[],
): Promise<Record<string, unknown> | undefined> {
  if (!existsSync(path)) {
    errors.push(`missing required file ${label}`);
    return undefined;
  }
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      errors.push(`${label} must contain a JSON object`);
      return undefined;
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    errors.push(
      `${label} is invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function validateMarkdownFrontmatter(
  content: string,
  label: string,
  requiredKeys: readonly string[],
  errors: string[],
): void {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/u.exec(content);
  if (!match) {
    errors.push(`${label} is missing YAML frontmatter`);
    return;
  }
  const frontmatter = match[1] as string;
  for (const key of requiredKeys) {
    const keyPattern = new RegExp(`^${key}:\\s*\\S+`, "mu");
    if (!keyPattern.test(frontmatter)) {
      errors.push(`${label} frontmatter is missing required field "${key}"`);
    }
  }
}

function scanForbiddenTerms(content: string, label: string, errors: string[]): void {
  for (const term of FORBIDDEN_LEGACY_TERMS) {
    if (content.includes(term)) {
      errors.push(`${label} contains forbidden legacy reference "${term}"`);
    }
  }
}
