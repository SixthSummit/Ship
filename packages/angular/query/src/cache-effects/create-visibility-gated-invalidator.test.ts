import { QueryClient } from '@tanstack/angular-query-experimental';
import { describe, expect, it, vi } from 'vitest';
import { QUERY_STALE } from '../browser-provider/query-stale-tiers';
import type { ShipQueryContext } from '../browser-provider/ship-query-context';
import { createShipQueryKey } from '../keys/create-ship-query-key';
import { createShipQueryScope } from '../scope/create-ship-query-scope';
import { createVisibilityGatedInvalidator } from './create-visibility-gated-invalidator';

interface FakeDoc {
  visibilityState: DocumentVisibilityState;
  listeners: Set<() => void>;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  setVisibility(next: DocumentVisibilityState): void;
}

function makeFakeDoc(initial: DocumentVisibilityState = 'visible'): FakeDoc {
  const listeners = new Set<() => void>();
  const doc: FakeDoc = {
    visibilityState: initial,
    listeners,
    addEventListener: vi.fn((_event: string, listener: () => void) => {
      listeners.add(listener);
    }),
    removeEventListener: vi.fn((_event: string, listener: () => void) => {
      listeners.delete(listener);
    }),
    setVisibility(next) {
      doc.visibilityState = next;
      for (const listener of [...listeners]) listener();
    },
  };
  return doc;
}

function makeContext(scopeKey = 'tenant:acme'): ShipQueryContext {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const scope = createShipQueryScope({ namespace: 'app@1', scopeKey, cache: queryClient });
  return Object.freeze({ queryClient, scope });
}

function makeTimers() {
  let nextId = 1;
  const tasks = new Map<number, () => void>();
  return {
    tasks,
    setTimer: (fn: () => void) => {
      const id = nextId++;
      tasks.set(id, fn);
      return id;
    },
    clearTimer: (handle: unknown) => {
      tasks.delete(handle as number);
    },
    runAll: () => {
      const pending = [...tasks.entries()];
      tasks.clear();
      for (const [, fn] of pending) fn();
    },
  };
}

describe('QUERY_STALE', () => {
  it('exposes frozen freshness tiers', () => {
    expect(QUERY_STALE).toEqual({
      REALTIME: 5_000,
      DEFAULT: 30_000,
      MODERATE: 120_000,
      STATIC: 600_000,
    });
    expect(Object.isFrozen(QUERY_STALE)).toBe(true);
  });
});

describe('createVisibilityGatedInvalidator', () => {
  it('coalesces burst invalidations into a single debounced call', async () => {
    const context = makeContext();
    const doc = makeFakeDoc('visible');
    const timers = makeTimers();
    const invalidate = vi.spyOn(context.queryClient, 'invalidateQueries').mockResolvedValue();
    const exactKey = createShipQueryKey(
      {
        operationId: 'items.list',
        safety: 'safe',
        inputKey: () => ({}),
        variantKey: 'default',
      },
      {},
      context.scope.capture(),
      'finite'
    );
    const invalidator = createVisibilityGatedInvalidator(context, {
      debounceMs: 100,
      document: doc,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    invalidator.schedule([{ kind: 'operation', operationId: 'items.list' }]);
    invalidator.schedule([
      { kind: 'operation', operationId: 'items.list' },
      { kind: 'exact', key: exactKey },
    ]);
    expect(invalidate).not.toHaveBeenCalled();

    timers.runAll();
    await Promise.resolve();
    expect(invalidate).toHaveBeenCalledTimes(1);
    invalidator.dispose();
  });

  it('defers invalidations while hidden and flushes once when the tab becomes visible', async () => {
    const context = makeContext();
    const doc = makeFakeDoc('hidden');
    const timers = makeTimers();
    const invalidate = vi.spyOn(context.queryClient, 'invalidateQueries').mockResolvedValue();
    const invalidator = createVisibilityGatedInvalidator(context, {
      debounceMs: 50,
      document: doc,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    invalidator.schedule([{ kind: 'operation', operationId: 'orders.list' }]);
    expect(timers.tasks.size).toBe(0);
    expect(doc.addEventListener).toHaveBeenCalledTimes(1);
    expect(invalidate).not.toHaveBeenCalled();

    doc.setVisibility('visible');
    expect(doc.removeEventListener).toHaveBeenCalledTimes(1);
    expect(timers.tasks.size).toBe(1);

    timers.runAll();
    await Promise.resolve();
    expect(invalidate).toHaveBeenCalledTimes(1);
    invalidator.dispose();
  });

  it('drops queued invalidations if the scope rotates before flush', async () => {
    const context = makeContext();
    const doc = makeFakeDoc('hidden');
    const timers = makeTimers();
    const invalidate = vi.spyOn(context.queryClient, 'invalidateQueries').mockResolvedValue();
    const invalidator = createVisibilityGatedInvalidator(context, {
      document: doc,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    invalidator.schedule([{ kind: 'operation', operationId: 'orders.list' }]);
    await context.scope.destroy();

    await expect(invalidator.flush()).resolves.toBe(false);
    expect(invalidate).not.toHaveBeenCalled();
    invalidator.dispose();
  });

  it('cleans up timers/listeners on dispose and routes flush errors to onError', async () => {
    const context = makeContext();
    const doc = makeFakeDoc('hidden');
    const timers = makeTimers();
    const onError = vi.fn();
    const failure = new Error('cache invalidate failed');
    vi.spyOn(context.queryClient, 'invalidateQueries').mockRejectedValueOnce(failure);
    const invalidator = createVisibilityGatedInvalidator(context, {
      document: doc,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      onError,
    });

    invalidator.schedule([{ kind: 'operation', operationId: 'orders.list' }]);
    await expect(invalidator.flush()).resolves.toBe(false);
    expect(onError).toHaveBeenCalledWith(failure);

    invalidator.schedule([{ kind: 'operation', operationId: 'orders.list' }]);
    invalidator.dispose();
    expect(doc.removeEventListener).toHaveBeenCalled();
    invalidator.schedule([{ kind: 'operation', operationId: 'orders.list' }]);
    await expect(invalidator.flush()).resolves.toBe(false);
  });

  it('validates debounceMs and flushes normally without a DOM document', async () => {
    const context = makeContext();
    const timers = makeTimers();
    const invalidate = vi.spyOn(context.queryClient, 'invalidateQueries').mockResolvedValue();

    expect(() => createVisibilityGatedInvalidator(context, { debounceMs: -1 })).toThrow(TypeError);
    expect(() => createVisibilityGatedInvalidator(context, { debounceMs: Number.NaN })).toThrow(
      TypeError
    );

    const invalidator = createVisibilityGatedInvalidator(context, {
      document: null,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    invalidator.schedule([{ kind: 'operation', operationId: 'orders.list' }]);
    expect(timers.tasks.size).toBe(1);
    timers.runAll();
    await Promise.resolve();
    expect(invalidate).toHaveBeenCalledTimes(1);
    invalidator.dispose();
  });

  it('ignores calls where all targets are filtered out without scheduling timers or listeners', async () => {
    const context = makeContext();
    const doc = makeFakeDoc('hidden');
    const timers = makeTimers();
    const invalidator = createVisibilityGatedInvalidator(context, {
      document: doc,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    invalidator.schedule([{ kind: 'operation', operationId: '' }]);
    expect(timers.tasks.size).toBe(0);
    expect(doc.addEventListener).not.toHaveBeenCalled();
    await expect(invalidator.flush()).resolves.toBe(false);
    invalidator.dispose();
  });
});
