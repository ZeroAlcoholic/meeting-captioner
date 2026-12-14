import { describe, expect, it } from 'vitest';
import { untilAborted } from './use-summary-run.js';

describe('untilAborted', () => {
  it('passes the result or the failure through when nothing aborts', async () => {
    const signal = new AbortController().signal;
    await expect(untilAborted(Promise.resolve('done'), signal)).resolves.toBe('done');
    await expect(untilAborted(Promise.reject(new Error('boom')), signal)).rejects.toThrow('boom');
  });

  it('stops waiting as soon as the signal aborts, even if the work never settles', async () => {
    const controller = new AbortController();
    const waiting = untilAborted(new Promise<string>(() => {}), controller.signal);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('refuses at once when the signal was already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(untilAborted(Promise.resolve('late'), controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});
