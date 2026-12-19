import type {
  AccessGraphNode,
  AnyModule,
  AnyOperation,
  ApplicationGraph,
  CompiledApplication,
  ExtensionJsonObject,
  ExtensionJsonValue,
  KernelExtension,
  OperationAccess,
} from "@sixthsummit/ship-core";
import { defineExtension, OperationExecutionError } from "@sixthsummit/ship-core";
import type {
  AnyJob,
  JobDeclaration,
  JobTrigger,
  JobWorkerMode,
  LockLease,
  LockProvider,
} from "./job.js";
import {
  createJobEnqueuer,
  describeJobOperation,
  isJob,
  isJobBackend,
  isJobDependencyToken,
  isJobEnqueueDependencyToken,
  isLockProvider,
  JOB_BACKEND_ID,
  JOB_INPUT_LOCATION,
  JOB_LOCK_PROVIDER_ID,
  JOBS_EXTENSION_ID,
} from "./job.js";

const WORKER_MODES = new Set<JobWorkerMode>(["api", "worker", "all"]);

export interface ApplicationWorkerRuntimeOptions {
  /** Which role this process plays for declared jobs; `api` starts no workers. */
  readonly mode: JobWorkerMode;
  /** Process-wide in-flight cap across every job; adapters default when absent. */
  readonly budget?: number;
}

export interface JobsExtensionOptions {
  readonly workers?: ApplicationWorkerRuntimeOptions;
}

export interface JobGraphNode {
  readonly id: string;
  readonly moduleId: string;
  readonly trigger: JobTrigger;
  readonly concurrency: JobDeclaration["concurrency"];
  readonly retry: JobDeclaration["retry"];
  readonly retention?: JobDeclaration["retention"];
  readonly transaction: JobDeclaration["transaction"];
  readonly effects: readonly string[];
  readonly enqueues: readonly string[];
  readonly operations: {
    readonly triggers: readonly string[];
    readonly enqueuedBy: readonly string[];
  };
}

export interface OperationJobGraphNode {
  readonly role: "job" | "trigger" | "cleanup" | "management" | "enqueue" | "backend" | "lock";
  readonly jobId?: string;
  readonly action?: string;
}

export interface JobsAppGraphProjection {
  readonly jobs: readonly JobGraphNode[];
  readonly workers?: ApplicationWorkerRuntimeOptions;
}

export interface JobsExtensionState {
  readonly workers?: ApplicationWorkerRuntimeOptions;
  readonly jobsById: ReadonlyMap<string, { readonly module: AnyModule; readonly job: AnyJob }>;
  readonly triggersByJobId: ReadonlyMap<string, readonly string[]>;
}

/** Reads the projected job graph nodes from a compiled application graph. */
export function readJobGraph(graph: Pick<ApplicationGraph, "extensions">): readonly JobGraphNode[] {
  const value = graph.extensions?.[JOBS_EXTENSION_ID];
  if (typeof value !== "object" || value === null) return [];
  const jobs = Reflect.get(value, "jobs");
  return Array.isArray(jobs) ? (jobs as readonly JobGraphNode[]) : [];
}

/** Reads worker runtime options configured through `jobsExtension({ workers })`. */
export function readJobWorkers(
  application: Pick<CompiledApplication<string, readonly AnyModule[]>, "extensionState" | "graph">,
): ApplicationWorkerRuntimeOptions | undefined {
  const state = application.extensionState?.[JOBS_EXTENSION_ID] as JobsExtensionState | undefined;
  if (state?.workers) return state.workers;
  const graphEntry = application.graph.extensions?.[JOBS_EXTENSION_ID];
  if (typeof graphEntry === "object" && graphEntry !== null) {
    const workers = Reflect.get(graphEntry, "workers");
    if (typeof workers === "object" && workers !== null) {
      return workers as ApplicationWorkerRuntimeOptions;
    }
  }
  return undefined;
}

/** The lock and fairness key for one run: `concurrency.key(payload)` or the empty key. */
export function jobKey(operation: AnyOperation, input: Readonly<Record<string, unknown>>): string {
  if (!isJob(operation) || typeof operation.job.key !== "function") return "";
  let key: unknown;
  try {
    key = operation.job.key(Reflect.get(input, JOB_INPUT_LOCATION));
  } catch (error) {
    throw new OperationExecutionError(
      "SHIP_OPERATION_JOB_KEY_INVALID",
      `job ${JSON.stringify(operation.id)} concurrency key function threw`,
      { operationId: operation.id, cause: error },
    );
  }
  if (typeof key !== "string" || key.length === 0) {
    throw new OperationExecutionError(
      "SHIP_OPERATION_JOB_KEY_INVALID",
      `job ${JSON.stringify(operation.id)} concurrency key must be a non-empty string`,
      { operationId: operation.id },
    );
  }
  return key;
}

function normalizeWorkers(
  workers: ApplicationWorkerRuntimeOptions | undefined,
): ApplicationWorkerRuntimeOptions | undefined {
  if (workers === undefined) return undefined;
  return Object.freeze({
    mode: workers.mode,
    ...(workers.budget !== undefined ? { budget: workers.budget } : {}),
  });
}

function projectAccess(access: OperationAccess): AccessGraphNode {
  if (access.kind === "provider") {
    return Object.freeze({ kind: access.kind, provider: access.provider });
  }
  if (access.kind !== "permissions") return Object.freeze({ kind: access.kind });
  return Object.freeze({
    kind: access.kind,
    mode: access.mode,
    permissions: Object.freeze([...access.permissions].sort()),
  });
}

function projectTrigger(trigger: JobTrigger): JobTrigger {
  if (trigger.kind === "http") {
    return Object.freeze({
      kind: "http",
      access: projectAccess(trigger.access) as OperationAccess,
    });
  }
  return Object.freeze({ ...trigger });
}

function projectOperationJob(operation: AnyOperation): readonly OperationJobGraphNode[] {
  const nodes: OperationJobGraphNode[] = [];
  const role = describeJobOperation(operation);
  if (role?.role === "management") {
    nodes.push(Object.freeze({ role: "management", action: role.action }));
  } else if (role) {
    nodes.push(Object.freeze({ role: role.role, jobId: role.jobId }));
  }
  for (const token of Object.values(operation.dependencies)) {
    if (!isJobDependencyToken(token)) continue;
    if (token.extensionRole === "enqueue") {
      nodes.push(Object.freeze({ role: "enqueue", jobId: token.id }));
    } else if (!(role && (role.role === "cleanup" || role.role === "management"))) {
      nodes.push(Object.freeze({ role: token.extensionRole }));
    }
  }
  return Object.freeze(
    nodes.sort(
      (left, right) =>
        left.role.localeCompare(right.role) || (left.jobId ?? "").localeCompare(right.jobId ?? ""),
    ),
  );
}

type JobLock =
  | { readonly status: "held"; readonly key: string }
  | { readonly status: "acquired"; readonly key: string; readonly release: () => Promise<void> };

async function acquireJobLock(
  operation: AnyOperation,
  input: Readonly<Record<string, unknown>>,
  resolveProvider: (providerId: string) => Promise<unknown>,
): Promise<JobLock | undefined> {
  if (!isJob(operation) || operation.job.concurrency.mode !== "single-runner") return undefined;
  const key = jobKey(operation, input);
  const provider = await resolveProvider(JOB_LOCK_PROVIDER_ID);
  if (!isLockProvider(provider)) {
    throw new OperationExecutionError(
      "SHIP_OPERATION_JOB_LOCK_PROVIDER_INVALID",
      `provider ${JSON.stringify(JOB_LOCK_PROVIDER_ID)} did not create a lock provider`,
      { operationId: operation.id, providerId: JOB_LOCK_PROVIDER_ID },
    );
  }
  const ttlMs = operation.job.concurrency.leaseMs;
  const lease = await provider.acquire(operation.id, key, ttlMs);
  if (!lease) return { status: "held", key };
  const heartbeat = startLeaseHeartbeat(provider, lease, ttlMs);
  return {
    status: "acquired",
    key,
    release: async () => {
      heartbeat.stop();
      await provider.release(heartbeat.current());
    },
  };
}

function startLeaseHeartbeat(
  provider: LockProvider,
  lease: LockLease,
  ttlMs: number,
): { readonly stop: () => void; readonly current: () => LockLease } {
  let current = lease;
  if (typeof provider.extend !== "function") {
    return { stop: () => undefined, current: () => current };
  }
  const extend = provider.extend.bind(provider);
  const interval = Math.max(1, Math.floor(ttlMs / 3));
  const timer = setInterval(() => {
    void extend(current, ttlMs)
      .then((extended) => {
        if (extended) {
          current = { ...current, expiresAt: new Date(Date.now() + ttlMs) };
        }
      })
      .catch(() => undefined);
  }, interval);
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as { unref(): void }).unref();
  }
  return { stop: () => clearInterval(timer), current: () => current };
}

/** Composable kernel extension implementing declared jobs, schedules, and single-runner locks. */
export function jobsExtension(
  options: JobsExtensionOptions = {},
): KernelExtension<typeof JOBS_EXTENSION_ID, JobsExtensionState, undefined, unknown> {
  const workers = options.workers;
  return defineExtension<typeof JOBS_EXTENSION_ID, JobsExtensionState, undefined, unknown>({
    id: JOBS_EXTENSION_ID,
    collect: (context) => {
      if (
        workers !== undefined &&
        (typeof workers !== "object" ||
          workers === null ||
          !WORKER_MODES.has(workers.mode) ||
          (workers.budget !== undefined &&
            !(Number.isInteger(workers.budget) && workers.budget > 0)))
      ) {
        context.report({
          code: "SHIP_APP_RUNTIME_INVALID",
          message:
            "jobsExtension workers must declare mode api, worker, or all with an optional positive integer budget",
          hint: 'Pass jobsExtension({ workers: { mode: "worker", budget: 8 } }) or omit workers.',
          path: "runtime.workers",
        });
      }

      const jobsById = new Map<string, { readonly module: AnyModule; readonly job: AnyJob }>();
      const triggersByJobId = new Map<string, string[]>();
      for (const module of context.modules) {
        for (const operation of [...module.operations].sort((a, b) => a.id.localeCompare(b.id))) {
          if (isJob(operation)) {
            const previous = jobsById.get(operation.id);
            if (previous && previous.job !== operation) {
              context.report({
                code: "SHIP_JOB_ID_DUPLICATE",
                message: `job id ${JSON.stringify(operation.id)} is declared by both ${JSON.stringify(previous.module.id)} and ${JSON.stringify(module.id)}`,
                hint: "Give each job one globally unique id; schedules, locks and dead-letter records are keyed by it.",
                moduleId: module.id,
                operationId: operation.id,
                path: "operations",
              });
            } else {
              jobsById.set(operation.id, { module, job: operation });
            }
          }
          const role = describeJobOperation(operation);
          if (role?.role === "trigger") {
            const list = triggersByJobId.get(role.jobId) ?? [];
            list.push(operation.id);
            triggersByJobId.set(role.jobId, list);
          }
        }
      }
      return {
        workers: normalizeWorkers(workers),
        jobsById,
        triggersByJobId,
      };
    },
    validate: (context) => {
      const { jobsById, triggersByJobId } = context.state;
      for (const module of context.modules) {
        for (const provider of module.providers) {
          if (
            (provider.token.id === JOB_BACKEND_ID || provider.token.id === JOB_LOCK_PROVIDER_ID) &&
            provider.lifetime !== "singleton"
          ) {
            const isBackend = provider.token.id === JOB_BACKEND_ID;
            context.report({
              code: isBackend
                ? "SHIP_JOB_BACKEND_PROVIDER_LIFETIME_INVALID"
                : "SHIP_JOB_LOCK_PROVIDER_LIFETIME_INVALID",
              message: `${isBackend ? "job backend" : "job lock"} provider ${JSON.stringify(provider.token.id)} must use singleton lifetime`,
              hint: isBackend
                ? "Bind one durable job backend per process; per-operation backends cannot own workers or schedules."
                : "Bind one lock provider per process so single-runner leases are observed across every run.",
              moduleId: module.id,
              providerId: provider.token.id,
              path: "providers.lifetime",
            });
          }
          if (Object.values(provider.dependencies).some(isJobDependencyToken)) {
            context.report({
              code: "SHIP_PROVIDER_JOB_FORBIDDEN",
              message: `provider ${JSON.stringify(provider.token.id)} cannot depend on a job token`,
              hint: "Bind job enqueuers and the job backend directly on operations so job-to-job edges stay visible.",
              moduleId: module.id,
              providerId: provider.token.id,
              path: "providers.dependencies",
            });
          }
        }

        for (const operation of module.operations) {
          const role = describeJobOperation(operation);
          if (role?.role === "job") {
            for (const [name, token] of Object.entries(operation.dependencies).sort(
              ([left], [right]) => left.localeCompare(right),
            )) {
              if (!isJobDependencyToken(token) || token.extensionRole !== "backend") continue;
              context.report({
                code: "SHIP_JOB_BACKEND_BINDING_FORBIDDEN",
                message: `job ${JSON.stringify(operation.id)} binds the raw job backend ${JSON.stringify(token.id)}`,
                hint: "Declare each job it starts with jobDependency(job) so job-to-job edges are visible in the graph.",
                moduleId: module.id,
                operationId: operation.id,
                providerId: token.id,
                path: `dependencies.${name}`,
              });
            }
          }
          for (const [name, token] of Object.entries(operation.dependencies).sort(
            ([left], [right]) => left.localeCompare(right),
          )) {
            if (!isJobEnqueueDependencyToken(token)) continue;
            if (jobsById.get(token.meta.job.id)?.job === token.meta.job) continue;
            context.report({
              code: "SHIP_JOB_DEPENDENCY_MISSING",
              message: `operation ${JSON.stringify(operation.id)} enqueues job ${JSON.stringify(token.meta.job.id)} that is not composed into the application`,
              hint: `Add the ${JSON.stringify(token.meta.job.id)} job to a module or remove the jobDependency() binding.`,
              moduleId: module.id,
              operationId: operation.id,
              path: `dependencies.${name}`,
            });
          }
        }
      }

      const lockBound = context.providerOwners.has(JOB_LOCK_PROVIDER_ID);
      for (const [jobId, { module, job }] of [...jobsById].sort(([left], [right]) =>
        left.localeCompare(right),
      )) {
        if (job.job.concurrency.mode === "single-runner") {
          if (!lockBound) {
            context.report({
              code: "SHIP_JOB_LOCK_PROVIDER_MISSING",
              message: `single-runner job ${JSON.stringify(jobId)} has no lock provider bound`,
              hint: `Bind a LockProvider to ${JSON.stringify(JOB_LOCK_PROVIDER_ID)} (for example advisoryLockProvider() or the adapter's Redis lock) so one runner per (jobId, key) is enforced across processes.`,
              moduleId: module.id,
              operationId: jobId,
              providerId: JOB_LOCK_PROVIDER_ID,
              path: "concurrency",
            });
          }
          if (!job.job.concurrency.keyed) {
            context.report({
              code: "SHIP_JOB_SINGLE_RUNNER_UNKEYED",
              severity: "warning",
              message:
                `single-runner job ${JSON.stringify(jobId)} runs on one global lock: ${job.job.concurrency.reason ?? ""}`.trimEnd(),
              hint: "Prefer concurrency.key(input) (for example the tenant) so independent keys run concurrently; keep reason only when one global runner is intended.",
              moduleId: module.id,
              operationId: jobId,
              path: "concurrency.key",
            });
          }
        }
        if (job.job.trigger.kind === "http" && !triggersByJobId.has(jobId)) {
          context.report({
            code: "SHIP_JOB_HTTP_TRIGGER_UNBOUND",
            message: `job ${JSON.stringify(jobId)} declares an http trigger but no trigger operation is composed into the application`,
            hint: "Add the operation from httpJobTrigger(job) (@sixthsummit/ship-hono) to a module or change the trigger kind.",
            moduleId: module.id,
            operationId: jobId,
            path: "trigger",
          });
        }
      }
    },
    projectGraph: (context) => {
      const enqueuedBy = new Map<string, string[]>();
      const operations: Record<string, readonly OperationJobGraphNode[]> = {};
      for (const operation of context.operationById.values()) {
        for (const token of Object.values(operation.dependencies)) {
          if (!isJobEnqueueDependencyToken(token)) continue;
          const list = enqueuedBy.get(token.meta.job.id) ?? [];
          list.push(operation.id);
          enqueuedBy.set(token.meta.job.id, list);
        }
        const nodes = projectOperationJob(operation);
        if (nodes.length > 0) operations[operation.id] = nodes;
      }
      const jobs: JobGraphNode[] = [...context.state.jobsById.values()]
        .sort((left, right) => left.job.id.localeCompare(right.job.id))
        .map(({ module, job }) => ({
          id: job.id,
          moduleId: module.id,
          trigger: projectTrigger(job.job.trigger),
          concurrency: { ...job.job.concurrency },
          retry: {
            attempts: job.job.retry.attempts,
            backoff: { ...job.job.retry.backoff },
          },
          ...(job.job.retention ? { retention: { ...job.job.retention } } : {}),
          transaction: job.job.transaction,
          effects: job.effects.map((effect) => effect.id).sort(),
          enqueues: Object.values(job.dependencies)
            .filter(isJobEnqueueDependencyToken)
            .map((token) => token.meta.job.id)
            .sort(),
          operations: {
            triggers: [...new Set(context.state.triggersByJobId.get(job.id) ?? [])].sort(),
            enqueuedBy: [...new Set(enqueuedBy.get(job.id) ?? [])].sort(),
          },
        }));

      const appProjection: Record<string, unknown> = { jobs };
      if (context.state.workers) appProjection.workers = context.state.workers;
      if (jobs.length === 0 && !context.state.workers && Object.keys(operations).length === 0) {
        return undefined;
      }
      return {
        ...(jobs.length > 0 || context.state.workers
          ? { app: appProjection as ExtensionJsonObject }
          : {}),
        ...(Object.keys(operations).length > 0
          ? { operations: operations as unknown as Record<string, ExtensionJsonValue> }
          : {}),
      };
    },
    bindDependency: async ({ operation, token, resolveProvider }) => {
      if (token.extensionRole === "lock") {
        const lockProvider = await resolveProvider(token.id);
        if (!isLockProvider(lockProvider)) {
          throw new OperationExecutionError(
            "SHIP_OPERATION_JOB_LOCK_PROVIDER_INVALID",
            `provider ${JSON.stringify(token.id)} did not create a lock provider`,
            { operationId: operation.id, providerId: token.id },
          );
        }
        return lockProvider;
      }
      const backend = await resolveProvider(JOB_BACKEND_ID);
      if (!isJobBackend(backend)) {
        throw new OperationExecutionError(
          "SHIP_OPERATION_JOB_BACKEND_INVALID",
          `provider ${JSON.stringify(JOB_BACKEND_ID)} did not create a job backend`,
          { operationId: operation.id, providerId: JOB_BACKEND_ID },
        );
      }
      if (isJobEnqueueDependencyToken(token)) {
        const enqueuer = createJobEnqueuer(token.meta.job, backend);
        return token.meta.adapt ? token.meta.adapt(enqueuer) : enqueuer;
      }
      return backend;
    },
    wrapExecution: async ({ operation, input, context, resolveProvider }, next) => {
      const lock = await acquireJobLock(operation, input, resolveProvider);
      if (lock?.status === "held") {
        return Object.freeze({
          ok: false as const,
          status: 409 as const,
          error: Object.freeze({
            code: "JOB_LOCK_HELD" as const,
            message: "Another runner holds the lock for this job key",
            details: Object.freeze({ jobId: operation.id, key: lock.key }),
          }),
          requestId: context.requestId,
        });
      }
      try {
        return await next();
      } finally {
        if (lock?.status === "acquired") await lock.release();
      }
    },
  });
}
