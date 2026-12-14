import { useCallback, useEffect, useRef, useState } from 'react';

export interface SummaryRun {
  /** A summary request is in flight. */
  running: boolean;
  /** Whole seconds since the request started; 0 when idle. */
  elapsedSec: number;
  /**
   * Run one summary request. `task` gets the signal that `cancel` aborts.
   * Resolves to 'cancelled' when the user cancelled, so the caller can tell
   * that apart from a failure, which is rethrown.
   */
  start: <T>(task: (signal: AbortSignal) => Promise<T>) => Promise<T | 'cancelled'>;
  cancel: () => void;
}

/** `promise`, unless `signal` aborts first; for awaits that take no signal themselves. */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * State for one cancellable summary request. A summary can take minutes, so
 * the user is shown how long it has been running and can always stop it.
 */
export function useSummaryRun(): SummaryRun {
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const controller = useRef<AbortController | null>(null);

  useEffect(() => {
    if (startedAt === null) return;
    const timer = setInterval(
      () => setElapsedSec(Math.floor((Date.now() - startedAt) / 1000)),
      1000,
    );
    return () => clearInterval(timer);
  }, [startedAt]);

  // Leaving the screen ends the request instead of letting it run unseen.
  useEffect(() => () => controller.current?.abort(), []);

  const start = useCallback(async <T>(task: (signal: AbortSignal) => Promise<T>) => {
    controller.current?.abort();
    const own = new AbortController();
    controller.current = own;
    setElapsedSec(0);
    setStartedAt(Date.now());
    try {
      return await task(own.signal);
    } catch (error) {
      if (own.signal.aborted) return 'cancelled' as const;
      throw error;
    } finally {
      if (controller.current === own) {
        controller.current = null;
        setStartedAt(null);
        setElapsedSec(0);
      }
    }
  }, []);

  const cancel = useCallback(() => controller.current?.abort(), []);

  return { running: startedAt !== null, elapsedSec, start, cancel };
}
