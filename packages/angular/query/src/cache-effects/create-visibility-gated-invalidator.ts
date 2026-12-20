import { hashKey } from '@tanstack/angular-query-experimental';
import type { ShipQueryContext } from '../browser-provider/ship-query-context';
import type { ShipQueryScopeSnapshot } from '../keys/ship-query-key';
import { invalidateShipQueries } from './invalidate-ship-queries';
import type { ShipQueryInvalidationTarget } from './ship-query-invalidation-target';

type VisibilityDocument = Pick<
  Document,
  'visibilityState' | 'addEventListener' | 'removeEventListener'
>;

export interface ShipVisibilityGatedInvalidatorOptions {
  readonly debounceMs?: number;
  readonly document?: VisibilityDocument | null;
  readonly setTimer?: (handler: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  readonly onError?: (error: unknown) => void;
}

export interface ShipVisibilityGatedInvalidator {
  schedule(targets: readonly ShipQueryInvalidationTarget[]): void;
  flush(): Promise<boolean>;
  dispose(): void;
}

/** Coalesce burst invalidations and defer refetches while the browser tab is hidden. */
export function createVisibilityGatedInvalidator(
  context: ShipQueryContext,
  options: ShipVisibilityGatedInvalidatorOptions = {}
): ShipVisibilityGatedInvalidator {
  const debounceMs = options.debounceMs ?? 250;
  if (typeof debounceMs !== 'number' || !Number.isFinite(debounceMs) || debounceMs < 0) {
    throw new TypeError('Invalidation debounceMs must be a finite non-negative number.');
  }
  const doc =
    options.document !== undefined
      ? options.document
      : typeof globalThis.document !== 'undefined'
        ? globalThis.document
        : null;
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? (handle => clearTimeout(handle as never));

  let disposed = false;
  let listening = false;
  let timer: unknown;
  let queuedScope: ShipQueryScopeSnapshot | undefined;
  const pendingOperations = new Set<string>();
  const pendingExact = new Map<string, ShipQueryInvalidationTarget>();

  const clearPendingTimer = (): void => {
    if (timer === undefined) return;
    clearTimer(timer);
    timer = undefined;
  };
  const detachListener = (): void => {
    if (!listening || !doc) return;
    doc.removeEventListener('visibilitychange', onVisibilityChange);
    listening = false;
  };
  const clearQueue = (): void => {
    queuedScope = undefined;
    pendingOperations.clear();
    pendingExact.clear();
  };
  const isHidden = (): boolean => doc?.visibilityState === 'hidden';
  const flush = async (): Promise<boolean> => {
    clearPendingTimer();
    if (disposed || queuedScope === undefined) return false;
    const scope = queuedScope;
    const targets: ShipQueryInvalidationTarget[] = [
      ...[...pendingOperations].map(operationId => ({ kind: 'operation' as const, operationId })),
      ...pendingExact.values(),
    ];
    clearQueue();
    detachListener();
    if (!context.scope.isCurrent(scope) || targets.length === 0) return false;
    try {
      return await invalidateShipQueries(context, targets, scope);
    } catch (error: unknown) {
      options.onError?.(error);
      return false;
    }
  };
  const scheduleTimer = (): void => {
    clearPendingTimer();
    timer = setTimer(() => {
      timer = undefined;
      void flush();
    }, debounceMs);
  };
  const onVisibilityChange = (): void => {
    if (disposed || isHidden()) return;
    detachListener();
    if (queuedScope !== undefined) scheduleTimer();
  };
  const ensureListener = (): void => {
    if (listening || !doc) return;
    doc.addEventListener('visibilitychange', onVisibilityChange);
    listening = true;
  };

  return Object.freeze({
    schedule(targets: readonly ShipQueryInvalidationTarget[]): void {
      if (disposed || targets.length === 0) return;
      const validTargets = targets.filter(
        target =>
          (target.kind === 'operation' && target.operationId.length > 0) || target.kind === 'exact'
      );
      if (validTargets.length === 0) return;
      const scope = context.scope.capture();
      if (!context.scope.isCurrent(scope)) return;
      if (queuedScope !== undefined && !context.scope.isCurrent(queuedScope)) clearQueue();
      if (
        queuedScope !== undefined &&
        (queuedScope.namespace !== scope.namespace ||
          queuedScope.scopeKey !== scope.scopeKey ||
          queuedScope.generation !== scope.generation)
      ) {
        clearQueue();
      }
      queuedScope = scope;
      for (const target of validTargets) {
        if (target.kind === 'operation') {
          pendingOperations.add(target.operationId);
        } else {
          pendingExact.set(hashKey(target.key), target);
        }
      }
      if (isHidden()) {
        clearPendingTimer();
        ensureListener();
        return;
      }
      scheduleTimer();
    },
    flush,
    dispose(): void {
      disposed = true;
      clearPendingTimer();
      clearQueue();
      detachListener();
    },
  });
}
