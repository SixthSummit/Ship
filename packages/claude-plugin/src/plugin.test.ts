import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getPluginDirectory, validatePluginPackage } from "./validate.js";

const pluginDir = getPluginDirectory();
const templateSkillPath = resolve(
  pluginDir,
  "../cli/templates/operation/.claude/skills/ship-operation-kernel/SKILL.md",
);

describe("@sixthsummit/ship-claude-plugin", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("validates the lean plugin layout, metadata, MCP wiring, and template skill parity", async () => {
    const result = await validatePluginPackage(pluginDir);
    expect(result).toEqual({
      ok: true,
      errors: [],
      skills: ["ship-operation-kernel"],
      commands: ["implement-feature", "qa-brief", "review", "understand"],
    });

    const pluginSkill = await readFile(
      resolve(pluginDir, "skills/ship-operation-kernel/SKILL.md"),
      "utf8",
    );
    const templateSkill = await readFile(templateSkillPath, "utf8");
    expect(templateSkill).toBe(pluginSkill);
    expect(templateSkill).not.toMatch(/\{\{[A-Z_]+\}\}/u);
  });

  it("passes claude plugin validate --strict when claude CLI is installed", () => {
    const probe = spawnSync("claude", ["--version"], { encoding: "utf8" });
    if (probe.error || probe.status !== 0) return;

    const validated = spawnSync("claude", ["plugin", "validate", "--strict", pluginDir], {
      encoding: "utf8",
    });
    expect(validated.status, `${validated.stdout}\n${validated.stderr}`).toBe(0);
  });

  it("reports missing files, metadata drift, hooks, broken MCP config, and legacy terms", async () => {
    const missing = await mkdtemp(resolve(tmpdir(), "ship-plugin-missing-"));
    tempDirs.push(missing);
    const missingResult = await validatePluginPackage(missing);
    expect(missingResult.ok).toBe(false);
    expect(missingResult.errors).toEqual(
      expect.arrayContaining([
        "missing required file package.json",
        "missing required file .claude-plugin/plugin.json",
        "missing required file .mcp.json",
        "plugin must include at least one skill under skills/*/SKILL.md",
        "plugin must include at least one command under commands/*.md",
      ]),
    );

    const broken = await mkdtemp(resolve(tmpdir(), "ship-plugin-broken-"));
    tempDirs.push(broken);
    await mkdir(resolve(broken, ".claude-plugin"), { recursive: true });
    await mkdir(resolve(broken, "hooks"), { recursive: true });
    await mkdir(resolve(broken, "skills/bad-skill"), { recursive: true });
    await mkdir(resolve(broken, "skills/empty-skill"), { recursive: true });
    await mkdir(resolve(broken, "commands"), { recursive: true });
    await writeFile(resolve(broken, "package.json"), JSON.stringify({ version: "1.0.0" }));
    await writeFile(
      resolve(broken, ".claude-plugin/plugin.json"),
      JSON.stringify({ name: "", version: "0.9.0", license: "ISC", hooks: "./hooks/hooks.json" }),
    );
    await writeFile(resolve(broken, ".mcp.json"), "{ invalid json");
    await writeFile(
      resolve(broken, "skills/bad-skill/SKILL.md"),
      "---\nname: bad\n---\nUse DrizzleEntityService and /dev/routes.json.\n",
    );
    await writeFile(resolve(broken, "commands/no-frontmatter.md"), "Call list_routes.\n");

    const brokenResult = await validatePluginPackage(broken);
    expect(brokenResult.ok).toBe(false);
    expect(brokenResult.errors.join("\n")).toContain(
      "version (0.9.0) must match package.json version (1.0.0)",
    );
    expect(brokenResult.errors.join("\n")).toContain('license must be "Apache-2.0"');
    expect(brokenResult.errors.join("\n")).toContain("must not declare automatic hooks");
    expect(brokenResult.errors.join("\n")).toContain("must not contain a hooks/ directory");
    expect(brokenResult.errors.join("\n")).toContain(".mcp.json is invalid JSON");
    expect(brokenResult.errors.join("\n")).toContain("missing SKILL.md");
    expect(brokenResult.errors.join("\n")).toContain('missing required field "description"');
    expect(brokenResult.errors.join("\n")).toContain("DrizzleEntityService");
    expect(brokenResult.errors.join("\n")).toContain("is missing YAML frontmatter");
    expect(brokenResult.errors.join("\n")).toContain("list_routes");

    const badMcp = await mkdtemp(resolve(tmpdir(), "ship-plugin-mcp-"));
    tempDirs.push(badMcp);
    await mkdir(resolve(badMcp, ".claude-plugin"), { recursive: true });
    await writeFile(resolve(badMcp, "package.json"), JSON.stringify({ version: "0.1.0" }));
    await writeFile(
      resolve(badMcp, ".claude-plugin/plugin.json"),
      JSON.stringify({ name: "ship", version: "0.1.0", license: "Apache-2.0" }),
    );
    await writeFile(
      resolve(badMcp, ".mcp.json"),
      JSON.stringify({ mcpServers: { ship: { args: ["ship-mcp-server"] } } }),
    );
    await mkdir(resolve(badMcp, "skills/crlf-skill"), { recursive: true });
    await writeFile(
      resolve(badMcp, "skills/crlf-skill/SKILL.md"),
      "---\r\nname: crlf-skill\r\ndescription: Windows line endings\r\n---\r\nValid body.\r\n",
    );
    const badMcpResult = await validatePluginPackage(badMcp);
    expect(badMcpResult.errors).toContain(
      '.mcp.json must configure mcpServers.ship with a non-empty command pointing at "ship-mcp-server"',
    );
    expect(badMcpResult.skills).toContain("crlf-skill");
  });
});
