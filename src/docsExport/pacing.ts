import type { Pace } from '../config.js';
import { sleep as defaultSleep, type Sleep } from '../util/sleep.js';

/** Returns a number in [0, 1). `Math.random` by default; injected in tests. */
export type Rng = () => number;

/**
 * Error backoff (docs/history/PLAN.md 3.2, docs/facts.md decision 4): wait 30 s after the first failed attempt,
 * 2 min after the second, and 5 min after the third (the document is then recorded as failed and
 * the run cools down before the next one).
 */
export const BACKOFF_DELAYS_MS: readonly number[] = [30_000, 120_000, 300_000];
export const MAX_ATTEMPTS = 3;
/** Consecutive failed documents before the run pauses (interactive) or aborts. */
export const CONSECUTIVE_FAILURE_LIMIT = 3;

/** A random pause within `pace`, in whole milliseconds. Pure. */
export function pauseMs(pace: Readonly<Pace>, rng: Rng = Math.random): number {
  const r = Math.min(Math.max(rng(), 0), 1);
  return Math.round((pace.minSeconds + r * (pace.maxSeconds - pace.minSeconds)) * 1000);
}

/** Sleeps for a random time within `pace` and returns how long. */
export async function randomPause(
  pace: Readonly<Pace>,
  rng: Rng = Math.random,
  sleep: Sleep = defaultSleep,
): Promise<number> {
  const ms = pauseMs(pace, rng);
  await sleep(ms);
  return ms;
}

/** Delay after failed attempt `attempt` (1-based). */
export function backoffDelay(attempt: number): number {
  const index = Math.min(Math.max(attempt, 1), BACKOFF_DELAYS_MS.length) - 1;
  return BACKOFF_DELAYS_MS[index] ?? 300_000;
}

/**
 * Counts failed documents in a row. An exported document resets the count; a skipped one
 * (already exported, trashed, blocked by a dialog) leaves it unchanged.
 */
export class ConsecutiveFailureTracker {
  #count = 0;

  constructor(readonly limit: number = CONSECUTIVE_FAILURE_LIMIT) {}

  get count(): number {
    return this.#count;
  }

  record(outcome: 'exported' | 'skipped' | 'failed'): void {
    if (outcome === 'exported') this.#count = 0;
    else if (outcome === 'failed') this.#count += 1;
  }

  get limitReached(): boolean {
    return this.#count >= this.limit;
  }

  reset(): void {
    this.#count = 0;
  }
}
