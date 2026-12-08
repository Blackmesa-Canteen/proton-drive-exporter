import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

import { assertAllowed } from './allowlist.js';

export interface RunProtonCliOptions {
  /** Append `--json`. Defaults to true; pass false only for commands without JSON output. */
  json?: boolean;
  /** Receives stderr as it arrives (progress output of the official CLI). */
  onStderr?: (chunk: string) => void;
  /** Environment for the child. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  signal?: AbortSignal;
}

export interface ProtonCliResult {
  /** Exit code, or null when the process was killed by a signal. */
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
}

export class UnsafeCredentialsStoreError extends Error {
  override readonly name = 'UnsafeCredentialsStoreError';
  constructor() {
    super(
      'PROTON_DRIVE_CREDENTIALS_STORE=unsafe_file is set. This tool refuses to run the official ' +
        'CLI with a plaintext credential file; use the OS keyring (default) or "pass".',
    );
  }
}

/**
 * Runs the official `proton-drive` binary with an allowlisted argv.
 *
 * - `assertAllowed` runs before anything is spawned.
 * - No shell is involved: arguments are passed as an array to `child_process.spawn`.
 * - stdout is collected and returned; stderr is streamed to `onStderr`.
 */
export async function runProtonCli(
  binary: string,
  argv: readonly string[],
  opts: RunProtonCliOptions = {},
): Promise<ProtonCliResult> {
  assertAllowed(argv);
  if (typeof binary !== 'string' || binary.length === 0) {
    throw new TypeError('runProtonCli: binary path must be a non-empty string');
  }
  const env = opts.env ?? process.env;
  if (env.PROTON_DRIVE_CREDENTIALS_STORE === 'unsafe_file') {
    throw new UnsafeCredentialsStoreError();
  }

  const wantsJson = opts.json !== false;
  const finalArgv =
    wantsJson && !argv.includes('--json') && !argv.includes('-j') ? [...argv, '--json'] : [...argv];

  return new Promise<ProtonCliResult>((resolve, reject) => {
    const child = spawn(binary, finalArgv, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env,
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });

    const stdoutChunks: string[] = [];
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      opts.onStderr?.(chunk);
    });

    child.once('error', reject);
    child.once('close', (code, signal) => {
      resolve({ code, signal, stdout: stdoutChunks.join('') });
    });
  });
}

/**
 * Starts the official CLI's interactive shell: the binary with NO arguments (official CLI 0.9.0,
 * cli/src/cli/index.ts `shouldStartRepl`), stdin/stdout/stderr as pipes, no OS shell. Only
 * `ProtonCliSession` (src/protonCli/session.ts) uses it; it checks every line it writes with
 * `assertAllowed`. Refuses `PROTON_DRIVE_CREDENTIALS_STORE=unsafe_file` like `runProtonCli`.
 */
export function spawnProtonCliShell(
  binary: string,
  env: NodeJS.ProcessEnv = process.env,
): ChildProcessWithoutNullStreams {
  if (typeof binary !== 'string' || binary.length === 0) {
    throw new TypeError('spawnProtonCliShell: binary path must be a non-empty string');
  }
  if (env.PROTON_DRIVE_CREDENTIALS_STORE === 'unsafe_file') {
    throw new UnsafeCredentialsStoreError();
  }
  return spawn(binary, [], {
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env,
  });
}

export class StreamedJsonParseError extends Error {
  override readonly name = 'StreamedJsonParseError';
  /** Items successfully parsed before the failure (useful when the CLI died mid-stream). */
  readonly partial: unknown[];
  readonly truncated: boolean;

  constructor(message: string, partial: unknown[], truncated: boolean) {
    super(message);
    this.partial = partial;
    this.truncated = truncated;
  }
}

/**
 * Parses the official CLI's streamed JSON array output (`printIterable` in
 * cli/src/cli/formatters.ts): `[\n{...},\n{...}\n]\n`.
 *
 * A complete document is parsed as plain JSON. If that fails (for example the process was killed
 * mid-stream, or a stray line precedes the array), it falls back to a line-based parse of one
 * element per line between a `[` line and a `]` line, and throws `StreamedJsonParseError` with
 * the elements read so far when the array is not closed.
 */
export function parseStreamedJsonArray(stdout: string): unknown[] {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    throw new StreamedJsonParseError('empty output, expected a JSON array', [], true);
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) {
      throw new StreamedJsonParseError('output is JSON but not an array', [], false);
    }
    return parsed as unknown[];
  } catch (error) {
    if (error instanceof StreamedJsonParseError) throw error;
  }

  const lines = trimmed.split(/\r?\n/).map((line) => line.trim());
  const start = lines.indexOf('[');
  if (start === -1) {
    throw new StreamedJsonParseError('no opening "[" line found', [], false);
  }
  const items: unknown[] = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (line === ']') return items;
    if (line.length === 0) continue;
    const element = line.endsWith(',') ? line.slice(0, -1) : line;
    try {
      items.push(JSON.parse(element) as unknown);
    } catch {
      throw new StreamedJsonParseError(`line ${i + 1} is not a JSON element`, items, false);
    }
  }
  throw new StreamedJsonParseError('array was not closed (output truncated)', items, true);
}
