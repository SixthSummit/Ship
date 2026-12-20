import { firstValueFrom, type Observable, type Subscription } from 'rxjs';

function createAbortError(): DOMException {
  return new DOMException('Request aborted', 'AbortError');
}

/** Resolve an Observable like `firstValueFrom`, cancelling the subscription when `signal` aborts. */
export function firstValueFromWithAbort<T>(
  source: Observable<T>,
  signal?: AbortSignal
): Promise<T> {
  if (!signal) return firstValueFrom(source);
  if (signal.aborted) return Promise.reject(createAbortError());
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let subscription: Subscription | undefined;
    const cancel = (): void => {
      subscription?.unsubscribe();
      subscription = undefined;
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cancel();
      reject(createAbortError());
    };
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort);
    };
    subscription = source.subscribe({
      next: value => {
        if (settled) return;
        settled = true;
        cleanup();
        cancel();
        resolve(value);
      },
      error: (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
      complete: () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('Observable completed without emitting a value'));
      },
    });
    if (settled) {
      cancel();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}
