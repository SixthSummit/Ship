import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type GraphCliDiagnostic, normalizeGraphError } from "@sixthsummit/ship-cli/graph";
import {
  inspectAffected,
  inspectCheckApp,
  inspectContract,
  inspectNode,
  listOperations,
} from "@sixthsummit/ship-cli/inspect";

export type WorkerAction =
  | "check_app"
  | "list_operations"
  | "inspect_node"
  | "affected"
  | "get_contract";

export interface WorkerRequest {
  readonly action: WorkerAction;
  readonly workspace: string;
  readonly appPath: string;
  readonly args?: Readonly<Record<string, unknown>>;
}

export type WorkerResponse =
  | {
      readonly ok: true;
      readonly data: unknown;
    }
  | {
      readonly ok: false;
      readonly exitCode: number;
      readonly diagnostics: readonly GraphCliDiagnostic[];
      readonly error: GraphCliDiagnostic;
    };

/**
 * Execute one inspection request against the configured Ship application using
 * the exact shared core from `@sixthsummit/ship-cli/inspect`.
 */
export async function handleWorkerRequest(request: WorkerRequest): Promise<WorkerResponse> {
  try {
    const baseOptions = { cwd: request.workspace, appPath: request.appPath };
    const args = request.args ?? {};
    let data: unknown;
    switch (request.action) {
      case "check_app": {
        data = await inspectCheckApp(baseOptions);
        break;
      }
      case "list_operations": {
        data = await listOperations({
          ...baseOptions,
          ...(typeof args.moduleId === "string" ? { moduleId: args.moduleId } : {}),
          ...(typeof args.query === "string" ? { query: args.query } : {}),
          ...(typeof args.transportKind === "string" ? { transportKind: args.transportKind } : {}),
          ...(typeof args.accessKind === "string" ? { accessKind: args.accessKind } : {}),
          ...(typeof args.transactionMode === "string"
            ? { transactionMode: args.transactionMode }
            : {}),
          ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
          ...(typeof args.offset === "number" ? { offset: args.offset } : {}),
        });
        break;
      }
      case "inspect_node": {
        data = await inspectNode(
          args.kind as Parameters<typeof inspectNode>[0],
          typeof args.id === "string" ? args.id : undefined,
          baseOptions,
        );
        break;
      }
      case "affected": {
        data = await inspectAffected(
          args.kind as Parameters<typeof inspectAffected>[0],
          typeof args.id === "string" ? args.id : undefined,
          baseOptions,
        );
        break;
      }
      case "get_contract": {
        data = await inspectContract({
          ...baseOptions,
          ...(Array.isArray(args.operationIds)
            ? {
                operationIds: args.operationIds.filter(
                  (item): item is string => typeof item === "string",
                ),
              }
            : {}),
          ...(typeof args.moduleId === "string" ? { moduleId: args.moduleId } : {}),
          ...(typeof args.includeWebhooks === "boolean"
            ? { includeWebhooks: args.includeWebhooks }
            : {}),
          ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
          ...(typeof args.offset === "number" ? { offset: args.offset } : {}),
        });
        break;
      }
      default: {
        throw new Error(`Unsupported inspection action: ${String(request.action)}`);
      }
    }
    return { ok: true, data };
  } catch (cause) {
    const normalized = normalizeGraphError(cause);
    const first: GraphCliDiagnostic = normalized.diagnostics[0] ?? {
      code: "SHIP_CLI_UNEXPECTED",
      severity: "error",
      message: cause instanceof Error ? cause.message : String(cause),
      hint: "Fix the failing application module and retry.",
    };
    return {
      ok: false,
      exitCode: normalized.exitCode,
      diagnostics: normalized.diagnostics,
      error: first,
    };
  }
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  process.once("message", (message: unknown) => {
    void (async () => {
      const response = await handleWorkerRequest(message as WorkerRequest);
      if (typeof process.send === "function") {
        process.send(response, () => {
          process.exit(response.ok ? 0 : 1);
        });
      } else {
        process.exit(response.ok ? 0 : 1);
      }
    })();
  });
}
