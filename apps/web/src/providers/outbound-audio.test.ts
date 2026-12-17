import { describe, expect, it } from 'vitest';
import { OutboundAudio } from './outbound-audio.js';

const FRAME_MS = 32;
/** Capture `count` frames starting at `from`; returns the time after the last one. */
function capture(queue: OutboundAudio, from: number, count: number, label = 'f'): number {
  for (let i = 0; i < count; i++) queue.push(`${label}${from + i * FRAME_MS}`, from + i * FRAME_MS);
  return from + count * FRAME_MS;
}
const collect = (queue: OutboundAudio, rounds = 1_000): string[] => {
  const out: string[] = [];
  for (let i = 0; i < rounds && queue.pending > 0; i++)
    queue.drain((payload) => {
      out.push(payload);
      return true;
    });
  return out;
};

describe('OutboundAudio', () => {
  it('sends each live frame once, in order', () => {
    const queue = new OutboundAudio();
    const sent: string[] = [];
    for (let i = 0; i < 5; i++) {
      queue.push(`f${i}`, i * FRAME_MS);
      queue.drain((payload) => sent.push(payload) > 0);
    }
    expect(sent).toEqual(['f0', 'f1', 'f2', 'f3', 'f4']);
    expect(queue.pending).toBe(0);
  });

  it('keeps what was captured while the link was down and sends it first', () => {
    const queue = new OutboundAudio();
    capture(queue, 0, 3);
    expect(collect(queue)).toHaveLength(3);
    // Link down: frames arrive, nothing drains.
    capture(queue, 96, 4, 'down');
    queue.push('live', 96 + 4 * FRAME_MS);
    expect(collect(queue)).toEqual(['down96', 'down128', 'down160', 'down192', 'live']);
  });

  it('resends from the given moment after a new link, and nothing older', () => {
    const queue = new OutboundAudio();
    const end = capture(queue, 0, 10);
    collect(queue);
    queue.rewind(end - 3 * FRAME_MS);
    expect(collect(queue)).toEqual(['f224', 'f256', 'f288']);
  });

  it('never skips forward: a rewind to a later moment keeps unsent frames', () => {
    const queue = new OutboundAudio();
    capture(queue, 0, 4);
    queue.rewind(10_000);
    expect(collect(queue)).toHaveLength(4);
  });

  it('catches up a bounded number of frames per drain', () => {
    const queue = new OutboundAudio({ burst: 4 });
    capture(queue, 0, 10);
    const sent: string[] = [];
    expect(queue.drain((payload) => sent.push(payload) > 0)).toBe(4);
    expect(queue.pending).toBe(6);
  });

  it('stops when the link is busy and keeps that frame first in line', () => {
    const queue = new OutboundAudio();
    capture(queue, 0, 3);
    const sent: string[] = [];
    queue.drain((payload) => (sent.length < 1 ? sent.push(payload) > 0 : false));
    expect(sent).toEqual(['f0']);
    expect(collect(queue)).toEqual(['f32', 'f64']);
  });

  it('holds only the window: an outage longer than it loses the oldest audio', () => {
    const queue = new OutboundAudio({ windowMs: 320 });
    capture(queue, 0, 30);
    // 30 frames captured with the link down; the window holds the newest 11.
    expect(queue.pending).toBe(11);
    expect(queue.pendingMs).toBe(320);
    expect(collect(queue)[0]).toBe('f608');
    expect(queue.pendingMs).toBe(0);
  });

  it('keeps sent frames out of the backlog as they age out', () => {
    const queue = new OutboundAudio({ windowMs: 320 });
    for (let i = 0; i < 30; i++) {
      queue.push(`f${i}`, i * FRAME_MS);
      queue.drain(() => true);
    }
    expect(queue.pending).toBe(0);
    queue.rewind(0);
    expect(queue.pending).toBe(11);
  });

  it('sends everything in one go when asked to, for the last drain before a stop', () => {
    const queue = new OutboundAudio({ burst: 4 });
    capture(queue, 0, 10);
    expect(queue.drain(() => true, Number.POSITIVE_INFINITY)).toBe(10);
    expect(queue.pending).toBe(0);
  });

  it('is empty after clear and rejects impossible settings', () => {
    const queue = new OutboundAudio();
    capture(queue, 0, 5);
    queue.clear();
    expect(queue.pending).toBe(0);
    expect(collect(queue)).toEqual([]);
    expect(() => new OutboundAudio({ windowMs: 0 })).toThrow(RangeError);
    expect(() => new OutboundAudio({ burst: 0 })).toThrow(RangeError);
  });
});
