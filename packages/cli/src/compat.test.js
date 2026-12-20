import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkContractCompat } from "./compat.js";
import { generateContractArtifacts } from "./contract.js";

const sourceDirectory = dirname(fileURLToPath(import.meta.url));
const packageDirectory = resolve(sourceDirectory, "..");
const cliPath = resolve(packageDirectory, "src/bin.js");
const fixtureApp = resolve(sourceDirectory, "__fixtures__/graph/ship.config.ts");

describe("Ship compat CLI", () => {
  let temporaryDirectory;

  beforeEach(async () => {
    temporaryDirectory = await mkdtemp(resolve(tmpdir(), "ship-api-compat-cli-test-"));
  });

  afterEach(async () => {
    await rm(temporaryDirectory, { force: true, recursive: true });
  });

  async function emitBaseline() {
    const generated = await generateContractArtifacts({
      appPath: fixtureApp,
      cwd: temporaryDirectory,
    });
    const baseline = JSON.parse(await readFile(generated.contract, "utf8"));
    return { path: generated.contract, contract: baseline };
  }

  it("passes on identical and additive contract JSON files", async () => {
    const { path: baselinePath, contract } = await emitBaseline();
    const additivePath = resolve(temporaryDirectory, "additive.json");
    const additive = {
      ...contract,
      operations: [
        ...contract.operations,
        {
          ...contract.operations[0],
          id: "audit.ping",
          transport: {
            kind: "http",
            metadata: {
              method: "GET",
              path: "/audit/ping",
              response: "json",
              contentType: "application/json",
            },
          },
        },
      ],
    };
    await writeFile(additivePath, `${JSON.stringify(additive, null, 2)}\n`);

    const result = await checkContractCompat({
      cwd: temporaryDirectory,
      baseline: baselinePath,
      candidate: additivePath,
    });
    expect(result.compatible).toBe(true);
    expect(result.breaking).toEqual([]);
    expect(result.summary.operationsAdded).toBe(1);

    const jsonCli = spawnSync(
      process.execPath,
      [
        cliPath,
        "compat",
        "--baseline",
        baselinePath,
        "--candidate",
        additivePath,
        "--format",
        "json",
      ],
      { cwd: packageDirectory, encoding: "utf8" },
    );
    expect(jsonCli.status).toBe(0);
    expect(jsonCli.stderr).toBe("");
    expect(JSON.parse(jsonCli.stdout)).toMatchObject({
      command: "compat",
      ok: true,
      compatible: true,
      summary: { operationsAdded: 1, breaking: 0 },
    });

    const humanCli = spawnSync(
      process.execPath,
      [cliPath, "compat", "--baseline", baselinePath, "--candidate", additivePath],
      { cwd: packageDirectory, encoding: "utf8" },
    );
    expect(humanCli.status).toBe(0);
    expect(humanCli.stdout).toContain("OK graph-fixture -> graph-fixture");
    expect(humanCli.stdout).toContain("SHIP_COMPAT_OPERATION_ADDED");
  });

  it("projects --app when --candidate is omitted", async () => {
    const { path: baselinePath } = await emitBaseline();
    const cli = spawnSync(
      process.execPath,
      [cliPath, "compat", "--baseline", baselinePath, "--app", fixtureApp, "--format", "json"],
      { cwd: packageDirectory, encoding: "utf8" },
    );
    expect(cli.status).toBe(0);
    expect(JSON.parse(cli.stdout)).toMatchObject({
      command: "compat",
      ok: true,
      compatible: true,
      app: fixtureApp,
    });
  });

  it("exits 1 with SHIP_COMPAT_* diagnostics on breaking changes", async () => {
    const { path: baselinePath, contract } = await emitBaseline();
    const breakingPath = resolve(temporaryDirectory, "breaking.json");
    const breaking = {
      ...contract,
      operations: [],
    };
    await writeFile(breakingPath, `${JSON.stringify(breaking, null, 2)}\n`);

    const jsonCli = spawnSync(
      process.execPath,
      [
        cliPath,
        "compat",
        "--baseline",
        baselinePath,
        "--candidate",
        breakingPath,
        "--format",
        "json",
      ],
      { cwd: packageDirectory, encoding: "utf8" },
    );
    expect(jsonCli.status).toBe(1);
    const parsed = JSON.parse(jsonCli.stderr);
    expect(parsed.ok).toBe(false);
    expect(parsed.diagnostics[0].code).toBe("SHIP_COMPAT_OPERATION_REMOVED");

    const humanCli = spawnSync(
      process.execPath,
      [cliPath, "compat", "--baseline", baselinePath, "--candidate", breakingPath],
      { cwd: packageDirectory, encoding: "utf8" },
    );
    expect(humanCli.status).toBe(1);
    expect(humanCli.stderr).toContain("SHIP_COMPAT_OPERATION_REMOVED");
  });

  it("exits 2 on missing or malformed inputs", async () => {
    const { path: baselinePath } = await emitBaseline();
    const malformedJson = resolve(temporaryDirectory, "malformed.json");
    const invalidShape = resolve(temporaryDirectory, "invalid.json");
    await writeFile(malformedJson, "{not json");
    await writeFile(invalidShape, JSON.stringify({ hello: "world" }));

    await expect(checkContractCompat({ baseline: "" })).rejects.toMatchObject({
      exitCode: 2,
      diagnostics: [{ code: "SHIP_CLI_COMPAT_BASELINE_INVALID" }],
    });

    await expect(
      checkContractCompat({ baseline: resolve(temporaryDirectory, "missing.json") }),
    ).rejects.toMatchObject({
      exitCode: 2,
      diagnostics: [{ code: "SHIP_CLI_COMPAT_FILE_NOT_FOUND" }],
    });

    await expect(checkContractCompat({ baseline: malformedJson })).rejects.toMatchObject({
      exitCode: 2,
      diagnostics: [{ code: "SHIP_CLI_COMPAT_BASELINE_INVALID" }],
    });

    await expect(
      checkContractCompat({ baseline: baselinePath, candidate: invalidShape }),
    ).rejects.toMatchObject({
      exitCode: 2,
      diagnostics: [{ code: "SHIP_CLI_COMPAT_CANDIDATE_INVALID" }],
    });

    await expect(
      checkContractCompat({
        baseline: baselinePath,
        candidate: resolve(temporaryDirectory, "additive.json"),
        appPath: fixtureApp,
      }),
    ).rejects.toMatchObject({
      exitCode: 2,
      diagnostics: [{ code: "SHIP_CLI_COMPAT_OPTIONS_INVALID" }],
    });
  });
});
