import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { NotLoggedInError, type RunProtonCli } from '../../src/preflight/probes.js';
import { DisallowedCommandError } from '../../src/protonCli/allowlist.js';
import type { ProtonCliResult } from '../../src/protonCli/spawn.js';
import {
  PHASE1_RETRY_DELAYS_MS,
  formatRetryNotice,
  lastLines,
  phase1RetryDelay,
  retryingRun,
  runTakeout,
  type Phase1Attempt,
  type RetryInfo,
} from '../../src/takeout/index.js';

const RUN_MANIFEST_TEXT = readFileSync(
  new URL('../fixtures/takeout/manifest.json', import.meta.url),
  'utf8',
);

type Step = { code: number | null; stderr?: string; stdout?: string } | Error;

/** A runner that plays `steps` in order (the last one repeats). */
function scripted(steps: Step[]) {
  const argvs: string[][] = [];
  let i = 0;
  const run: RunProtonCli = (_binary, argv, opts) => {
    argvs.push([...argv]);
    const step = steps[Math.min(i, steps.length - 1)] as Step;
    i += 1;
    if (step instanceof Error) return Promise.reject(step);
    if (step.stderr !== undefined) opts?.onStderr?.(step.stderr);
    return Promise.resolve({
      code: step.code,
      signal: null,
      stdout: step.stdout ?? '',
    } satisfies ProtonCliResult);
  };
  return { run, argvs };
}

function harness(retries = 3) {
  const sleeps: number[] = [];
  const notices: RetryInfo[] = [];
  const attempts: Phase1Attempt[] = [];
  let t = Date.parse('2026-12-08T10:00:00.000Z');
  return {
    sleeps,
    notices,
    attempts,
    options: {
      retries,
      command: 'takeout run' as const,
      attempts,
      onRetry: (info: RetryInfo) => notices.push(info),
      sleep: (ms: number) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      now: () => new Date((t += 1000)),
    },
  };
}

const ARGV = ['takeout', 'run', '/out', '--include', 'my-files'];

describe('phase 1 retry policy', () => {
  it('waits 30 s, 2 min, then 5 min (and 5 min after that)', () => {
    expect(PHASE1_RETRY_DELAYS_MS).toEqual([30_000, 120_000, 300_000]);
    expect([1, 2, 3, 4, 9].map(phase1RetryDelay)).toEqual([
      30_000, 120_000, 300_000, 300_000, 300_000,
    ]);
  });

  it('tells the user why and what happens next, without names or paths', () => {
    expect(
      formatRetryNotice({
        command: 'takeout run',
        attempt: 1,
        retries: 3,
        delayMs: 120_000,
        reason: 'exit code 1',
      }),
    ).toBe(
      'proton-drive takeout run stopped (exit code 1), attempt 1 of 4. Network problems and ' +
        'timeouts are the usual cause. Trying again in 2 min; files already downloaded are skipped.',
    );
    expect(lastLines('a\n\nb\n c \nd\ne\nf\n', 2)).toBe('e\nf');
  });
});

describe('retryingRun (stubbed runner)', () => {
  it('a first success runs once and is recorded', async () => {
    const h = harness();
    const s = scripted([{ code: 0, stdout: 'ok' }]);
    const result = await retryingRun(s.run, h.options)('/bin/pd', ARGV);
    expect(result.stdout).toBe('ok');
    expect(s.argvs).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
    expect(h.attempts).toEqual([
      {
        command: 'takeout run',
        attempt: 1,
        startedAt: '2026-12-08T10:00:01.000Z',
        finishedAt: '2026-12-08T10:00:02.000Z',
        exitCode: 0,
        signal: null,
        outcome: 'succeeded',
      },
    ]);
  });

  it('re-runs the same command after a non-zero exit and a thrown spawn error', async () => {
    const h = harness();
    const s = scripted([
      { code: 1, stderr: 'fetch failed: ETIMEDOUT\n' },
      Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' }),
      { code: 0, stdout: 'done' },
    ]);
    const result = await retryingRun(s.run, h.options)('/bin/pd', ARGV);
    expect(result.code).toBe(0);
    expect(s.argvs).toEqual([ARGV, ARGV, ARGV]);
    expect(h.sleeps).toEqual([30_000, 120_000]);
    expect(h.notices.map((n) => [n.attempt, n.reason])).toEqual([
      [1, 'exit code 1'],
      [2, 'Error'],
    ]);
    expect(h.attempts.map((a) => [a.attempt, a.outcome, a.exitCode, a.error])).toEqual([
      [1, 'failed', 1, undefined],
      [2, 'failed', null, 'Error: spawn EAGAIN'],
      [3, 'succeeded', 0, undefined],
    ]);
  });

  it('gives up after the configured retries and returns the last result', async () => {
    const h = harness(3);
    const s = scripted([{ code: 2, stdout: '{"partial":true}' }]);
    const result = await retryingRun(s.run, h.options)('/bin/pd', ARGV);
    expect(result).toEqual({ code: 2, signal: null, stdout: '{"partial":true}' });
    expect(s.argvs).toHaveLength(4);
    expect(h.sleeps).toEqual([30_000, 120_000, 300_000]);
    expect(h.attempts.every((a) => a.outcome === 'failed')).toBe(true);
  });

  it('throws the last error when every attempt threw', async () => {
    const h = harness(1);
    const s = scripted([new Error('spawn ENOENT')]);
    await expect(retryingRun(s.run, h.options)('/bin/pd', ARGV)).rejects.toThrow('spawn ENOENT');
    expect(s.argvs).toHaveLength(2);
    expect(h.sleeps).toEqual([30_000]);
  });

  it('--phase1-retries 0 runs once', async () => {
    const h = harness(0);
    const s = scripted([{ code: 1 }]);
    expect((await retryingRun(s.run, h.options)('/bin/pd', ARGV)).code).toBe(1);
    expect(s.argvs).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
  });

  it('stops at once with the login instruction when the CLI is not logged in', async () => {
    const h = harness();
    const s = scripted([{ code: 1, stderr: 'Downloading...\nYou need to login first\n' }]);
    const promise = retryingRun(s.run, h.options)('/bin/pd', ARGV);
    await expect(promise).rejects.toBeInstanceOf(NotLoggedInError);
    await expect(promise).rejects.toThrow(/proton-drive auth login/);
    expect(s.argvs).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
    expect(h.attempts.map((a) => a.outcome)).toEqual(['not-logged-in']);
  });

  it('only the last stderr lines count: a file name in an early progress line does not', async () => {
    const h = harness(1);
    const early = 'Downloading not logged in notes.txt\n' + 'progress\n'.repeat(10);
    const s = scripted([{ code: 1, stderr: `${early}fetch failed\n` }, { code: 0 }]);
    const result = await retryingRun(s.run, h.options)('/bin/pd', ARGV);
    expect(result.code).toBe(0);
    expect(s.argvs).toHaveLength(2);
  });

  it('a successful run is never treated as a login problem', async () => {
    const h = harness();
    const s = scripted([{ code: 0, stderr: 'unauthorized.pdf downloaded\n' }]);
    expect((await retryingRun(s.run, h.options)('/bin/pd', ARGV)).code).toBe(0);
  });

  it('never retries a refused command or an aborted run', async () => {
    const h = harness();
    const refused = scripted([new DisallowedCommandError(['x'], 'test')]);
    await expect(retryingRun(refused.run, h.options)('/bin/pd', ARGV)).rejects.toBeInstanceOf(
      DisallowedCommandError,
    );
    expect(refused.argvs).toHaveLength(1);
    const controller = new AbortController();
    controller.abort();
    const aborted = scripted([{ code: null }]);
    await retryingRun(aborted.run, h.options)('/bin/pd', ARGV, { signal: controller.signal });
    expect(aborted.argvs).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
  });

  it('passes the CLI progress through to the caller', async () => {
    const h = harness();
    const s = scripted([{ code: 0, stderr: 'Downloading 1/2\n' }]);
    const seen: string[] = [];
    await retryingRun(s.run, h.options)('/bin/pd', ARGV, { onStderr: (c) => seen.push(c) });
    expect(seen).toEqual(['Downloading 1/2\n']);
  });
});

describe('runTakeout with retries', () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'pde-retry-'));
  });
  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  it('re-runs takeout after a failure and parses the manifest of the successful run', async () => {
    const h = harness();
    const s = scripted([
      { code: 1, stderr: 'socket hang up\n' },
      { code: 0, stdout: RUN_MANIFEST_TEXT },
    ]);
    const result = await runTakeout('/bin/pd', tmp, ['my-files'], {
      run: s.run,
      retry: h.options,
    });
    expect(result.exitCode).toBe(0);
    expect(result.runManifest.cliVersion).toBe('0.9.0');
    expect(s.argvs).toEqual([
      ['takeout', 'run', tmp, '--include', 'my-files'],
      ['takeout', 'run', tmp, '--include', 'my-files'],
    ]);
    expect(h.attempts.map((a) => [a.command, a.outcome])).toEqual([
      ['takeout run', 'failed'],
      ['takeout run', 'succeeded'],
    ]);
  });
});
