import type { AnyOutbox } from "@sixthsummit/ship-core";
import type { LockProvider } from "@sixthsummit/ship-jobs";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  createDrizzleIdempotencyStore,
  type DrizzleIdempotencyStore,
  type ShipIdempotencyTable,
  shipIdempotencyTable,
} from "./idempotency.js";
import { createDrizzleJobBackend, type DrizzleJobBackend } from "./job-backend.js";
import {
  type ShipJobControlTable,
  type ShipJobRunsTable,
  type ShipJobStateTable,
  shipJobControlTable,
  shipJobRunsTable,
  shipJobStateTable,
} from "./job-store.js";
import {
  createDrizzleMailLedger,
  type DrizzleMailLedger,
  type ShipMailSendsTable,
  shipMailSendsTable,
} from "./mail-ledger.js";
import {
  createDrizzleOutbox,
  type DrizzleOutbox,
  type ShipOutboxTable,
  shipOutboxTable,
} from "./outbox.js";
import { DrizzleRepositoryError } from "./repository-error.js";
import {
  createDrizzleAttachmentLedger,
  type DrizzleAttachmentLedger,
  type ShipStorageIntentsTable,
  type ShipStorageObjectsTable,
  type ShipStoragePurgesTable,
  shipStorageIntentsTable,
  shipStorageObjectsTable,
  shipStoragePurgesTable,
} from "./storage-ledger.js";
import {
  createDrizzleUnitOfWork,
  type DrizzleTransaction,
  type DrizzleUnitOfWork,
  type NestedUnitOfWorkPolicy,
  type UnitOfWorkCapabilities,
} from "./unit-of-work.js";
import {
  createDrizzleWebhookEventStore,
  type DrizzleWebhookEventStore,
  type ShipWebhookEventsTable,
  shipWebhookEventsTable,
} from "./webhook-events.js";

export interface ShipPostgresTablesOptions {
  /** Include `ship_outbox`. Defaults to `true`. */
  readonly outbox?: boolean;
  /** Include `ship_idempotency`. Defaults to `true`. */
  readonly idempotency?: boolean;
  /** Include `ship_webhook_events`. Defaults to `false`. */
  readonly webhooks?: boolean;
  /** Include job ledger tables (`true`, or `{ control: true }` to add `ship_job_control`). */
  readonly jobs?: boolean | { readonly control?: boolean };
  /** Include managed storage tables (`ship_storage_intents`, `objects`, `purges`). */
  readonly storage?: boolean;
  /** Include `ship_mail_sends`. */
  readonly mail?: boolean;
}

export interface ShipPostgresTables {
  readonly outbox?: ShipOutboxTable;
  readonly idempotency?: ShipIdempotencyTable;
  readonly webhooks?: ShipWebhookEventsTable;
  readonly jobRuns?: ShipJobRunsTable;
  readonly jobState?: ShipJobStateTable;
  readonly jobControl?: ShipJobControlTable;
  readonly storageIntents?: ShipStorageIntentsTable;
  readonly storageObjects?: ShipStorageObjectsTable;
  readonly storagePurges?: ShipStoragePurgesTable;
  readonly mailSends?: ShipMailSendsTable;
}

/**
 * Convenience helper that declares Ship's standard PostgreSQL adapter tables
 * in one call using their default table names.
 */
export function shipPostgresTables(options: ShipPostgresTablesOptions = {}): ShipPostgresTables {
  const includeOutbox = options.outbox ?? true;
  const includeIdempotency = options.idempotency ?? true;
  const includeJobs = Boolean(options.jobs);
  const includeJobControl =
    typeof options.jobs === "object" && options.jobs !== null && options.jobs.control === true;
  return Object.freeze({
    ...(includeOutbox ? { outbox: shipOutboxTable() } : {}),
    ...(includeIdempotency ? { idempotency: shipIdempotencyTable() } : {}),
    ...(options.webhooks ? { webhooks: shipWebhookEventsTable() } : {}),
    ...(includeJobs ? { jobRuns: shipJobRunsTable(), jobState: shipJobStateTable() } : {}),
    ...(includeJobControl ? { jobControl: shipJobControlTable() } : {}),
    ...(options.storage
      ? {
          storageIntents: shipStorageIntentsTable(),
          storageObjects: shipStorageObjectsTable(),
          storagePurges: shipStoragePurgesTable(),
        }
      : {}),
    ...(options.mail ? { mailSends: shipMailSendsTable() } : {}),
  });
}

export interface ShipPostgresClosable {
  end(): Promise<void>;
}

export interface ShipPostgresUnitOfWorkOption<
  TSchema extends Record<string, unknown>,
  TCapabilities extends UnitOfWorkCapabilities,
> {
  readonly id: string;
  readonly create: (transaction: DrizzleTransaction<TSchema>) => TCapabilities;
  readonly nested?: NestedUnitOfWorkPolicy;
}

export interface ShipPostgresOutboxOption<TOutboxes extends Readonly<Record<string, AnyOutbox>>> {
  readonly table?: ShipOutboxTable;
  readonly outboxes: TOutboxes;
}

export interface ShipPostgresIdempotencyOption {
  readonly table?: ShipIdempotencyTable;
}

export interface ShipPostgresWebhooksOption {
  readonly table?: ShipWebhookEventsTable;
  /** Defaults to `options.outbox.table` when provided. */
  readonly outboxTable?: ShipOutboxTable;
  /** Defaults to `options.idempotency.table` when provided. */
  readonly idempotencyTable?: ShipIdempotencyTable;
}

export interface ShipPostgresJobsOption {
  readonly table?: ShipJobRunsTable;
  readonly stateTable?: ShipJobStateTable;
  readonly controlTable?: ShipJobControlTable;
  readonly lockProvider?: LockProvider;
  readonly pollIntervalMs?: number;
  readonly queueDepthLimit?: number;
  readonly maxInFlight?: number;
  readonly clock?: () => Date;
}

export interface ShipPostgresStorageOption {
  readonly intents?: ShipStorageIntentsTable;
  readonly objects?: ShipStorageObjectsTable;
  readonly purges?: ShipStoragePurgesTable;
}

export interface ShipPostgresMailOption {
  readonly table?: ShipMailSendsTable;
}

export interface ShipPostgresStackOptions<
  TSchema extends Record<string, unknown> = Record<string, unknown>,
  TCapabilities extends UnitOfWorkCapabilities = UnitOfWorkCapabilities,
  TOutboxes extends Readonly<Record<string, AnyOutbox>> = Readonly<Record<string, AnyOutbox>>,
> {
  readonly database: NodePgDatabase<TSchema>;
  /** Optional underlying pool ended by `close()`. */
  readonly pool?: ShipPostgresClosable;
  /** Shared clock forwarded to time-aware adapters (such as `jobs`) unless overridden. */
  readonly clock?: () => Date;
  readonly unitOfWork?: ShipPostgresUnitOfWorkOption<TSchema, TCapabilities>;
  readonly outbox?: ShipPostgresOutboxOption<TOutboxes>;
  readonly idempotency?: boolean | ShipPostgresIdempotencyOption;
  readonly webhooks?: boolean | ShipPostgresWebhooksOption;
  readonly jobs?: boolean | ShipPostgresJobsOption;
  readonly storage?: boolean | ShipPostgresStorageOption;
  readonly mail?: boolean | ShipPostgresMailOption;
}

export type ShipPostgresStack<
  TSchema extends Record<string, unknown> = Record<string, unknown>,
  TCapabilities extends UnitOfWorkCapabilities = UnitOfWorkCapabilities,
  TOutboxes extends Readonly<Record<string, AnyOutbox>> = Readonly<Record<string, AnyOutbox>>,
  TOptions extends ShipPostgresStackOptions<
    TSchema,
    TCapabilities,
    TOutboxes
  > = ShipPostgresStackOptions<TSchema, TCapabilities, TOutboxes>,
> = Readonly<
  (TOptions["unitOfWork"] extends ShipPostgresUnitOfWorkOption<TSchema, TCapabilities>
    ? { readonly unitOfWork: DrizzleUnitOfWork<TCapabilities> }
    : { readonly unitOfWork?: undefined }) &
    (TOptions["outbox"] extends ShipPostgresOutboxOption<TOutboxes>
      ? { readonly outboxes: { readonly [TKey in keyof TOutboxes]: DrizzleOutbox } }
      : { readonly outboxes?: undefined }) &
    (TOptions["idempotency"] extends true | ShipPostgresIdempotencyOption
      ? { readonly idempotency: DrizzleIdempotencyStore }
      : { readonly idempotency?: undefined }) &
    (TOptions["webhooks"] extends true | ShipPostgresWebhooksOption
      ? { readonly webhookEvents: DrizzleWebhookEventStore }
      : { readonly webhookEvents?: undefined }) &
    (TOptions["jobs"] extends true | ShipPostgresJobsOption
      ? { readonly jobs: DrizzleJobBackend; readonly locks: LockProvider }
      : { readonly jobs?: undefined; readonly locks?: undefined }) &
    (TOptions["storage"] extends true | ShipPostgresStorageOption
      ? { readonly attachmentLedger: DrizzleAttachmentLedger }
      : { readonly attachmentLedger?: undefined }) &
    (TOptions["mail"] extends true | ShipPostgresMailOption
      ? { readonly mailLedger: DrizzleMailLedger }
      : { readonly mailLedger?: undefined }) & {
      /** Registers cleanup run before `pool.end()` during `close()` (LIFO order). */
      readonly onBeforeClose: (hook: () => void | Promise<void>) => void;
      /** Idempotently runs shutdown hooks and ends `pool` when provided. */
      readonly close: () => Promise<void>;
    }
>;

/**
 * Wires Ship's Drizzle PostgreSQL adapters (unit of work, outboxes, idempotency,
 * webhook events, jobs + advisory locks, attachment ledger, mail ledger) from
 * one configuration object with shared table references, clock propagation, and
 * idempotent shutdown.
 */
export function createShipPostgresStack<
  TSchema extends Record<string, unknown>,
  TCapabilities extends UnitOfWorkCapabilities = UnitOfWorkCapabilities,
  TOutboxes extends Readonly<Record<string, AnyOutbox>> = Readonly<Record<never, AnyOutbox>>,
  const TOptions extends ShipPostgresStackOptions<
    TSchema,
    TCapabilities,
    TOutboxes
  > = ShipPostgresStackOptions<TSchema, TCapabilities, TOutboxes>,
>(
  options: ShipPostgresStackOptions<TSchema, TCapabilities, TOutboxes> & TOptions,
): ShipPostgresStack<TSchema, TCapabilities, TOutboxes, TOptions> {
  if (!options || typeof options !== "object" || !options.database) {
    throw new DrizzleRepositoryError(
      "SHIP_DRIZZLE_STACK_INVALID",
      "createShipPostgresStack requires a Drizzle database instance",
      { field: "database" },
    );
  }
  const database = options.database;
  const outboxOption = options.outbox;
  const idempotencyOption =
    options.idempotency === true ? {} : options.idempotency ? options.idempotency : undefined;
  const webhooksOption =
    options.webhooks === true ? {} : options.webhooks ? options.webhooks : undefined;
  const jobsOption = options.jobs === true ? {} : options.jobs ? options.jobs : undefined;
  const storageOption =
    options.storage === true ? {} : options.storage ? options.storage : undefined;
  const mailOption = options.mail === true ? {} : options.mail ? options.mail : undefined;

  const unitOfWork = options.unitOfWork
    ? createDrizzleUnitOfWork({
        id: options.unitOfWork.id,
        database,
        create: options.unitOfWork.create,
        ...(options.unitOfWork.nested ? { nested: options.unitOfWork.nested } : {}),
      })
    : undefined;

  const outboxes = outboxOption
    ? Object.freeze(
        Object.fromEntries(
          Object.entries(outboxOption.outboxes).map(([key, outbox]) => [
            key,
            createDrizzleOutbox({
              outbox,
              database,
              ...(outboxOption.table ? { table: outboxOption.table } : {}),
            }),
          ]),
        ),
      )
    : undefined;

  const idempotency = idempotencyOption
    ? createDrizzleIdempotencyStore({
        database,
        ...(idempotencyOption.table ? { table: idempotencyOption.table } : {}),
      })
    : undefined;

  const sharedOutboxTable = webhooksOption?.outboxTable ?? outboxOption?.table;
  const sharedIdempotencyTable = webhooksOption?.idempotencyTable ?? idempotencyOption?.table;
  const webhookEvents = webhooksOption
    ? createDrizzleWebhookEventStore({
        database,
        ...(webhooksOption.table ? { table: webhooksOption.table } : {}),
        ...(sharedOutboxTable ? { outboxTable: sharedOutboxTable } : {}),
        ...(sharedIdempotencyTable ? { idempotencyTable: sharedIdempotencyTable } : {}),
      })
    : undefined;

  const jobsClock = jobsOption?.clock ?? options.clock;
  const jobs = jobsOption
    ? createDrizzleJobBackend({
        database,
        ...(jobsOption.table ? { table: jobsOption.table } : {}),
        ...(jobsOption.stateTable ? { stateTable: jobsOption.stateTable } : {}),
        ...(jobsOption.controlTable ? { controlTable: jobsOption.controlTable } : {}),
        ...(jobsOption.lockProvider ? { lockProvider: jobsOption.lockProvider } : {}),
        ...(jobsOption.pollIntervalMs !== undefined
          ? { pollIntervalMs: jobsOption.pollIntervalMs }
          : {}),
        ...(jobsOption.queueDepthLimit !== undefined
          ? { queueDepthLimit: jobsOption.queueDepthLimit }
          : {}),
        ...(jobsOption.maxInFlight !== undefined ? { maxInFlight: jobsOption.maxInFlight } : {}),
        ...(jobsClock ? { clock: jobsClock } : {}),
      })
    : undefined;

  const attachmentLedger = storageOption
    ? createDrizzleAttachmentLedger({
        database,
        ...(storageOption.intents ? { intents: storageOption.intents } : {}),
        ...(storageOption.objects ? { objects: storageOption.objects } : {}),
        ...(storageOption.purges ? { purges: storageOption.purges } : {}),
      })
    : undefined;

  const mailLedger = mailOption
    ? createDrizzleMailLedger({
        database,
        ...(mailOption.table ? { table: mailOption.table } : {}),
      })
    : undefined;

  const beforeCloseHooks: Array<() => void | Promise<void>> = [];
  let closing: Promise<void> | undefined;

  const onBeforeClose = (hook: () => void | Promise<void>): void => {
    if (closing) {
      throw new DrizzleRepositoryError(
        "SHIP_DRIZZLE_STACK_INVALID",
        "cannot register onBeforeClose hook after close() has started",
        { field: "onBeforeClose" },
      );
    }
    if (typeof hook !== "function") {
      throw new DrizzleRepositoryError(
        "SHIP_DRIZZLE_STACK_INVALID",
        "onBeforeClose expects a function",
        { field: "onBeforeClose" },
      );
    }
    beforeCloseHooks.push(hook);
  };

  const close = (): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
      const errors: unknown[] = [];
      for (const hook of [...beforeCloseHooks].reverse()) {
        try {
          await hook();
        } catch (error) {
          errors.push(error);
        }
      }
      if (options.pool) {
        try {
          await options.pool.end();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) {
        throw new AggregateError(errors, "Failed to close one or more PostgreSQL stack resources");
      }
    })();
    return closing;
  };

  return Object.freeze({
    ...(unitOfWork ? { unitOfWork } : {}),
    ...(outboxes ? { outboxes } : {}),
    ...(idempotency ? { idempotency } : {}),
    ...(webhookEvents ? { webhookEvents } : {}),
    ...(jobs ? { jobs, locks: jobs.lockProvider } : {}),
    ...(attachmentLedger ? { attachmentLedger } : {}),
    ...(mailLedger ? { mailLedger } : {}),
    onBeforeClose,
    close,
  }) as unknown as ShipPostgresStack<TSchema, TCapabilities, TOutboxes, TOptions>;
}
