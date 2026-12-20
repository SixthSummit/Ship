import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { checkContractCompatibility } from "@sixthsummit/ship-contract/compatibility";
import { projectClientContract } from "@sixthsummit/ship-contract/project";
import { GRAPH_CLI_EXIT, GraphCliError, loadApplication } from "./graph.js";

/**
 * @typedef {object} CompatCliOptions
 * @property {string=} cwd
 * @property {string} baseline
 * @property {string=} candidate
 * @property {string=} appPath
 */

/**
 * @typedef {object} CompatCliResult
 * @property {"compat"} command
 * @property {true} ok
 * @property {true} compatible
 * @property {string} baselineAppId
 * @property {string} candidateAppId
 * @property {readonly []} breaking
 * @property {readonly import("@sixthsummit/ship-contract/compatibility").ContractCompatibilityChange[]} additive
 * @property {import("@sixthsummit/ship-contract/compatibility").ContractCompatibilityReport["summary"]} summary
 * @property {string} baseline
 * @property {string=} candidate
 * @property {string=} app
 */

/**
 * Checks whether clients compiled against `--baseline` can safely call a
 * server described by `--candidate` or projected from `--app`.
 *
 * Exits with `GRAPH_CLI_EXIT.applicationInvalid` (1) when breaking changes are
 * detected and `GRAPH_CLI_EXIT.usageOrLoadError` (2) when inputs are missing or
 * malformed.
 *
 * @param {CompatCliOptions} options
 * @returns {Promise<Readonly<CompatCliResult>>}
 */
export async function checkContractCompat(options) {
  const cwd = resolve(options.cwd ?? process.cwd());
  if (typeof options.baseline !== "string" || options.baseline.length === 0) {
    throw usageError(
      "SHIP_CLI_COMPAT_BASELINE_INVALID",
      "baseline contract path is required",
      "Pass --baseline <path-to-contract.json>.",
    );
  }

  if (options.candidate !== undefined && options.appPath !== undefined) {
    throw usageError(
      "SHIP_CLI_COMPAT_OPTIONS_INVALID",
      "cannot specify both --candidate and --app",
      "Pass either --candidate <path-to-contract.json> or --app <path-to-app>, not both.",
    );
  }

  const baselinePath = resolve(cwd, options.baseline);
  const baselineContract = await readContractFile(baselinePath, "baseline");

  let candidateContract;
  let candidatePath;
  let appPath;
  if (options.candidate !== undefined) {
    candidatePath = resolve(cwd, options.candidate);
    candidateContract = await readContractFile(candidatePath, "candidate");
  } else {
    appPath = resolve(cwd, options.appPath ?? "ship.config.ts");
    const application = await loadApplication({ cwd, appPath });
    candidateContract = projectClientContract(application);
  }

  const report = checkContractCompatibility(baselineContract, candidateContract);
  if (!report.compatible) {
    const diagnostics = report.breaking.map((change) => ({
      code: change.code,
      severity: /** @type {const} */ ("error"),
      message: change.message,
      hint: change.hint,
      ...(change.operationId ? { operationId: change.operationId } : {}),
      ...(change.channelId ? { channelId: change.channelId } : {}),
      ...(change.attachmentId ? { attachmentId: change.attachmentId } : {}),
      path: change.path,
    }));
    throw new GraphCliError(diagnostics, GRAPH_CLI_EXIT.applicationInvalid);
  }

  return Object.freeze({
    command: "compat",
    ok: true,
    compatible: true,
    baselineAppId: report.baselineAppId,
    candidateAppId: report.candidateAppId,
    breaking: Object.freeze([]),
    additive: report.additive,
    summary: report.summary,
    baseline: baselinePath,
    ...(candidatePath ? { candidate: candidatePath } : { app: appPath }),
  });
}

/**
 * @param {string} filePath
 * @param {"baseline" | "candidate"} role
 */
async function readContractFile(filePath, role) {
  let raw;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (cause) {
    throw usageError(
      "SHIP_CLI_COMPAT_FILE_NOT_FOUND",
      `${role} contract file was not found at ${JSON.stringify(filePath)}`,
      `Pass a readable JSON contract file for --${role}.`,
      filePath,
      cause,
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    const code =
      role === "baseline"
        ? "SHIP_CLI_COMPAT_BASELINE_INVALID"
        : "SHIP_CLI_COMPAT_CANDIDATE_INVALID";
    throw usageError(
      code,
      `${role} contract file ${JSON.stringify(filePath)} is not valid JSON`,
      `Regenerate the ${role} contract with \`ship-api contract\`.`,
      filePath,
      cause,
    );
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    !Number.isInteger(parsed.schemaVersion) ||
    typeof parsed.appId !== "string" ||
    parsed.appId.length === 0 ||
    !Array.isArray(parsed.operations)
  ) {
    const code =
      role === "baseline"
        ? "SHIP_CLI_COMPAT_BASELINE_INVALID"
        : "SHIP_CLI_COMPAT_CANDIDATE_INVALID";
    throw usageError(
      code,
      `${role} contract file ${JSON.stringify(filePath)} is not a valid Ship client contract`,
      `Pass a contract JSON generated by \`ship-api contract\` with schemaVersion, appId, and operations.`,
      filePath,
    );
  }

  return parsed;
}

function usageError(code, message, hint, path, cause) {
  return new GraphCliError(
    [
      {
        code,
        severity: "error",
        message,
        hint,
        ...(path ? { path } : {}),
      },
    ],
    GRAPH_CLI_EXIT.usageOrLoadError,
    cause ? { cause } : undefined,
  );
}
