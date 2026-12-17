import { describe, expect, it, vi } from 'vitest';
import { retryOnceAfterHidden, type VisibilitySource } from './retry-after-hidden.js';

function fakePage(initial: 'visible' | 'hidden' = 'visible') {
  const listeners = new Set<() => void>();
  const page = {
    visibilityState: initial as string,
    addEventListener: (_type: 'visibilitychange', listener: () => void) => {
      listeners.add(listener);
    },
    removeEventListener: (_type: 'visibilitychange', listener: () => void) => {
      listeners.delete(listener);
    },
  };
  const set = (state: 'visible' | 'hidden') => {
    page.visibilityState = state;
    [...listeners].forEach((listener) => listener());
  };
  return { page: page as VisibilitySource, set, listeners };
}

const retryAll = { shouldRetry: () => true, settleMs: 0 };

describe('retryOnceAfterHidden', () => {
  it('rethrows a failure that is an answer, even when the page was hidden', async () => {
    const { page, set } = fakePage();
    let fail!: (error: Error) => void;
    const task = vi.fn().mockImplementation(() => new Promise((_r, reject) => (fail = reject)));
    const shouldRetry = vi.fn().mockReturnValue(false);
    const run = retryOnceAfterHidden(task, {
      signal: new AbortController().signal,
      page,
      shouldRetry,
      settleMs: 0,
    });
    set('hidden');
    set('visible');
    const refused = new Error('key refused');
    fail(refused);
    await expect(run).rejects.toBe(refused);
    expect(shouldRetry).toHaveBeenCalledWith(refused);
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('counts a page that was already hidden when the run started', async () => {
    const { page, set } = fakePage('hidden');
    const task = vi
      .fn()
      .mockRejectedValueOnce(new Error('Load failed'))
      .mockResolvedValueOnce('ok');
    const run = retryOnceAfterHidden(task, {
      signal: new AbortController().signal,
      page,
      ...retryAll,
    });
    await Promise.resolve();
    await Promise.resolve();
    set('visible');
    await expect(run).resolves.toBe('ok');
    expect(task).toHaveBeenCalledTimes(2);
  });

  it('can be cancelled while it lets the network settle before the second run', async () => {
    const { page, set } = fakePage();
    const controller = new AbortController();
    let fail!: (error: Error) => void;
    const task = vi.fn().mockImplementation(() => new Promise((_r, reject) => (fail = reject)));
    const run = retryOnceAfterHidden(task, {
      signal: controller.signal,
      page,
      shouldRetry: () => true,
      settleMs: 60_000,
    });
    set('hidden');
    set('visible');
    fail(new Error('Load failed'));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('returns the first result without a second run', async () => {
    const { page, listeners } = fakePage();
    const task = vi.fn().mockResolvedValue('report');
    const signal = new AbortController().signal;
    await expect(retryOnceAfterHidden(task, { signal, page, ...retryAll })).resolves.toBe('report');
    expect(task).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
  });

  it('rethrows a failure when the page stayed visible: nobody cut the request off', async () => {
    const { page } = fakePage();
    const task = vi.fn().mockRejectedValue(new Error('key refused'));
    const signal = new AbortController().signal;
    await expect(retryOnceAfterHidden(task, { signal, page, ...retryAll })).rejects.toThrow(
      'key refused',
    );
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('runs again once the page is back when it was hidden during the failed run', async () => {
    const { page, set, listeners } = fakePage();
    let fail!: (error: Error) => void;
    const task = vi
      .fn()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)))
      .mockResolvedValueOnce('report');
    const onRetry = vi.fn();
    const signal = new AbortController().signal;
    const run = retryOnceAfterHidden(task, { signal, page, onRetry, ...retryAll });
    set('hidden');
    fail(new Error('Load failed'));
    await Promise.resolve();
    await Promise.resolve();
    expect(task).toHaveBeenCalledTimes(1); // still hidden: wait, do not burn the retry
    set('visible');
    await expect(run).resolves.toBe('report');
    expect(task).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
  });

  it('retries at once when the page is already visible again at the failure', async () => {
    const { page, set } = fakePage();
    let fail!: (error: Error) => void;
    const task = vi
      .fn()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)))
      .mockResolvedValueOnce('report');
    const run = retryOnceAfterHidden(task, {
      signal: new AbortController().signal,
      page,
      ...retryAll,
    });
    set('hidden');
    set('visible');
    fail(new Error('Load failed'));
    await expect(run).resolves.toBe('report');
  });

  it('never loops: the second failure is the answer', async () => {
    const { page, set } = fakePage();
    let fail!: (error: Error) => void;
    const task = vi
      .fn()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)))
      .mockRejectedValueOnce(new Error('second'));
    const run = retryOnceAfterHidden(task, {
      signal: new AbortController().signal,
      page,
      ...retryAll,
    });
    set('hidden');
    set('visible');
    fail(new Error('first'));
    await expect(run).rejects.toThrow('second');
    expect(task).toHaveBeenCalledTimes(2);
  });

  it('does not retry a run the user cancelled, hidden or not', async () => {
    const { page, set, listeners } = fakePage();
    const controller = new AbortController();
    let fail!: (error: Error) => void;
    const task = vi.fn().mockImplementation(() => new Promise((_r, reject) => (fail = reject)));
    const run = retryOnceAfterHidden(task, { signal: controller.signal, page, ...retryAll });
    set('hidden');
    controller.abort();
    fail(new Error('aborted'));
    await expect(run).rejects.toThrow('aborted');
    expect(task).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
  });

  it('stops waiting for the page when the user cancels in the meantime', async () => {
    const { page, set, listeners } = fakePage();
    const controller = new AbortController();
    let fail!: (error: Error) => void;
    const task = vi.fn().mockImplementation(() => new Promise((_r, reject) => (fail = reject)));
    const run = retryOnceAfterHidden(task, { signal: controller.signal, page, ...retryAll });
    set('hidden');
    fail(new Error('Load failed'));
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(task).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
  });
});
