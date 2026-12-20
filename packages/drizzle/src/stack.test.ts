import { defineOutbox, effectDependency, outboxIntent } from "@sixthsummit/ship-core";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createShipPostgresStack, shipPostgresTables } from "./stack.js";

const fakeDb = {
  transaction: async () => undefined,
} as unknown as NodePgDatabase<Record<string, unknown>>;
const notifier = effectDependency<{ send(): Promise<void> }>("alpha.notifier", {
  delivery: "immediate",
});
const syncer = effectDependency<{ sync(): Promise<void> }>("beta.syncer", {
  delivery: "immediate",
});
const alphaOutbox = defineOutbox({
  id: "alpha.outbox",
  intents: {
    notify: outboxIntent({
      payload: z.object({ id: z.string() }),
      effect: notifier,
      perform: () => undefined,
    }),
  },
});
const betaOutbox = defineOutbox({
  id: "beta.outbox",
  intents: {
    sync: outboxIntent({
      payload: z.object({ id: z.string() }),
      effect: syncer,
      perform: () => undefined,
    }),
  },
});

describe("shipPostgresTables", () => {
  it("declares outbox and idempotency by default and opts into battery tables", () => {
    const minimal = shipPostgresTables();
    expect(Object.keys(minimal).sort()).toEqual(["idempotency", "outbox"]);

    const full = shipPostgresTables({
      webhooks: true,
      jobs: { control: true },
      storage: true,
      mail: true,
    });
    expect(Object.keys(full).sort()).toEqual([
      "idempotency",
      "jobControl",
      "jobRuns",
      "jobState",
      "mailSends",
      "outbox",
      "storageIntents",
      "storageObjects",
      "storagePurges",
      "webhooks",
    ]);
  });
});

describe("createShipPostgresStack", () => {
  it("rejects missing database instances with SHIP_DRIZZLE_STACK_INVALID", () => {
    expect(() =>
      createShipPostgresStack({ database: undefined as unknown as typeof fakeDb }),
    ).toThrow(expect.objectContaining({ code: "SHIP_DRIZZLE_STACK_INVALID", field: "database" }));
  });

  it("wires unit of work, shared outboxes, idempotency, webhooks, jobs, locks, storage, and mail", () => {
    const tables = shipPostgresTables({
      webhooks: true,
      jobs: { control: true },
      storage: true,
      mail: true,
    });
    const clock = () => new Date("2026-09-04T12:00:00.000Z");
    const stack = createShipPostgresStack({
      database: fakeDb,
      clock,
      unitOfWork: {
        id: "database.app",
        create: () => ({ ok: true }),
      },
      outbox: {
        ...(tables.outbox ? { table: tables.outbox } : {}),
        outboxes: { alpha: alphaOutbox, beta: betaOutbox },
      },
      idempotency: { ...(tables.idempotency ? { table: tables.idempotency } : {}) },
      webhooks: { ...(tables.webhooks ? { table: tables.webhooks } : {}) },
      jobs: {
        ...(tables.jobRuns ? { table: tables.jobRuns } : {}),
        ...(tables.jobState ? { stateTable: tables.jobState } : {}),
        ...(tables.jobControl ? { controlTable: tables.jobControl } : {}),
        pollIntervalMs: 50,
      },
      storage: {
        ...(tables.storageIntents ? { intents: tables.storageIntents } : {}),
        ...(tables.storageObjects ? { objects: tables.storageObjects } : {}),
        ...(tables.storagePurges ? { purges: tables.storagePurges } : {}),
      },
      mail: { ...(tables.mailSends ? { table: tables.mailSends } : {}) },
    });

    expect(stack.unitOfWork.id).toBe("database.app");
    expect(stack.outboxes.alpha.table).toBe(tables.outbox);
    expect(stack.outboxes.beta.table).toBe(tables.outbox);
    expect(stack.idempotency.table).toBe(tables.idempotency);
    expect(stack.webhookEvents.table).toBe(tables.webhooks);
    expect(stack.jobs.table).toBe(tables.jobRuns);
    expect(stack.jobs.stateTable).toBe(tables.jobState);
    expect(stack.jobs.controlTable).toBe(tables.jobControl);
    expect(stack.locks).toBe(stack.jobs.lockProvider);
    expect(stack.attachmentLedger.tables.objects).toBe(tables.storageObjects);
    expect(stack.mailLedger.table).toBe(tables.mailSends);
  });

  it("runs onBeforeClose hooks LIFO before ending the pool and is idempotent", async () => {
    const events: string[] = [];
    const pool = {
      end: vi.fn(async () => {
        events.push("pool.end");
      }),
    };
    const stack = createShipPostgresStack({ database: fakeDb, pool });
    stack.onBeforeClose(async () => {
      events.push("hook-1");
    });
    stack.onBeforeClose(async () => {
      events.push("hook-2");
    });

    await Promise.all([stack.close(), stack.close()]);
    expect(events).toEqual(["hook-2", "hook-1", "pool.end"]);
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it("still ends the pool when a before-close hook throws and rethrows the failure", async () => {
    const pool = { end: vi.fn(async () => undefined) };
    const stack = createShipPostgresStack({ database: fakeDb, pool });
    stack.onBeforeClose(() => {
      throw new Error("worker stop failed");
    });

    await expect(stack.close()).rejects.toThrow("worker stop failed");
    expect(pool.end).toHaveBeenCalledTimes(1);
    expect(() => stack.onBeforeClose(() => undefined)).toThrow(
      expect.objectContaining({ code: "SHIP_DRIZZLE_STACK_INVALID" }),
    );
  });
});
