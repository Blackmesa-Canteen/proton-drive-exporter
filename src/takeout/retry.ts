import { NotLoggedInError, looksNotLoggedIn, type RunProtonCli } from '../preflight/probes.js';
import { DisallowedCommandError } from '../protonCli/allowlist.js';
import { UnsafeCredentialsStoreError } from '../protonCli/spawn.js';
import { sleep as defaultSleep, type Sleep } from '../util/sleep.js';

/**
 * Automatic re-runs of the phase 1 download commands (`takeout run`, scoped
 * `filesystem download`). Both resume by themselves (the official CLI skips files that are
 * already there), so running the same command again after a network failure only fetches what
 * is missing. Waits 30 s, 2 min, then 5 min (and 5 min for any further retry).
 */
export const PHASE1_RETRY_DELAYS_MS: readonly number[] = [30_000, 120_000, 300_000];

/** Wait before retry `retry` (1-based). Pure. */
export function phase1RetryDelay(retry: number): number {
  const index = Math.min(Math.max(retry, 1), PHASE1_RETRY_DELAYS_MS.length) - 1;
  return PHASE1_RETRY_DELAYS_MS[index] ?? 300_000;
}

export type Phase1Command = 'takeout run' | 'filesystem download';

/** One run of a phase 1 command, as recorded in exporter-manifest.json (`phase1.attempts`). */
export interface Phase1Attempt {
  command: Phase1Command;
  /** The `--path` of a scoped download (absent for `takeout run`). */
  target?: string;
  /** 1-based. */
  attempt: number;
  startedAt: string;
  finishedAt: string;
  exitCode: number | null;
  signal: string | null;
  /** `not-logged-in`: the output matched the not-logged-in patterns; no retry. */
  outcome: 'succeeded' | 'failed' | 'not-logged-in';
  /** For a thrown error: its name and message. Never the CLI's output (it can hold names). */
  error?: string;
}

export interface RetryInfo {
  command: Phase1Command;
  /** The attempt that failed (1-based). */
  attempt: number;
  /** Retries allowed in total. */
  retries: number;
  delayMs: number;
  /** "exit code 1", "signal SIGKILL" or the error name. */
  reason: string;
}

export interface RetryingRunOptions {
  /** Re-runs after the first attempt (0: no retry). */
  retries: number;
  command: Phase1Command;
  target?: string;
  /** Every attempt is appended here. */
  attempts: Phase1Attempt[];
  onRetry?: (info: RetryInfo) => void;
  sleep?: Sleep;
  now?: () => Date;
}

/** Stderr kept for the not-logged-in check: the end is where a fatal message is. */
const STDERR_TAIL_CHARS = 2048;
/** Only the last lines are checked, so a file name in an earlier progress line cannot match. */
const STDERR_TAIL_LINES = 5;

/** The last non-empty lines of `text`. Pure. */
export function lastLines(text: string, count: number = STDERR_TAIL_LINES): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-count)
    .join('\n');
}

/** Wording for the retry notice. Names no path or file. Pure. */
export function formatRetryNotice(info: Readonly<RetryInfo>): string {
  const seconds = Math.round(info.delayMs / 1000);
  const wait = seconds >= 60 && seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`;
  return (
    `proton-drive ${info.command} stopped (${info.reason}), attempt ${info.attempt} of ` +
    `${info.retries + 1}. Network problems and timeouts are the usual cause. Trying again in ` +
    `${wait}; files already downloaded are skipped.`
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/**
 * Wraps a runner so that a non-zero exit or a thrown spawn error re-runs the same command up to
 * `retries` times with `phase1RetryDelay` in between. Output that looks like a missing login
 * (`looksNotLoggedIn` on the last stderr lines of a failed run) stops at once with
 * `NotLoggedInError`. An aborted signal, a refused command and an unsafe credential store are
 * never retried. After the last attempt the last result is returned (or its error thrown), so
 * the caller handles a failure as before.
 */
export function retryingRun(run: RunProtonCli, options: RetryingRunOptions): RunProtonCli {
  const pause = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => new Date());
  const retries = Math.max(0, Math.floor(options.retries));
  return async (binary, argv, opts = {}) => {
    for (let attempt = 1; ; attempt += 1) {
      let stderr = '';
      const startedAt = now().toISOString();
      const record = (entry: Omit<Phase1Attempt, 'command' | 'attempt' | 'startedAt'>) => {
        options.attempts.push({
          command: options.command,
          ...(options.target !== undefined ? { target: options.target } : {}),
          attempt,
          startedAt,
          ...entry,
        });
      };
      let reason: string;
      try {
        const result = await run(binary, argv, {
          ...opts,
          onStderr: (chunk) => {
            stderr = (stderr + chunk).slice(-STDERR_TAIL_CHARS);
            opts.onStderr?.(chunk);
          },
        });
        const finishedAt = now().toISOString();
        const base = { finishedAt, exitCode: result.code, signal: result.signal };
        if (result.code === 0) {
          record({ ...base, outcome: 'succeeded' });
          return result;
        }
        if (looksNotLoggedIn(lastLines(stderr))) {
          record({ ...base, outcome: 'not-logged-in' });
          throw new NotLoggedInError();
        }
        record({ ...base, outcome: 'failed' });
        if (attempt > retries || opts.signal?.aborted === true) return result;
        reason =
          result.code !== null ? `exit code ${result.code}` : `signal ${String(result.signal)}`;
      } catch (error) {
        if (error instanceof NotLoggedInError) throw error;
        record({
          finishedAt: now().toISOString(),
          exitCode: null,
          signal: null,
          outcome: 'failed',
          error: errorText(error),
        });
        if (
          attempt > retries ||
          opts.signal?.aborted === true ||
          error instanceof DisallowedCommandError ||
          error instanceof UnsafeCredentialsStoreError ||
          error instanceof TypeError
        ) {
          throw error;
        }
        reason = error instanceof Error ? error.name : 'error';
      }
      const delayMs = phase1RetryDelay(attempt);
      options.onRetry?.({ command: options.command, attempt, retries, delayMs, reason });
      await pause(delayMs);
    }
  };
}
