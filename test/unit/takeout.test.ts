import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

const { spawn } = await import('node:child_process');
const { assertAllowed } = await import('../../src/protonCli/allowlist.js');
const { TakeoutError, buildTakeoutArgv, parseRunManifestOutput, runTakeout, takeoutSectionsOf } =
  await import('../../src/takeout/run.js');

const spawnMock = vi.mocked(spawn);

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
}

function fakeSpawnOnce(stdout: string, stderr: string, code: number): void {
  spawnMock.mockImplementationOnce(() => {
    const child = new FakeChild();
    setImmediate(() => {
      child.stderr.write(stderr);
      child.stdout.write(stdout);
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit('close', code, null));
    });
    return child as unknown as ReturnType<typeof spawn>;
  });
}

const RUN_MANIFEST_TEXT = readFileSync(
  new URL('../fixtures/takeout/manifest.json', import.meta.url),
  'utf8',
);
const BINARY = '/opt/proton-drive/proton-drive';

let tmp: string;
beforeEach(async () => {
  spawnMock.mockReset();
  tmp = await mkdtemp(path.join(os.tmpdir(), 'pde-takeout-'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe('buildTakeoutArgv', () => {
  it('uses exactly one --include per section and passes the allowlist', () => {
    const argv = buildTakeoutArgv('/exports/pd', ['my-files', 'devices', 'photos', 'revisions']);
    expect(argv).toEqual([
      'takeout',
      'run',
      '/exports/pd',
      '--include',
      'my-files',
      '--include',
      'devices',
      '--include',
      'photos',
      '--include',
      'revisions',
    ]);
    expect(() => assertAllowed(argv)).not.toThrow();
  });

  it('dedupes sections and refuses non-takeout sections, an empty list and relative paths', () => {
    expect(buildTakeoutArgv('/o', ['photos', 'photos'])).toEqual([
      'takeout',
      'run',
      '/o',
      '--include',
      'photos',
    ]);
    expect(() => buildTakeoutArgv('/o', ['shared-with-me'])).toThrow(TakeoutError);
    expect(() => buildTakeoutArgv('/o', ['trash'])).toThrow(TakeoutError);
    expect(() => buildTakeoutArgv('/o', [])).toThrow(TakeoutError);
    expect(() => buildTakeoutArgv('out', ['my-files'])).toThrow(TakeoutError);
  });

  it('keeps only takeout sections in canonical order', () => {
    expect(takeoutSectionsOf(['trash', 'photos', 'shared-with-me', 'my-files'])).toEqual([
      'my-files',
      'photos',
    ]);
  });
});

describe('parseRunManifestOutput', () => {
  it('parses a single object (printObject)', () => {
    expect(parseRunManifestOutput(RUN_MANIFEST_TEXT)?.cliVersion).toBe('0.9.0');
  });

  it('parses a streamed array and stray lines before the object', () => {
    const compact = JSON.stringify(JSON.parse(RUN_MANIFEST_TEXT));
    expect(parseRunManifestOutput(`[\n${compact}\n]\n`)?.version).toBe(1);
    expect(parseRunManifestOutput(`progress 3/3\n${RUN_MANIFEST_TEXT}`)?.version).toBe(1);
  });

  it('returns undefined when there is no valid manifest', () => {
    expect(parseRunManifestOutput('')).toBeUndefined();
    expect(parseRunManifestOutput('{"version":2}')).toBeUndefined();
    expect(parseRunManifestOutput('done')).toBeUndefined();
  });
});

describe('runTakeout (stubbed spawn)', () => {
  it('spawns takeout run with one --include per section, streams stderr, returns the manifest', async () => {
    fakeSpawnOnce(RUN_MANIFEST_TEXT, 'Downloading 1/2\nDownloading 2/2\n', 0);
    const progress: string[] = [];

    const result = await runTakeout(BINARY, tmp, ['my-files', 'devices', 'photos'], {
      onProgress: (chunk) => progress.push(chunk),
    });

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [binary, args, options] = spawnMock.mock.calls[0] ?? [];
    expect(binary).toBe(BINARY);
    expect(args).toEqual([
      'takeout',
      'run',
      tmp,
      '--include',
      'my-files',
      '--include',
      'devices',
      '--include',
      'photos',
      '--json',
    ]);
    const argv = args as string[];
    expect(argv.filter((arg) => arg === '--include')).toHaveLength(3);
    expect(options).toMatchObject({ shell: false });
    expect(progress.join('')).toBe('Downloading 1/2\nDownloading 2/2\n');
    expect(result.exitCode).toBe(0);
    expect(result.runManifest.included).toEqual(['my-files', 'devices', 'photos']);
  });

  it('refuses a non-takeout section before spawning', async () => {
    await expect(runTakeout(BINARY, tmp, ['trash'])).rejects.toBeInstanceOf(TakeoutError);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('falls back to a fresh <out>/manifest.json when stdout has none', async () => {
    await writeFile(path.join(tmp, 'manifest.json'), RUN_MANIFEST_TEXT);
    fakeSpawnOnce('', 'some progress\n', 0);
    const result = await runTakeout(BINARY, tmp, ['my-files']);
    expect(result.runManifest.version).toBe(1);
  });

  it('ignores a manifest.json older than the run', async () => {
    await writeFile(path.join(tmp, 'manifest.json'), RUN_MANIFEST_TEXT);
    fakeSpawnOnce('', '', 1);
    const future = () => new Date(Date.now() + 60_000);
    const promise = runTakeout(BINARY, tmp, ['my-files'], { now: future });
    await expect(promise).rejects.toBeInstanceOf(TakeoutError);
    await expect(promise).rejects.toThrow('exit code 1');
  });

  it('returns a partial run (non-zero exit with a manifest) with its exit code', async () => {
    fakeSpawnOnce(RUN_MANIFEST_TEXT, '', 1);
    const result = await runTakeout(BINARY, tmp, ['my-files']);
    expect(result.exitCode).toBe(1);
  });
});
