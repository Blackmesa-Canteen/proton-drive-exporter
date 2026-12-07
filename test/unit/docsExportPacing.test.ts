import { describe, expect, it } from 'vitest';

import {
  BACKOFF_DELAYS_MS,
  CONSECUTIVE_FAILURE_LIMIT,
  ConsecutiveFailureTracker,
  MAX_ATTEMPTS,
  backoffDelay,
  pauseMs,
  randomPause,
} from '../../src/docsExport/pacing.js';

describe('random pause', () => {
  it('stays within the configured pace', () => {
    const pace = { minSeconds: 2, maxSeconds: 5 };
    expect(pauseMs(pace, () => 0)).toBe(2000);
    expect(pauseMs(pace, () => 0.5)).toBe(3500);
    expect(pauseMs(pace, () => 0.999999)).toBe(5000);
    // Out-of-range generators are clamped.
    expect(pauseMs(pace, () => -1)).toBe(2000);
    expect(pauseMs(pace, () => 7)).toBe(5000);
    for (let i = 0; i < 1000; i += 1) {
      const ms = pauseMs(pace);
      expect(ms).toBeGreaterThanOrEqual(2000);
      expect(ms).toBeLessThanOrEqual(5000);
    }
    expect(pauseMs({ minSeconds: 1, maxSeconds: 1 }, Math.random)).toBe(1000);
  });

  it('sleeps for the drawn time', async () => {
    const sleeps: number[] = [];
    const ms = await randomPause(
      { minSeconds: 3, maxSeconds: 8 },
      () => 0.2,
      (value) => {
        sleeps.push(value);
        return Promise.resolve();
      },
    );
    expect(ms).toBe(4000);
    expect(sleeps).toEqual([4000]);
  });
});

describe('backoff', () => {
  it('is 30 s, 2 min, 5 min with 3 attempts', () => {
    expect(BACKOFF_DELAYS_MS).toEqual([30_000, 120_000, 300_000]);
    expect(MAX_ATTEMPTS).toBe(3);
    expect([1, 2, 3].map(backoffDelay)).toEqual([30_000, 120_000, 300_000]);
    expect(backoffDelay(0)).toBe(30_000);
    expect(backoffDelay(9)).toBe(300_000);
  });
});

describe('consecutive failure tracker', () => {
  it('counts failures in a row; exports reset it, skips do not', () => {
    const tracker = new ConsecutiveFailureTracker();
    expect(tracker.limit).toBe(CONSECUTIVE_FAILURE_LIMIT);
    expect(CONSECUTIVE_FAILURE_LIMIT).toBe(3);
    tracker.record('failed');
    tracker.record('failed');
    tracker.record('exported');
    expect(tracker.count).toBe(0);
    tracker.record('failed');
    tracker.record('skipped');
    tracker.record('failed');
    expect(tracker.limitReached).toBe(false);
    tracker.record('failed');
    expect(tracker.count).toBe(3);
    expect(tracker.limitReached).toBe(true);
    tracker.reset();
    expect(tracker.count).toBe(0);
    expect(tracker.limitReached).toBe(false);
  });
});
