/**
 * The last half minute of audio on its way to a streaming session.
 *
 * A live session drops and comes back several times in a long meeting: the
 * service rotates connections, a phone changes network, a session stops
 * answering. Whatever was said in between used to be thrown away, and so was
 * audio the service had received but never turned into captions before it
 * went quiet. Frames therefore stay here after they are sent. When the link
 * returns, sending starts again from just before the last caption, and the
 * backlog goes out ahead of live audio, in order, a bounded number of frames
 * per captured frame so the socket's send buffer never fills.
 *
 * Bounded by time, held in memory only, and emptied on stop: this is a send
 * queue, not a recording.
 */
export interface OutboundAudioOptions {
  /** How much captured audio is kept for resending. */
  windowMs?: number;
  /** Most frames handed over per drain: the catch-up speed against real time. */
  burst?: number;
}

interface Frame {
  at: number;
  payload: string;
}

export class OutboundAudio {
  private readonly windowMs: number;
  private readonly burst: number;
  private frames: Frame[] = [];
  /** Index of the first frame not sent on the current link. */
  private next = 0;

  constructor(options: OutboundAudioOptions = {}) {
    this.windowMs = options.windowMs ?? 30_000;
    this.burst = options.burst ?? 16;
    if (!(this.windowMs > 0)) throw new RangeError('windowMs must be positive');
    if (!Number.isInteger(this.burst) || this.burst < 1)
      throw new RangeError('burst must be a positive integer');
  }

  /** A captured frame, encoded and ready to send. `at` is a monotonic clock in ms. */
  push(payload: string, at: number): void {
    this.frames.push({ at, payload });
    let expired = 0;
    while (expired < this.frames.length && this.frames[expired]!.at < at - this.windowMs)
      expired += 1;
    if (expired === 0) return;
    // A frame that leaves the window before it was ever sent is gone for good:
    // the window is the most an outage can be made up for.
    this.next = Math.max(0, this.next - expired);
    this.frames.splice(0, expired);
  }

  /**
   * Send what is waiting, oldest first, at most one burst (`limit` overrides
   * it, for the last drain before a stop). `send` returns false to stop early
   * (link busy); that frame stays first in line.
   */
  drain(send: (payload: string) => boolean, limit = this.burst): number {
    let sent = 0;
    while (sent < limit && this.next < this.frames.length) {
      if (!send(this.frames[this.next]!.payload)) break;
      this.next += 1;
      sent += 1;
    }
    return sent;
  }

  /** A new link is up: everything captured at or after `since` goes out again. */
  rewind(since: number): void {
    let index = this.frames.length;
    while (index > 0 && this.frames[index - 1]!.at >= since) index -= 1;
    this.next = Math.min(this.next, index);
  }

  /** Frames captured but not yet sent on the current link. */
  get pending(): number {
    return this.frames.length - this.next;
  }

  /** How much captured time is waiting to go out, first unsent frame to newest. */
  get pendingMs(): number {
    if (this.next >= this.frames.length) return 0;
    return this.frames[this.frames.length - 1]!.at - this.frames[this.next]!.at;
  }

  clear(): void {
    this.frames = [];
    this.next = 0;
  }
}
