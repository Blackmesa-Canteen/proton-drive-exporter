import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DisallowedCommandError } from '../../src/protonCli/allowlist.js';
import {
  ProtonCliSession,
  ProtonCliSessionBusyError,
  ProtonCliSessionError,
  SHELL_PROMPT,
  createSessionRunner,
  endsWithPrompt,
  formatShellLine,
  isSessionCommand,
  quoteShellToken,
  shellExitCode,
  type CliShell,
  type ProcessRunner,
  type ShellResult,
} from '../../src/protonCli/session.js';
import { UnsafeCredentialsStoreError, type ProtonCliResult } from '../../src/protonCli/spawn.js';

/**
 * Port of the official CLI's `splitQuotedLine` (ProtonDriveApps/sdk cli/src/cli/splitQuotedLine.ts,
 * tag cli/v0.9.0), to prove that `quoteShellToken` round-trips through the shell's own parser.
 */
function splitQuotedLine(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuote: false | '"' | "'" = false;
  let i = 0;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
  while (i < line.length) {
    const c = line[i];
    if (inQuote === '"') {
      if (c === '\\' && i + 1 < line.length && (line[i + 1] === '"' || line[i + 1] === '\\')) {
        current += line[i + 1];
        i += 2;
        continue;
      }
      if (c === '"') {
        inQuote = false;
        i++;
        continue;
      }
      current += c;
      i++;
      continue;
    }
    if (inQuote === "'") {
      if (c === "'") {
        inQuote = false;
        i++;
        continue;
      }
      current += c;
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      inQuote = c;
      i++;
      continue;
    }
    if (c === ' ' || c === '\t') {
      result.push(current);
      current = '';
      i++;
      while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
      continue;
    }
    current += c;
    i++;
  }
  if (inQuote) throw new Error('Unclosed quote in command line');
  result.push(current);
  return result;
}

/**
 * A stand-in for `proton-drive` without arguments: like the real shell (cli/src/cli/repl.ts and
 * readline.ts) it prints `proton-drive> `, reads one line with a fresh readline interface,
 * splits it, answers on stdout (errors on stderr) and exits with 2 on `exit` or end of input.
 * Paths select the behaviour: `/missing` (stderr error), `/warn` (stderr warning and a valid
 * listing), `/die` (exits 1), `/hang` (never answers), `/big` (a large listing in many writes).
 */
const FAKE_SHELL = (splitSource: string) => `
import * as readline from 'node:readline/promises';
import { appendFileSync } from 'node:fs';
${splitSource}
const mode = process.env.FAKE_SHELL_MODE ?? 'ok';
const log = process.env.FAKE_SHELL_LOG;
if (mode === 'no-prompt') {
  setInterval(() => {}, 1000);
} else if (mode === 'crash') {
  process.stderr.write('boom\\n');
  process.exit(1);
} else {
  for (;;) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const eof = new Promise((resolve) => rl.once('close', () => resolve(null)));
    const line = await Promise.race([rl.question('proton-drive> '), eof]);
    rl.close();
    if (line === null) process.exit(2);
    const trimmed = line.trim();
    if (trimmed === '') continue;
    if (trimmed === 'exit' || trimmed === 'quit') process.exit(2);
    const parts = splitQuotedLine(trimmed);
    if (log) appendFileSync(log, JSON.stringify(parts) + '\\n');
    const target = parts[2];
    if (target === '/die') process.exit(1);
    if (target === '/hang') await new Promise(() => setInterval(() => {}, 1000));
    if (target === '/missing') {
      console.error('Node not found: missing');
      continue;
    }
    if (target === '/warn') console.error('a warning');
    if (parts[1] === 'info') {
      console.log(JSON.stringify({ uid: 'v~l', path: target }));
      continue;
    }
    const count = target === '/big' ? 2000 : 1;
    process.stdout.write('[\\n');
    for (let i = 0; i < count; i++) {
      if (i > 0) process.stdout.write(',\\n');
      process.stdout.write(JSON.stringify({ path: target, i, note: 'proton-drive> inside a name' }));
    }
    process.stdout.write('\\n]\\n');
  }
}
`;

let tmp: string;
let binary: string;
let logFile: string;

function env(mode = 'ok'): NodeJS.ProcessEnv {
  return { ...process.env, FAKE_SHELL_MODE: mode, FAKE_SHELL_LOG: logFile };
}

async function loggedCommands(): Promise<string[][]> {
  const text = await readFile(logFile, 'utf8').catch(() => '');
  return text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as string[]);
}

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'pde-session-'));
  binary = path.join(tmp, 'proton-drive.mjs');
  logFile = path.join(tmp, 'commands.log');
  await writeFile(
    binary,
    `#!${process.execPath}\n${FAKE_SHELL(splitQuotedLine.toString().replace(/: string\[\]|: string|: false \| '"' \| "'"/g, ''))}`,
  );
  await chmod(binary, 0o755);
});

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe('shell line formatting', () => {
  it('only filesystem list and info run in the shell', () => {
    expect(isSessionCommand(['filesystem', 'list', '/my-files'])).toBe(true);
    expect(isSessionCommand(['filesystem', 'info', '/my-files'])).toBe(true);
    expect(isSessionCommand(['filesystem', 'download', '/my-files', '/tmp'])).toBe(false);
    expect(isSessionCommand(['takeout', 'run', '/tmp'])).toBe(false);
    expect(isSessionCommand(['version'])).toBe(false);
  });

  it('round-trips every argument through the official splitQuotedLine', () => {
    const tokens = [
      '/my-files/plain',
      '/my-files/with space/and  two',
      '/my-files/quote " and \\ backslash',
      "/my-files/it's",
      '/my-files/a\\/b (slash in a name)',
      '/my-files/日本語 😀 émoji',
      '/my-files/$(rm -rf ~) `x` ; | & > <',
      '/my-files/ leading and trailing ',
      '/my-files/VOLUMEID_____________~LINKID_______________',
      '',
      'exit',
    ];
    for (const token of tokens) {
      const argv = ['filesystem', 'list', token, '--json'];
      expect(splitQuotedLine(formatShellLine(argv))).toEqual(argv);
    }
    expect(quoteShellToken('/my-files/plain')).toBe('/my-files/plain');
    expect(quoteShellToken('a b')).toBe('"a b"');
    expect(quoteShellToken('a"b\\c')).toBe('"a\\"b\\\\c"');
  });

  it('refuses commands outside the shell subset and anything the allowlist refuses', () => {
    expect(() => formatShellLine(['filesystem', 'download', '/my-files/a', '/tmp'])).toThrow(
      DisallowedCommandError,
    );
    expect(() => formatShellLine(['auth', 'logout'])).toThrow(DisallowedCommandError);
    expect(() => formatShellLine(['filesystem', 'trash', '/my-files/a'])).toThrow(
      DisallowedCommandError,
    );
    // A newline would start a second command in the shell.
    expect(() =>
      formatShellLine(['filesystem', 'list', '/my-files/a\nfilesystem trash /x']),
    ).toThrow(DisallowedCommandError);
    expect(() => formatShellLine(['filesystem', 'list', ';'])).toThrow(DisallowedCommandError);
  });

  it('detects the prompt only at the start of a line', () => {
    expect(endsWithPrompt(SHELL_PROMPT)).toBe(true);
    expect(endsWithPrompt(`[\n]\n${SHELL_PROMPT}`)).toBe(true);
    expect(endsWithPrompt(`{"name":"x ${SHELL_PROMPT}`)).toBe(false);
    expect(endsWithPrompt('[\n')).toBe(false);
  });

  it('derives an exit code from stderr and the completeness of the JSON', () => {
    expect(shellExitCode('[\n]\n', '')).toBe(0);
    expect(shellExitCode('', '')).toBe(0);
    expect(shellExitCode('', 'Node not found: x\n')).toBe(1);
    expect(shellExitCode('[\n{"a":1}', 'network error\n')).toBe(1);
    expect(shellExitCode('[\n{"a":1}\n]\n', 'a warning\n')).toBe(0);
  });
});

describe('ProtonCliSession (fake shell process)', () => {
  it('runs commands one after another in one process and quotes paths for the shell', async () => {
    await rm(logFile, { force: true });
    const session = await ProtonCliSession.start(binary, { env: env() });
    try {
      const first = await session.run(['filesystem', 'list', '/my-files/a b']);
      expect(first.code).toBe(0);
      expect(JSON.parse(first.stdout)).toEqual([
        { path: '/my-files/a b', i: 0, note: 'proton-drive> inside a name' },
      ]);
      const info = await session.run(['filesystem', 'info', '/my-files/日本 "q"']);
      expect(JSON.parse(info.stdout)).toEqual({ uid: 'v~l', path: '/my-files/日本 "q"' });
      const big = await session.run(['filesystem', 'list', '/big']);
      expect((JSON.parse(big.stdout) as unknown[]).length).toBe(2000);
      expect(session.alive).toBe(true);
    } finally {
      await session.close();
    }
    expect(session.alive).toBe(false);
    expect(await loggedCommands()).toEqual([
      ['filesystem', 'list', '/my-files/a b', '--json'],
      ['filesystem', 'info', '/my-files/日本 "q"', '--json'],
      ['filesystem', 'list', '/big', '--json'],
    ]);
  });

  it('reports a command error (stderr, no output) as exit code 1 and keeps going', async () => {
    const session = await ProtonCliSession.start(binary, { env: env() });
    try {
      const missing = await session.run(['filesystem', 'list', '/missing']);
      expect(missing).toMatchObject({ code: 1, stdout: '', stderr: 'Node not found: missing\n' });
      const warned = await session.run(['filesystem', 'list', '/warn']);
      expect(warned.code).toBe(0);
      const ok = await session.run(['filesystem', 'list', '/ok']);
      expect(ok.code).toBe(0);
    } finally {
      await session.close();
    }
  });

  it('allows one command in flight only', async () => {
    const session = await ProtonCliSession.start(binary, { env: env() });
    try {
      const first = session.run(['filesystem', 'list', '/ok']);
      await expect(session.run(['filesystem', 'list', '/ok'])).rejects.toBeInstanceOf(
        ProtonCliSessionBusyError,
      );
      expect((await first).code).toBe(0);
    } finally {
      await session.close();
    }
  });

  it('fails a command whose process exits, and refuses further commands', async () => {
    const session = await ProtonCliSession.start(binary, { env: env() });
    await expect(session.run(['filesystem', 'list', '/die'])).rejects.toThrow(
      /the CLI shell exited \(code 1\)/,
    );
    expect(session.alive).toBe(false);
    await expect(session.run(['filesystem', 'list', '/ok'])).rejects.toBeInstanceOf(
      ProtonCliSessionError,
    );
    await session.close();
  });

  it('times out a command that never answers and kills the process', async () => {
    const session = await ProtonCliSession.start(binary, { env: env(), commandTimeoutMs: 300 });
    await expect(session.run(['filesystem', 'list', '/hang'])).rejects.toThrow(
      /did not answer within 0.3 s/,
    );
    await session.close();
    expect(session.alive).toBe(false);
  });

  it('fails to start without a prompt, or when the process exits at once', async () => {
    await expect(
      ProtonCliSession.start(binary, { env: env('no-prompt'), startTimeoutMs: 300 }),
    ).rejects.toThrow(/did not answer within 0.3 s/);
    await expect(ProtonCliSession.start(binary, { env: env('crash') })).rejects.toThrow(
      /exited \(code 1\)/,
    );
    await expect(
      ProtonCliSession.start(path.join(tmp, 'missing-binary'), { env: env() }),
    ).rejects.toThrow(/could not run \(ENOENT\)/);
  });

  it('refuses a plaintext credential store, like runProtonCli', async () => {
    await expect(
      ProtonCliSession.start(binary, {
        env: { ...env(), PROTON_DRIVE_CREDENTIALS_STORE: 'unsafe_file' },
      }),
    ).rejects.toBeInstanceOf(UnsafeCredentialsStoreError);
  });
});

/** A scripted shell for the runner tests. */
function stubShell(answers: (argv: readonly string[]) => Promise<ShellResult>) {
  const log = { runs: [] as string[][], closed: 0 };
  const shell: CliShell = {
    run: (argv) => {
      log.runs.push([...argv]);
      return answers(argv);
    },
    close: () => {
      log.closed += 1;
      return Promise.resolve();
    },
  };
  return { shell, log };
}

function stubProcess() {
  const calls: string[][] = [];
  const run: ProcessRunner = (_binary, argv) => {
    calls.push([...argv]);
    return Promise.resolve({ code: 0, signal: null, stdout: '[\n]\n' } satisfies ProtonCliResult);
  };
  return { run, calls };
}

const okShell = () =>
  Promise.resolve({ code: 0, signal: null, stdout: '[\n]\n', stderr: '' } satisfies ShellResult);

describe('createSessionRunner', () => {
  it('sends list/info through one shell and everything else per process (shell closed first)', async () => {
    const { shell, log } = stubShell(okShell);
    const proc = stubProcess();
    let opened = 0;
    const runner = createSessionRunner({
      fallback: proc.run,
      open: () => {
        opened += 1;
        return Promise.resolve(shell);
      },
    });
    await runner.run('pd', ['filesystem', 'list', '/my-files/a']);
    await runner.run('pd', ['filesystem', 'info', '/my-files/a']);
    expect(runner.mode).toBe('shell');
    await runner.run('pd', ['filesystem', 'download', '/my-files/a', '/tmp/x']);
    expect(log.closed).toBe(1);
    expect(runner.mode).toBe('idle');
    await runner.run('pd', ['filesystem', 'list', '/my-files/b']);
    await runner.close();
    expect(opened).toBe(2);
    expect(log.runs).toEqual([
      ['filesystem', 'list', '/my-files/a'],
      ['filesystem', 'info', '/my-files/a'],
      ['filesystem', 'list', '/my-files/b'],
    ]);
    expect(proc.calls).toEqual([['filesystem', 'download', '/my-files/a', '/tmp/x']]);
    expect(runner.shellCommands).toBe(3);
    expect(runner.fallbackReason).toBeNull();
  });

  it('falls back to one process per command when the shell does not start (warned once)', async () => {
    const proc = stubProcess();
    const reasons: string[] = [];
    let opened = 0;
    const runner = createSessionRunner({
      fallback: proc.run,
      open: () => {
        opened += 1;
        return Promise.reject(
          new ProtonCliSessionError('the CLI shell did not answer within 60 s'),
        );
      },
      onFallback: (reason) => reasons.push(reason),
    });
    await runner.run('pd', ['filesystem', 'list', '/a']);
    await runner.run('pd', ['filesystem', 'list', '/b']);
    expect(opened).toBe(1);
    expect(proc.calls).toEqual([
      ['filesystem', 'list', '/a'],
      ['filesystem', 'list', '/b'],
    ]);
    expect(reasons).toEqual(['the shell did not start: the CLI shell did not answer within 60 s']);
    expect(runner.mode).toBe('fallback');
  });

  it('re-runs the failed command per process when the shell misbehaves mid-way', async () => {
    let n = 0;
    const { shell, log } = stubShell(() => {
      n += 1;
      if (n === 2)
        return Promise.reject(new ProtonCliSessionError('the CLI shell exited (code 1)'));
      return okShell();
    });
    const proc = stubProcess();
    const reasons: string[] = [];
    const runner = createSessionRunner({
      fallback: proc.run,
      open: () => Promise.resolve(shell),
      onFallback: (reason) => reasons.push(reason),
    });
    await runner.run('pd', ['filesystem', 'list', '/a']);
    await runner.run('pd', ['filesystem', 'list', '/b']);
    await runner.run('pd', ['filesystem', 'list', '/c']);
    expect(log.runs.map((argv) => argv[2])).toEqual(['/a', '/b']);
    expect(log.closed).toBe(1);
    expect(proc.calls.map((argv) => argv[2])).toEqual(['/b', '/c']);
    expect(reasons).toEqual(['the CLI shell exited (code 1)']);
  });

  it('never falls back on a refused command or a second command in flight', async () => {
    const { shell } = stubShell(() =>
      Promise.reject(new DisallowedCommandError(['filesystem', 'list'], 'test')),
    );
    const proc = stubProcess();
    const runner = createSessionRunner({ fallback: proc.run, open: () => Promise.resolve(shell) });
    await expect(runner.run('pd', ['filesystem', 'list', '/a'])).rejects.toBeInstanceOf(
      DisallowedCommandError,
    );
    const busy = stubShell(() => Promise.reject(new ProtonCliSessionBusyError()));
    const runner2 = createSessionRunner({
      fallback: proc.run,
      open: () => Promise.resolve(busy.shell),
    });
    await expect(runner2.run('pd', ['filesystem', 'list', '/a'])).rejects.toBeInstanceOf(
      ProtonCliSessionBusyError,
    );
    expect(proc.calls).toEqual([]);
  });

  it('end to end with the fake shell process: a dying shell falls back transparently', async () => {
    const proc = stubProcess();
    const reasons: string[] = [];
    const runner = createSessionRunner({
      fallback: proc.run,
      open: (bin) => ProtonCliSession.start(bin, { env: env() }),
      onFallback: (reason) => reasons.push(reason),
    });
    const ok = await runner.run(binary, ['filesystem', 'list', '/ok']);
    expect(ok.code).toBe(0);
    const died = await runner.run(binary, ['filesystem', 'list', '/die']);
    expect(died).toEqual({ code: 0, signal: null, stdout: '[\n]\n' });
    expect(reasons).toEqual(['the CLI shell exited (code 1)']);
    await runner.close();
  });
});
