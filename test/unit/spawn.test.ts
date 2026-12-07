import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

const { spawn } = await import('node:child_process');
const { DisallowedCommandError } = await import('../../src/protonCli/allowlist.js');
const { UnsafeCredentialsStoreError, runProtonCli } = await import('../../src/protonCli/spawn.js');

const spawnMock = vi.mocked(spawn);

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
}

function fakeSpawnOnce(behaviour: (child: FakeChild) => void): void {
  spawnMock.mockImplementationOnce(() => {
    const child = new FakeChild();
    setImmediate(() => behaviour(child));
    return child as unknown as ReturnType<typeof spawn>;
  });
}

const BINARY = '/opt/proton-drive/proton-drive';

describe('runProtonCli', () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it.each([
    [['filesystem', 'trash', '/my-files/a']],
    [['filesystem', 'upload', '/tmp/a', '/my-files']],
    [['sharing', 'invite', '/my-files/a', 'someone@example.com']],
    [['auth', 'login']],
    [[]],
  ])('refuses %j before spawning anything', async (argv) => {
    await expect(runProtonCli(BINARY, argv)).rejects.toBeInstanceOf(DisallowedCommandError);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('refuses when the unsafe_file credential store is configured', async () => {
    await expect(
      runProtonCli(BINARY, ['version'], { env: { PROTON_DRIVE_CREDENTIALS_STORE: 'unsafe_file' } }),
    ).rejects.toBeInstanceOf(UnsafeCredentialsStoreError);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('spawns without a shell, appends --json, collects stdout and streams stderr', async () => {
    fakeSpawnOnce((child) => {
      child.stderr.write('progress 1/2\n');
      child.stdout.write('{"cliVersion":"0.9.0",');
      child.stdout.write('"sdkVersion":"0.25.0"}\n');
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit('close', 0, null));
    });
    const stderr: string[] = [];

    const result = await runProtonCli(BINARY, ['version'], {
      env: {},
      onStderr: (chunk) => stderr.push(chunk),
    });

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [binary, args, options] = spawnMock.mock.calls[0] ?? [];
    expect(binary).toBe(BINARY);
    expect(args).toEqual(['version', '--json']);
    expect(options).toMatchObject({ shell: false });
    expect(result).toEqual({
      code: 0,
      signal: null,
      stdout: '{"cliVersion":"0.9.0","sdkVersion":"0.25.0"}\n',
    });
    expect(stderr.join('')).toBe('progress 1/2\n');
  });

  it('does not append --json when json is false or already present', async () => {
    for (const [argv, json] of [
      [['auth', 'logout'], false],
      [['filesystem', 'list', '/', '--json'], true],
      [['filesystem', 'list', '/', '-j'], true],
    ] as const) {
      fakeSpawnOnce((child) => child.emit('close', 0, null));
      await runProtonCli(BINARY, argv, { json, env: {} });
    }
    expect(spawnMock.mock.calls.map((call) => call[1])).toEqual([
      ['auth', 'logout'],
      ['filesystem', 'list', '/', '--json'],
      ['filesystem', 'list', '/', '-j'],
    ]);
  });

  it('rejects when the process cannot be spawned', async () => {
    fakeSpawnOnce((child) => child.emit('error', new Error('ENOENT')));
    await expect(runProtonCli(BINARY, ['version'], { env: {} })).rejects.toThrow('ENOENT');
  });
});
