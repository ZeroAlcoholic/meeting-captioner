import { describe, expect, it } from 'vitest';
import { SpeechEvidence } from './speech-evidence.js';

const TICKS_30S = 300;
const feed = (evidence: SpeechEvidence, ticks: number, level: (tick: number) => number) => {
  for (let tick = 0; tick < ticks; tick++) evidence.tick(level(tick));
};
/** Words about 400 ms long with 200 ms gaps, over a quiet room. */
const speech = (tick: number) => (tick % 6 < 4 ? -25 : -58);

describe('SpeechEvidence', () => {
  it('does not take steady room noise for speech, however loud', () => {
    for (const noiseDb of [-45, -40, -30]) {
      const evidence = new SpeechEvidence({ absoluteDb: -48 });
      feed(evidence, 3 * TICKS_30S, (tick) => noiseDb + (tick % 3) - 1);
      expect(evidence.sufficient, `noise at ${noiseDb} dB`).toBe(false);
    }
  });

  it('recognises ordinary speech over a quiet room', () => {
    const evidence = new SpeechEvidence({ absoluteDb: -48 });
    feed(evidence, TICKS_30S, speech);
    expect(evidence.sufficient).toBe(true);
  });

  it('recognises speech over the same noise that alone is not speech', () => {
    const evidence = new SpeechEvidence({ absoluteDb: -48 });
    feed(evidence, TICKS_30S, (tick) => (tick % 6 < 4 ? -22 : -40));
    expect(evidence.sufficient).toBe(true);
  });

  it('does not count a room that gets louder and stays louder', () => {
    for (const louderDb of [-40, -28]) {
      const evidence = new SpeechEvidence({ absoluteDb: -48 });
      feed(evidence, TICKS_30S, () => -58);
      feed(evidence, TICKS_30S, () => louderDb);
      expect(evidence.sufficient, `room now at ${louderDb} dB`).toBe(false);
    }
  });

  it('forgets old sounds: scattered knocks over a long break never add up', () => {
    const evidence = new SpeechEvidence({ absoluteDb: -48 });
    // Half a second of clatter every 15 seconds, for five minutes.
    feed(evidence, 10 * TICKS_30S, (tick) => (tick % 150 < 5 ? -20 : -55));
    expect(evidence.sufficient).toBe(false);
  });

  it('never counts readings under the absolute threshold', () => {
    const evidence = new SpeechEvidence({ absoluteDb: -48 });
    feed(evidence, TICKS_30S, (tick) => (tick % 6 < 4 ? -50 : -60));
    expect(evidence.sufficient).toBe(false);
  });

  it('starts over after clear, without relearning the room', () => {
    const evidence = new SpeechEvidence({ absoluteDb: -48 });
    feed(evidence, TICKS_30S, (tick) => (tick % 6 < 4 ? -22 : -40));
    evidence.clear();
    expect(evidence.sufficient).toBe(false);
    feed(evidence, TICKS_30S, () => -40);
    expect(evidence.sufficient).toBe(false);
    feed(evidence, 100, (tick) => (tick % 6 < 4 ? -22 : -40));
    expect(evidence.sufficient).toBe(true);
  });

  it('ignores readings that are not numbers and rejects impossible windows', () => {
    const evidence = new SpeechEvidence({ absoluteDb: -48 });
    feed(evidence, TICKS_30S, () => Number.NaN);
    expect(evidence.sufficient).toBe(false);
    expect(() => new SpeechEvidence({ absoluteDb: -48, windowTicks: 0 })).toThrow(RangeError);
    expect(
      () => new SpeechEvidence({ absoluteDb: -48, windowTicks: 10, requiredTicks: 11 }),
    ).toThrow(RangeError);
  });
});
