/**
 * Phone build only. A phone browser freezes a page that is not on screen
 * (screen locked, another app in front) and drops its network requests. A
 * request that fails after that has not been refused by anyone: it was cut off.
 * So when `task` fails and the page was hidden at some point while it ran, it
 * is run once more as soon as the page is visible again.
 *
 * A failure with the page visible the whole time is rethrown untouched, and so
 * is a second failure: this never loops. `shouldRetry` keeps out the failures
 * that are an answer (a refused key, a rate limit): the page being hidden did
 * not cause those, and a second run would only pay for the same refusal.
 *
 * The second run waits `settleMs` after the page is back: a phone that was
 * just unlocked rejoins its network a moment later than it shows the page.
 */
export interface VisibilitySource {
  readonly visibilityState: string;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

function untilVisible(page: VisibilitySource, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = (finish: () => void) => {
      page.removeEventListener('visibilitychange', onChange);
      signal.removeEventListener('abort', onAbort);
      finish();
    };
    const onChange = () => {
      if (page.visibilityState === 'visible') done(resolve);
    };
    const onAbort = () => done(() => reject(signal.reason));
    if (signal.aborted) return reject(signal.reason);
    if (page.visibilityState === 'visible') return resolve();
    page.addEventListener('visibilitychange', onChange);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function settle(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function retryOnceAfterHidden<T>(
  task: () => Promise<T>,
  options: {
    signal: AbortSignal;
    page?: VisibilitySource;
    shouldRetry: (error: unknown) => boolean;
    /** Called once the second run is certain, so the screen can say why it restarts. */
    onRetry?: () => void;
    settleMs?: number;
  },
): Promise<T> {
  const page = options.page ?? document;
  let wasHidden = page.visibilityState !== 'visible';
  const note = () => {
    if (page.visibilityState !== 'visible') wasHidden = true;
  };
  page.addEventListener('visibilitychange', note);
  try {
    return await task();
  } catch (error) {
    if (options.signal.aborted || !wasHidden || !options.shouldRetry(error)) throw error;
  } finally {
    page.removeEventListener('visibilitychange', note);
  }
  await untilVisible(page, options.signal);
  options.onRetry?.();
  await settle(options.settleMs ?? 1_000, options.signal);
  return task();
}
