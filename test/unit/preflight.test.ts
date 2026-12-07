import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CliNotFoundError,
  CliProbeError,
  NotLoggedInError,
  UnverifiedCliError,
  loadCliChecksums,
  locateCli,
  looksNotLoggedIn,
  parseVersionOutput,
  probeLogin,
  probeVersion,
  runPreflight,
  searchDirs,
  verifyCliChecksum,
  type CliChecksums,
  type RunProtonCli,
} from '../../src/preflight/index.js';
import type { ProtonCliResult, RunProtonCliOptions } from '../../src/protonCli/spawn.js';

let tmp: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'pde-preflight-'));
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const FAKE_BINARY_CONTENT = '#!/bin/sh\necho fake proton-drive\n';
const FAKE_SHA512 = createHash('sha512').update(FAKE_BINARY_CONTENT).digest('hex');

function checksumsWith(sha512: string): CliChecksums {
  return { versions: { '0.9.0': { sha512: { 'linux-x64': sha512 } } } };
}

async function writeExecutable(dir: string, name = 'proton-drive', mode = 0o755): Promise<string> {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  await writeFile(file, FAKE_BINARY_CONTENT);
  await chmod(file, mode);
  return file;
}

/** Stub for runProtonCli: answers by command, records calls, never spawns anything. */
function stubRun(
  answers: Record<string, Partial<ProtonCliResult> & { stderr?: string }>,
): RunProtonCli & { calls: string[][] } {
  const calls: string[][] = [];
  const run = vi.fn((_binary: string, argv: readonly string[], opts?: RunProtonCliOptions) => {
    calls.push([...argv]);
    const answer = answers[argv.slice(0, 2).join(' ')] ?? answers[argv[0] ?? ''];
    if (answer === undefined) return Promise.reject(new Error(`unexpected ${argv.join(' ')}`));
    if (answer.stderr !== undefined) opts?.onStderr?.(answer.stderr);
    return Promise.resolve({
      code: answer.code ?? 0,
      signal: answer.signal ?? null,
      stdout: answer.stdout ?? '',
    });
  });
  return Object.assign(run, { calls });
}

describe('cli-checksums.json', () => {
  it('loads with the zod schema and pins v0.9.0 for 8 targets', async () => {
    const checksums = await loadCliChecksums();
    const v090 = checksums.versions['0.9.0'];
    expect(Object.keys(v090?.sha512 ?? {}).sort()).toEqual([
      'linux-arm64',
      'linux-arm64-musl',
      'linux-x64',
      'linux-x64-musl',
      'macos-arm64',
      'macos-x64',
      'windows-arm64',
      'windows-x64',
    ]);
  });

  it('rejects a malformed digest', async () => {
    const file = path.join(tmp, 'bad.json');
    await writeFile(file, JSON.stringify(checksumsWith('ABC')));
    await expect(loadCliChecksums(file)).rejects.toThrow();
  });
});

describe('verifyCliChecksum', () => {
  it('verifies a file whose SHA-512 is pinned', async () => {
    const binary = await writeExecutable(tmp);
    await expect(
      verifyCliChecksum(binary, { checksums: checksumsWith(FAKE_SHA512) }),
    ).resolves.toEqual({
      verified: true,
      sha512: FAKE_SHA512,
      version: '0.9.0',
      target: 'linux-x64',
    });
  });

  it('throws UnverifiedCliError for an unknown digest, with manual-check and override hints', async () => {
    const binary = await writeExecutable(tmp);
    const promise = verifyCliChecksum(binary, { checksums: checksumsWith('0'.repeat(128)) });
    await expect(promise).rejects.toBeInstanceOf(UnverifiedCliError);
    await expect(promise).rejects.toThrow(/sha512sum/);
    await expect(promise).rejects.toThrow(/--allow-unverified-cli/);
    await expect(promise).rejects.toThrow(FAKE_SHA512);
  });

  it('returns verified: false for an unknown digest with allowUnverified', async () => {
    const binary = await writeExecutable(tmp);
    await expect(
      verifyCliChecksum(binary, {
        checksums: checksumsWith('0'.repeat(128)),
        allowUnverified: true,
      }),
    ).resolves.toEqual({ verified: false, sha512: FAKE_SHA512 });
  });
});

describe('locateCli', () => {
  it('finds the binary in a PATH directory, skipping relative and non-executable entries', async () => {
    const notExec = path.join(tmp, 'a');
    const good = path.join(tmp, 'b');
    await writeExecutable(notExec, 'proton-drive', 0o644);
    const expected = await writeExecutable(good);
    const env = { PATH: ['.', 'relative/bin', notExec, good].join(path.delimiter) };
    await expect(
      locateCli({}, { env, platform: 'linux', homedir: path.join(tmp, 'home') }),
    ).resolves.toBe(expected);
  });

  it('falls back to ~/.local/bin on POSIX', async () => {
    const home = path.join(tmp, 'home');
    const expected = await writeExecutable(path.join(home, '.local', 'bin'));
    await expect(
      locateCli({}, { env: { PATH: path.join(tmp, 'empty') }, platform: 'linux', homedir: home }),
    ).resolves.toBe(expected);
    expect(searchDirs({ env: { PATH: '' }, platform: 'linux', homedir: home })).toEqual([
      path.join(home, '.local', 'bin'),
    ]);
  });

  it('prefers --cli-path and checks that it is executable', async () => {
    const binary = await writeExecutable(path.join(tmp, 'custom'), 'pd');
    await expect(locateCli({ cliPath: binary }, { env: { PATH: '' } })).resolves.toBe(binary);
    const plain = await writeExecutable(path.join(tmp, 'plain'), 'pd', 0o644);
    await expect(locateCli({ cliPath: plain }, { platform: 'linux' })).rejects.toBeInstanceOf(
      CliNotFoundError,
    );
  });

  it('throws CliNotFoundError with the download page when nothing is found', async () => {
    const promise = locateCli(
      {},
      { env: { PATH: path.join(tmp, 'none') }, platform: 'linux', homedir: path.join(tmp, 'h') },
    );
    await expect(promise).rejects.toBeInstanceOf(CliNotFoundError);
    await expect(promise).rejects.toThrow('https://proton.me/download/drive/cli/index.html');
  });
});

describe('probeVersion', () => {
  it.each([
    ['{"cliVersion":"0.9.0","sdkVersion":"0.25.0"}', '0.9.0', '0.25.0'],
    ['{"version":"0.9.0","sdk":{"version":"0.25.0"}}', '0.9.0', '0.25.0'],
    ['proton-drive 0.9.0 (sdk 0.25.0)', '0.9.0', '0.25.0'],
    ['{"something":"else"}', null, null],
  ])('parses %j defensively and keeps the raw output', (stdout, cli, sdk) => {
    const info = parseVersionOutput(stdout);
    expect(info.cliVersion).toBe(cli);
    expect(info.sdkVersion).toBe(sdk);
    expect(info.raw).toBeDefined();
  });

  it('runs "version" through runProtonCli and fails on a non-zero exit', async () => {
    const ok = stubRun({ version: { stdout: '{"cliVersion":"0.9.0"}' } });
    await expect(probeVersion('/bin/pd', ok)).resolves.toMatchObject({ cliVersion: '0.9.0' });
    expect(ok.calls).toEqual([['version']]);
    const bad = stubRun({ version: { code: 2, stderr: 'boom\n' } });
    await expect(probeVersion('/bin/pd', bad)).rejects.toBeInstanceOf(CliProbeError);
  });
});

describe('probeLogin', () => {
  it('returns the root sections when the listing succeeds', async () => {
    const run = stubRun({
      'filesystem list': {
        stdout:
          '[\n{"name":"/my-files"},\n"/devices",\n{"name":{"ok":true,"value":"/photos"}}\n]\n',
      },
    });
    await expect(probeLogin('/bin/pd', run)).resolves.toEqual({
      loggedIn: true,
      rootSections: ['/my-files', '/devices', '/photos'],
    });
    expect(run.calls).toEqual([['filesystem', 'list', '/']]);
  });

  it.each([
    'Error: Not logged in. Run `proton-drive auth login` first.',
    'You are not signed in',
    'Please log in',
    'No session found',
    'Session expired',
    'Error: Unauthorized',
  ])('maps a non-zero exit with %j to NotLoggedInError', async (stderr) => {
    const run = stubRun({ 'filesystem list': { code: 1, stderr } });
    const promise = probeLogin('/bin/pd', run);
    await expect(promise).rejects.toBeInstanceOf(NotLoggedInError);
    await expect(promise).rejects.toThrow('proton-drive auth login');
  });

  it('maps exit 0 with a login message instead of JSON to NotLoggedInError', async () => {
    const run = stubRun({ 'filesystem list': { code: 0, stdout: 'Not logged in\n' } });
    await expect(probeLogin('/bin/pd', run)).rejects.toBeInstanceOf(NotLoggedInError);
  });

  it.each([
    'getaddrinfo ENOTFOUND drive-api.proton.me',
    'Request timed out',
    'Internal server error (500)',
  ])('reports other failures (%j) as CliProbeError, not as a login problem', async (stderr) => {
    const run = stubRun({ 'filesystem list': { code: 1, stderr } });
    const promise = probeLogin('/bin/pd', run);
    await expect(promise).rejects.toBeInstanceOf(CliProbeError);
    await expect(promise).rejects.toThrow('exit code 1');
    expect(looksNotLoggedIn(stderr)).toBe(false);
  });
});

describe('runPreflight', () => {
  it('locates, verifies, reads versions and probes login', async () => {
    const binary = await writeExecutable(tmp);
    const run = stubRun({
      version: { stdout: '{"cliVersion":"0.9.0","sdkVersion":"0.25.0"}' },
      'filesystem list': { stdout: '[\n{"name":"/my-files"}\n]\n' },
    });
    const report = await runPreflight(
      { cliPath: binary, allowUnverifiedCli: false },
      { run, checksums: checksumsWith(FAKE_SHA512) },
    );
    expect(report).toMatchObject({
      cliPath: binary,
      checksumVerified: true,
      unverifiedAllowed: false,
      cliVersion: '0.9.0',
      sdkVersion: '0.25.0',
      loggedIn: true,
      rootSections: ['/my-files'],
      warnings: [],
      error: null,
    });
    expect(run.calls).toEqual([['version'], ['filesystem', 'list', '/']]);
  });

  it('never executes a binary whose checksum is unknown', async () => {
    const binary = await writeExecutable(tmp);
    const run = stubRun({});
    const report = await runPreflight(
      { cliPath: binary, allowUnverifiedCli: false },
      { run, checksums: checksumsWith('0'.repeat(128)) },
    );
    expect(report.checksumVerified).toBe(false);
    expect(report.error).toBeInstanceOf(UnverifiedCliError);
    expect(run.calls).toEqual([]);
  });

  it('runs an unknown binary only with --allow-unverified-cli, and warns on version mismatch', async () => {
    const binary = await writeExecutable(tmp);
    const run = stubRun({
      version: { stdout: '{"cliVersion":"0.9.1"}' },
      'filesystem list': { code: 1, stderr: 'Not logged in' },
    });
    const unverified = await runPreflight(
      { cliPath: binary, allowUnverifiedCli: true },
      { run, checksums: checksumsWith('0'.repeat(128)) },
    );
    expect(unverified).toMatchObject({
      checksumVerified: false,
      unverifiedAllowed: true,
      loggedIn: false,
    });
    expect(unverified.error).toBeInstanceOf(NotLoggedInError);

    const mismatch = await runPreflight(
      { cliPath: binary, allowUnverifiedCli: false },
      { run, checksums: checksumsWith(FAKE_SHA512) },
    );
    expect(mismatch.warnings).toEqual([
      'The binary matches the pinned checksum of CLI 0.9.0, but reports version 0.9.1.',
    ]);
  });

  it('reports a missing binary without running anything', async () => {
    const run = stubRun({});
    const report = await runPreflight(
      { allowUnverifiedCli: false },
      { run, locate: { env: { PATH: tmp }, platform: 'linux', homedir: tmp } },
    );
    expect(report.cliPath).toBeNull();
    expect(report.error).toBeInstanceOf(CliNotFoundError);
    expect(run.calls).toEqual([]);
  });
});
