/**
 * Is someone speaking? Decided from capture level alone, for the watchdogs
 * that ask "audio is going in, so why is nothing coming back".
 *
 * A fixed loudness threshold cannot answer that: a room with air conditioning,
 * typing or paper is louder than the threshold for as long as nobody speaks,
 * so a quiet half minute looks exactly like a stuck session. Speech differs
 * from room noise in that it rises well above the level the room falls back
 * to between words. The floor follows that resting level: it drops to any
 * quieter reading at once and creeps up slowly, so steady noise becomes the
 * floor while the gaps in speech keep it down.
 *
 * Evidence also has to be recent. Counting every loud tick since the last
 * caption lets coughs and door slams add up across a long break.
 */
export interface SpeechEvidenceOptions {
  /** Readings at or below this are never speech, whatever the floor is. */
  absoluteDb: number;
  /** How far above the resting level a reading must be. */
  marginDb?: number;
  /** How fast the floor may rise per tick when the room gets louder. */
  floorRiseDbPerTick?: number;
  /** How many of the latest ticks are looked at. */
  windowTicks?: number;
  /** How many of those must be speech-like. */
  requiredTicks?: number;
}

export class SpeechEvidence {
  private readonly absoluteDb: number;
  private readonly marginDb: number;
  private readonly rise: number;
  private readonly required: number;
  private readonly ring: Uint8Array;
  private head = 0;
  private count = 0;
  private floorDb: number | null = null;

  constructor(options: SpeechEvidenceOptions) {
    const windowTicks = options.windowTicks ?? 300;
    const requiredTicks = options.requiredTicks ?? 60;
    if (!Number.isInteger(windowTicks) || windowTicks < 1)
      throw new RangeError('windowTicks must be a positive integer');
    if (!Number.isInteger(requiredTicks) || requiredTicks < 1 || requiredTicks > windowTicks)
      throw new RangeError('requiredTicks must be between 1 and windowTicks');
    this.absoluteDb = options.absoluteDb;
    this.marginDb = options.marginDb ?? 8;
    this.rise = options.floorRiseDbPerTick ?? 0.4;
    this.required = requiredTicks;
    this.ring = new Uint8Array(windowTicks);
  }

  /** One level reading, at the watchdog's fixed tick. */
  tick(rmsDb: number): void {
    if (!Number.isFinite(rmsDb)) return;
    this.floorDb = this.floorDb === null ? rmsDb : Math.min(rmsDb, this.floorDb + this.rise);
    const speech = rmsDb > this.absoluteDb && rmsDb > this.floorDb + this.marginDb ? 1 : 0;
    this.count += speech - this.ring[this.head]!;
    this.ring[this.head] = speech;
    this.head = (this.head + 1) % this.ring.length;
  }

  /** Enough recent speech that missing captions point at the session, not the room. */
  get sufficient(): boolean {
    return this.count >= this.required;
  }

  /** Captions arrived, or the session changed: start counting again. The room's floor stays. */
  clear(): void {
    this.ring.fill(0);
    this.head = 0;
    this.count = 0;
  }
}
