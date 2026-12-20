import { spawn } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { GraphCliDiagnostic } from "@sixthsummit/ship-cli/graph";
import type { WorkerRequest, WorkerResponse } from "./worker.js";

export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 262_144;

const MAX_CAPTURED_STREAM_BYTES = 16_384;
const FORCE_KILL_GRACE_MS = 300;
const require = createRequire(import.meta.url);

export interface WorkspaceConfig {
  readonly workspace: string;
  readonly appPath: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}

export interface RunWorkerOptions extends WorkspaceConfig {
  readonly signal?: AbortSignal;
}

export interface BoundedPayloadError {
  readonly ok: false;
  readonly exitCode: 2;
  readonly diagnostics: readonly GraphCliDiagnostic[];
  readonly error: GraphCliDiagnostic;
  readonly limitBytes?: number;
  readonly actualBytes?: number;
}

function makeErrorResponse(
  code: string,
  message: string,
  hint: string,
  extras?: { readonly path?: string; readonly limitBytes?: number; readonly actualBytes?: number },
): BoundedPayloadError {
  const diagnostic: GraphCliDiagnostic = {
    code,
    severity: "error",
    message,
    hint,
    ...(extras?.path ? { path: extras.path } : {}),
  };
  return {
    ok: false,
    exitCode: 2,
    diagnostics: [diagnostic],
    error: diagnostic,
    ...(extras?.limitBytes !== undefined ? { limitBytes: extras.limitBytes } : {}),
    ...(extras?.actualBytes !== undefined ? { actualBytes: extras.actualBytes } : {}),
  };
}

/**
 * Validate that `workspace` exists as a directory and `appPath` stays within it.
 */
export function resolveWorkspaceConfig(
  options: Partial<WorkspaceConfig> = {},
):
  | { readonly ok: true; readonly config: WorkspaceConfig }
  | { readonly ok: false; readonly error: BoundedPayloadError } {
  const workspace = resolve(options.workspace ?? process.cwd());
  let canonicalWorkspace: string;
  try {
    const info = statSync(workspace);
    if (!info.isDirectory()) {
      return {
        ok: false,
        error: makeErrorResponse(
          "SHIP_MCP_WORKSPACE_INVALID",
          `configured workspace ${JSON.stringify(workspace)} is not a directory`,
          "Pass an existing directory via --workspace or SHIP_MCP_WORKSPACE.",
          { path: workspace },
        ),
      };
    }
    canonicalWorkspace = realpathSync(workspace);
  } catch {
    return {
      ok: false,
      error: makeErrorResponse(
        "SHIP_MCP_WORKSPACE_INVALID",
        `configured workspace ${JSON.stringify(workspace)} does not exist`,
        "Pass an existing directory via --workspace or SHIP_MCP_WORKSPACE.",
        { path: workspace },
      ),
    };
  }

  const rawAppPath = options.appPath ?? "ship.config.ts";
  const resolvedAppPath = resolve(workspace, rawAppPath);
  const rel = relative(workspace, resolvedAppPath);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return {
      ok: false,
      error: makeErrorResponse(
        "SHIP_MCP_ENTRY_OUTSIDE_WORKSPACE",
        `configured application entry point ${JSON.stringify(rawAppPath)} escapes workspace ${JSON.stringify(workspace)}`,
        "Configure --app or SHIP_MCP_APP with a path inside the workspace directory.",
        { path: rawAppPath },
      ),
    };
  }
  if (rel === "") {
    return {
      ok: false,
      error: makeErrorResponse(
        "SHIP_MCP_CONFIG_INVALID",
        "configured application entry point must reference a file inside the workspace, not the workspace directory itself",
        "Configure --app or SHIP_MCP_APP with a file path inside the workspace directory.",
        { path: rawAppPath },
      ),
    };
  }

  if (existsSync(resolvedAppPath)) {
    if (statSync(resolvedAppPath).isDirectory()) {
      return {
        ok: false,
        error: makeErrorResponse(
          "SHIP_MCP_CONFIG_INVALID",
          `configured application entry point ${JSON.stringify(rawAppPath)} is a directory`,
          "Configure --app or SHIP_MCP_APP with a file path inside the workspace directory.",
          { path: rawAppPath },
        ),
      };
    }
    const realAppPath = realpathSync(resolvedAppPath);
    const realRel = relative(canonicalWorkspace, realAppPath);
    if (
      realRel === "" ||
      realRel === ".." ||
      realRel.startsWith(`..${sep}`) ||
      isAbsolute(realRel)
    ) {
      return {
        ok: false,
        error: makeErrorResponse(
          "SHIP_MCP_ENTRY_OUTSIDE_WORKSPACE",
          `configured application entry point ${JSON.stringify(rawAppPath)} escapes workspace ${JSON.stringify(workspace)}`,
          "Configure --app or SHIP_MCP_APP with a path inside the workspace directory.",
          { path: rawAppPath },
        ),
      };
    }
  } else {
    let ancestor = dirname(resolvedAppPath);
    while (!existsSync(ancestor)) {
      const parent = dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    if (existsSync(ancestor)) {
      const realAncestor = realpathSync(ancestor);
      const realRel = relative(canonicalWorkspace, realAncestor);
      if (realRel === ".." || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) {
        return {
          ok: false,
          error: makeErrorResponse(
            "SHIP_MCP_ENTRY_OUTSIDE_WORKSPACE",
            `configured application entry point ${JSON.stringify(rawAppPath)} escapes workspace ${JSON.stringify(workspace)}`,
            "Configure --app or SHIP_MCP_APP with a path inside the workspace directory.",
            { path: rawAppPath },
          ),
        };
      }
    }
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    return {
      ok: false,
      error: makeErrorResponse(
        "SHIP_MCP_CONFIG_INVALID",
        `timeoutMs must be a positive integer; received ${String(timeoutMs)}`,
        "Pass a positive integer via --timeout-ms or SHIP_MCP_TIMEOUT_MS.",
        { path: "timeoutMs" },
      ),
    };
  }
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 128) {
    return {
      ok: false,
      error: makeErrorResponse(
        "SHIP_MCP_CONFIG_INVALID",
        `maxOutputBytes must be an integer >= 128; received ${String(maxOutputBytes)}`,
        "Pass an integer >= 128 via --max-output-bytes or SHIP_MCP_MAX_OUTPUT_BYTES.",
        { path: "maxOutputBytes" },
      ),
    };
  }

  return {
    ok: true,
    config: {
      workspace,
      appPath: rel.split(sep).join("/"),
      timeoutMs,
      maxOutputBytes,
    },
  };
}

function resolveWorkerArgs(): readonly string[] {
  const compiledWorker = fileURLToPath(new URL("./worker.js", import.meta.url));
  if (existsSync(compiledWorker)) {
    return [compiledWorker];
  }
  const sourceWorker = fileURLToPath(new URL("./worker.ts", import.meta.url));
  const cliGraphPath = require.resolve("@sixthsummit/ship-cli/graph");
  const cliRequire = createRequire(cliGraphPath);
  const tsxLoaderUrl = pathToFileURL(cliRequire.resolve("tsx/esm")).href;
  return ["--import", tsxLoaderUrl, sourceWorker];
}

function appendBounded(current: string, chunk: Buffer): string {
  const currentBytes = Buffer.byteLength(current, "utf8");
  if (currentBytes >= MAX_CAPTURED_STREAM_BYTES) return current;
  const remaining = MAX_CAPTURED_STREAM_BYTES - currentBytes;
  if (chunk.byteLength <= remaining) return `${current}${chunk.toString("utf8")}`;
  let end = remaining;
  while (end > 0 && (chunk[end]! & 0xc0) === 0x80) end -= 1;
  return `${current}${chunk.subarray(0, end).toString("utf8")}`;
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    if (process.platform !== "win32") process.kill(-pid, signal);
    else process.kill(pid, signal);
  } catch {
    // Process already exited.
  }
}

/**
 * Execute one inspection request in a fresh isolated worker process so module
 * caching never hides edits to the entry point or transitive imports, and noisy
 * import-time logs never corrupt MCP protocol stdout.
 */
export function runInspectionWorker(
  request: Omit<WorkerRequest, "workspace" | "appPath">,
  options: RunWorkerOptions,
): Promise<WorkerResponse | BoundedPayloadError> {
  const validated = resolveWorkspaceConfig(options);
  if (!validated.ok) return Promise.resolve(validated.error);
  const config = validated.config;

  if (options.signal?.aborted) {
    return Promise.resolve(
      makeErrorResponse(
        "SHIP_MCP_CANCELLED",
        "inspection request was cancelled before starting",
        "Retry the tool call without cancelling.",
      ),
    );
  }

  return new Promise((resolvePromise) => {
    const workerArgs = resolveWorkerArgs();
    const detached = process.platform !== "win32";
    const child = spawn(process.execPath, workerArgs, {
      cwd: config.workspace,
      detached,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: process.env,
    });

    let settled = false;
    let ipcResponse: WorkerResponse | undefined;
    let capturedStderr = "";
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      clearTimeout(timeoutTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const settle = (response: WorkerResponse | BoundedPayloadError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(response);
    };

    const terminate = (response: BoundedPayloadError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      killProcessGroup(child.pid, "SIGTERM");
      forceKillTimer = setTimeout(() => {
        killProcessGroup(child.pid, "SIGKILL");
      }, FORCE_KILL_GRACE_MS);
      forceKillTimer.unref();
      resolvePromise(response);
    };

    const onAbort = (): void => {
      terminate(
        makeErrorResponse(
          "SHIP_MCP_CANCELLED",
          "inspection request was cancelled by the client",
          "Retry the tool call if you still need the inspection result.",
        ),
      );
    };

    const timeoutTimer = setTimeout(() => {
      terminate(
        makeErrorResponse(
          "SHIP_MCP_TIMEOUT",
          `inspection worker timed out after ${config.timeoutMs}ms`,
          "Ensure ship.config.ts is declaration-safe (no servers, workers, or DB connections on import) or raise --timeout-ms.",
        ),
      );
    }, config.timeoutMs);

    options.signal?.addEventListener("abort", onAbort, { once: true });

    // Drain stdout and stderr without forwarding them to MCP protocol stdout.
    child.stdout?.on("data", () => undefined);
    child.stderr?.on("data", (chunk: Buffer) => {
      capturedStderr = appendBounded(capturedStderr, chunk);
    });

    child.once("message", (message: unknown) => {
      if (typeof message === "object" && message !== null && "ok" in message) {
        ipcResponse = message as WorkerResponse;
      }
    });

    child.once("error", (error) => {
      settle(
        makeErrorResponse(
          "SHIP_MCP_WORKER_FAILED",
          `failed to spawn inspection worker: ${error.message}`,
          "Verify the Node.js runtime and package installation.",
        ),
      );
    });

    child.once("close", (code, signal) => {
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = undefined;
      }
      if (ipcResponse) {
        settle(ipcResponse);
        return;
      }
      const stderrSummary = capturedStderr.trim();
      settle(
        makeErrorResponse(
          "SHIP_MCP_WORKER_FAILED",
          `inspection worker exited unexpectedly (code=${String(code)}, signal=${String(signal)})${stderrSummary ? `: ${stderrSummary.slice(0, 512)}` : ""}`,
          "Ensure ship.config.ts is declaration-safe and exits cleanly without calling process.exit().",
        ),
      );
    });

    const fullRequest: WorkerRequest = {
      action: request.action,
      workspace: config.workspace,
      appPath: config.appPath,
      ...(request.args ? { args: request.args } : {}),
    };
    child.send(fullRequest);
  });
}

/**
 * Serialize a worker response into a bounded MCP text result.
 */
export function formatBoundedToolResult(
  response: WorkerResponse | BoundedPayloadError,
  maxOutputBytes: number,
): {
  readonly content: [{ readonly type: "text"; readonly text: string }];
  readonly isError?: true;
} {
  const payload = response.ok ? response.data : response;
  const text = JSON.stringify(payload, null, 2);
  const actualBytes = Buffer.byteLength(text, "utf8");
  if (actualBytes > maxOutputBytes) {
    const exceeded = makeErrorResponse(
      "SHIP_MCP_OUTPUT_LIMIT_EXCEEDED",
      `serialized tool output (${actualBytes} bytes) exceeds limit (${maxOutputBytes} bytes)`,
      "Narrow the query with filters (moduleId, operationIds, query) or smaller limit/offset pagination.",
      { limitBytes: maxOutputBytes, actualBytes },
    );
    return {
      content: [{ type: "text", text: JSON.stringify(exceeded, null, 2) }],
      isError: true,
    };
  }
  return {
    content: [{ type: "text", text }],
    ...(response.ok ? {} : { isError: true }),
  };
}
