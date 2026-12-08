import type { Logger } from '../util/logger.js';
import { DisallowedCommandError, assertAllowed } from './allowlist.js';
import {
  UnsafeCredentialsStoreError,
  spawnProtonCliShell,
  type ProtonCliResult,
  type RunProtonCliOptions,
} from './spawn.js';

type ShellChild = ReturnType<typeof spawnProtonCliShell>;

/**
 * One long-lived official CLI process for many read-only commands (the CLI's interactive shell).
 *
 * Every `proton-drive <command>` start costs about 5 s (Bun runtime plus session load). Started
 * without arguments, the CLI runs a shell instead (official CLI 0.9.0, read from
 * ProtonDriveApps/sdk at tag cli/v0.9.0 on 2026-12-08, see docs/facts.md):
 * - `cli/src/cli/index.ts` `shouldStartRepl`: no first argument starts the shell;
 * - `cli/src/cli/repl.ts` `startRepl`: loads the session once (`init`), then loops: prompt
 *   `proton-drive> `, read one line, `splitQuotedLine`, run the command with that session.
 *   `exit`, `quit` or end of input leave the loop (process exit code 2, `ExitError`);
 * - `cli/src/cli/readline.ts` `question`: a fresh `node:readline/promises` interface on stdin for
 *   every prompt, closed after the answer. It works with a pipe (no TTY needed), but lines that
 *   arrive together are lost when the interface closes: write exactly one line, then wait for
 *   the next prompt (verified with the real 0.9.0 binary, see docs/facts.md);
 * - `cli/src/cli/run.ts` `runCommand`: per-command options are parsed per line, so `--json`
 *   works per command. Recoverable errors (`ProtonDriveError`, `CommandError` such as
 *   "Node not found" or "You need to login first") are printed on stderr and the shell goes on;
 *   any other error ends the process;
 * - `cli/src/cli/splitQuotedLine.ts`: POSIX-like word splitting. Inside double quotes only `\"`
 *   and `\\` are escapes; single-quoted text is literal; no other expansion happens.
 *
 * Output framing: the shell writes the prompt to stdout before reading each line, and JSON
 * output always ends with a newline, so a response is complete when stdout ends with
 * `\nproton-drive> ` (or is only the prompt). A newline inside a JSON string is escaped, so this
 * sequence cannot occur inside JSON output. There is no exit code per command: a command failed
 * when it wrote to stderr and stdout is not a complete JSON document (`shellExitCode`).
 *
 * Only the read-only listing commands in `SESSION_COMMANDS` may go through the shell, one at a
 * time: a second call while one is in flight is refused (`ProtonCliSessionBusyError`), by design
 * (human pace, docs/history/PLAN.md 3.2, and the SDK's guideline against aggressive traversal).
 */

export const SHELL_PROMPT = 'proton-drive> ';

/** Read-only commands that may run in the shell (downloads and takeout never do). */
export const SESSION_COMMANDS = [
  ['filesystem', 'list'],
  ['filesystem', 'info'],
] as const satisfies readonly (readonly string[])[];

export const DEFAULT_SESSION_START_TIMEOUT_MS = 60_000;
export const DEFAULT_SESSION_COMMAND_TIMEOUT_MS = 120_000;
/** After the prompt shows: time for the command's stderr (a separate pipe) to arrive. */
export const DEFAULT_SESSION_SETTLE_MS = 30;
const CLOSE_GRACE_MS = 5_000;

export function isSessionCommand(argv: readonly string[]): boolean {
  return SESSION_COMMANDS.some(
    (prefix) =>
      argv.length >= prefix.length && prefix.every((token, index) => argv[index] === token),
  );
}

/** The shell could not start, stopped, timed out or answered in an unexpected way. */
export class ProtonCliSessionError extends Error {
  override readonly name: string = 'ProtonCliSessionError';
}

/** A second command while one is still in flight. Never retried: it is a programming error. */
export class ProtonCliSessionBusyError extends ProtonCliSessionError {
  override readonly name = 'ProtonCliSessionBusyError';
  constructor() {
    super('the CLI shell runs one command at a time; a command is still in flight');
  }
}

const SAFE_TOKEN = /^[A-Za-z0-9_@%+=:,./~-]+$/;

/**
 * Quotes one argument for the shell's `splitQuotedLine`: bare when it has only safe characters,
 * otherwise in double quotes with `\` and `"` escaped (the only escapes the parser knows). Pure.
 */
export function quoteShellToken(token: string): string {
  if (SAFE_TOKEN.test(token)) return token;
  return `"${token.replace(/[\\"]/g, (char) => `\\${char}`)}"`;
}

/**
 * The command line written to the shell for `argv`. `assertAllowed` runs first (allowlist, no
 * shell operators, no control characters, hence no newline that could start a second command),
 * then the command must be one of `SESSION_COMMANDS`. Pure apart from the throw.
 */
export function formatShellLine(argv: readonly string[]): string {
  assertAllowed(argv);
  if (!isSessionCommand(argv)) {
    throw new DisallowedCommandError(argv, 'only filesystem list/info run in the CLI shell');
  }
  return argv.map(quoteShellToken).join(' ');
}

function isCompleteJson(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * Exit code equivalent for one shell command: 0 when nothing was written to stderr, or when
 * stdout is a complete JSON document anyway (a warning); 1 otherwise (an error message, possibly
 * after a truncated listing). Pure.
 */
export function shellExitCode(stdout: string, stderr: string): number {
  if (stderr.trim().length === 0) return 0;
  return isCompleteJson(stdout) ? 0 : 1;
}

/** True when `buffer` ends with a prompt at the start of a line. Pure. */
export function endsWithPrompt(buffer: string): boolean {
  if (!buffer.endsWith(SHELL_PROMPT)) return false;
  const before = buffer.length - SHELL_PROMPT.length;
  return before === 0 || buffer[before - 1] === '\n';
}

export interface ShellResult extends ProtonCliResult {
  stderr: string;
}

/** What the session runner needs from a shell (the real one, or a stub in tests). */
export interface CliShell {
  run(argv: readonly string[], opts?: Pick<RunProtonCliOptions, 'json'>): Promise<ShellResult>;
  close(): Promise<void>;
}

export type OpenCliShell = (binary: string) => Promise<CliShell>;

export interface ProtonCliSessionOptions {
  env?: NodeJS.ProcessEnv;
  startTimeoutMs?: number;
  commandTimeoutMs?: number;
  settleMs?: number;
  logger?: Logger;
}

interface Waiter {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class ProtonCliSession implements CliShell {
  readonly #child: ShellChild;
  readonly #commandTimeoutMs: number;
  readonly #settleMs: number;
  readonly #logger: Logger | undefined;
  #stdout = '';
  #stderr = '';
  #waiter: Waiter | null = null;
  #settleTimer: NodeJS.Timeout | null = null;
  #busy = false;
  #exited: string | null = null;
  #exitPromise: Promise<void>;

  private constructor(child: ShellChild, options: ProtonCliSessionOptions) {
    this.#child = child;
    this.#commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_SESSION_COMMAND_TIMEOUT_MS;
    this.#settleMs = options.settleMs ?? DEFAULT_SESSION_SETTLE_MS;
    this.#logger = options.logger;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      this.#stdout += chunk;
      this.#checkPrompt();
    });
    child.stderr.on('data', (chunk: string) => {
      this.#stderr += chunk;
    });
    // A write after the process died must not crash the tool (EPIPE).
    child.stdin.on('error', (error) => {
      this.#markExited(`stdin error (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
    });
    this.#exitPromise = new Promise((resolve) => {
      child.once('error', (error) => {
        this.#markExited(`could not run (${(error as NodeJS.ErrnoException).code ?? error.name})`);
        resolve();
      });
      child.once('exit', (code, signal) => {
        this.#markExited(`exited (code ${String(code)}${signal ? `, signal ${signal}` : ''})`);
        resolve();
      });
    });
  }

  /**
   * Starts `binary` without arguments (shell mode, no OS shell involved) and waits for its first
   * prompt. Throws `ProtonCliSessionError` when no prompt shows within `startTimeoutMs`.
   */
  static async start(
    binary: string,
    options: ProtonCliSessionOptions = {},
  ): Promise<ProtonCliSession> {
    const child = spawnProtonCliShell(binary, options.env ?? process.env);
    const session = new ProtonCliSession(child, options);
    try {
      await session.#waitForPrompt(options.startTimeoutMs ?? DEFAULT_SESSION_START_TIMEOUT_MS);
    } catch (error) {
      session.#kill();
      throw error;
    }
    if (session.#stdout !== SHELL_PROMPT || session.#stderr.length > 0) {
      session.#logger?.debug(
        { stdoutBytes: session.#stdout.length, stderrBytes: session.#stderr.length },
        'CLI shell printed something before its first prompt',
      );
    }
    session.#stdout = '';
    session.#stderr = '';
    return session;
  }

  /** False once the process has exited (or could not be started). */
  get alive(): boolean {
    return this.#exited === null;
  }

  /**
   * Runs one allowlisted read-only command and returns its output, like `runProtonCli`
   * (`--json` appended unless `json: false`). The exit code is derived (`shellExitCode`).
   */
  async run(
    argv: readonly string[],
    opts: Pick<RunProtonCliOptions, 'json'> = {},
  ): Promise<ShellResult> {
    const wantsJson = opts.json !== false;
    const finalArgv =
      wantsJson && !argv.includes('--json') && !argv.includes('-j')
        ? [...argv, '--json']
        : [...argv];
    const line = formatShellLine(finalArgv);
    if (this.#busy) throw new ProtonCliSessionBusyError();
    if (this.#exited !== null) {
      throw new ProtonCliSessionError(`the CLI shell is not running (${this.#exited})`);
    }
    this.#busy = true;
    try {
      if (this.#stderr.length > 0) {
        this.#logger?.debug({ bytes: this.#stderr.length }, 'CLI shell stderr between commands');
      }
      this.#stdout = '';
      this.#stderr = '';
      const answered = this.#waitForPrompt(this.#commandTimeoutMs);
      this.#child.stdin.write(`${line}\n`);
      await answered;
      const stdout = this.#stdout.slice(0, -SHELL_PROMPT.length);
      const stderr = this.#stderr;
      this.#stdout = '';
      this.#stderr = '';
      return { code: shellExitCode(stdout, stderr), signal: null, stdout, stderr };
    } catch (error) {
      // The shell's state is unknown after a timeout: it must not be used again.
      this.#kill();
      throw error;
    } finally {
      this.#busy = false;
    }
  }

  /** Ends the shell (`exit`, end of input), killing it if it does not exit in time. */
  async close(): Promise<void> {
    if (this.#exited === null) {
      try {
        if (!this.#busy) this.#child.stdin.write('exit\n');
        this.#child.stdin.end();
      } catch {
        // Already gone.
      }
      const timer = setTimeout(() => this.#kill(), CLOSE_GRACE_MS);
      timer.unref();
      await this.#exitPromise;
      clearTimeout(timer);
    }
    this.#clearSettle();
  }

  #waitForPrompt(timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.#exited !== null) {
        reject(new ProtonCliSessionError(`the CLI shell ${this.#exited}`));
        return;
      }
      const timer = setTimeout(() => {
        this.#waiter = null;
        this.#clearSettle();
        reject(
          new ProtonCliSessionError(`the CLI shell did not answer within ${timeoutMs / 1000} s`),
        );
      }, timeoutMs);
      this.#waiter = { resolve, reject, timer };
      this.#checkPrompt();
    });
  }

  #checkPrompt(): void {
    if (this.#waiter === null || this.#settleTimer !== null || !endsWithPrompt(this.#stdout)) {
      return;
    }
    this.#settleTimer = setTimeout(() => {
      this.#settleTimer = null;
      const waiter = this.#waiter;
      if (waiter === null) return;
      // More output arrived meanwhile: the prompt was not the end after all.
      if (!endsWithPrompt(this.#stdout)) return;
      this.#waiter = null;
      clearTimeout(waiter.timer);
      waiter.resolve();
    }, this.#settleMs);
  }

  #clearSettle(): void {
    if (this.#settleTimer !== null) clearTimeout(this.#settleTimer);
    this.#settleTimer = null;
  }

  #markExited(reason: string): void {
    if (this.#exited !== null) return;
    this.#exited = reason;
    this.#clearSettle();
    const waiter = this.#waiter;
    if (waiter !== null) {
      this.#waiter = null;
      clearTimeout(waiter.timer);
      waiter.reject(new ProtonCliSessionError(`the CLI shell ${reason}`));
    }
  }

  #kill(): void {
    if (this.#exited !== null) return;
    this.#child.kill('SIGKILL');
  }
}

/** Signature of `runProtonCli` (the per-process fallback). */
export type ProcessRunner = (
  binary: string,
  argv: readonly string[],
  opts?: RunProtonCliOptions,
) => Promise<ProtonCliResult>;

export interface SessionRunnerOptions {
  /** Per-process runner: commands the shell does not take, and everything after a fallback. */
  fallback: ProcessRunner;
  /** Starts a shell. */
  open: OpenCliShell;
  /** Called once, when the runner gives up on the shell (the reason names no path or name). */
  onFallback?: (reason: string) => void;
  logger?: Logger;
}

export interface SessionRunner {
  /** Drop-in for `runProtonCli`. Callers must await each call (one in flight). */
  run: ProcessRunner;
  /** Ends the shell, if one is open. The runner can still be used (per process) afterwards. */
  close(): Promise<void>;
  readonly mode: 'idle' | 'shell' | 'fallback';
  /** Why the runner fell back to one process per command; null while it has not. */
  readonly fallbackReason: string | null;
  /** Commands answered by the shell. */
  readonly shellCommands: number;
}

/**
 * A `runProtonCli` replacement that sends `filesystem list|info` through one shell process
 * (opened on first use) and falls back to one process per command for good when the shell does
 * not start or misbehaves (timeout, exit, unexpected output): the failed command is then run
 * again per process, so callers see no difference except speed. Any other command closes the
 * shell first and runs per process, so two CLI processes never run at the same time.
 */
export function createSessionRunner(options: SessionRunnerOptions): SessionRunner {
  let shell: CliShell | null = null;
  let shellBinary: string | null = null;
  let mode: SessionRunner['mode'] = 'idle';
  let fallbackReason: string | null = null;
  let shellCommands = 0;

  const closeShell = async () => {
    const open = shell;
    shell = null;
    if (open === null) return;
    try {
      await open.close();
    } catch (error) {
      options.logger?.debug({ error: String(error) }, 'could not close the CLI shell cleanly');
    }
  };

  const giveUp = async (reason: string) => {
    options.logger?.debug({ reason }, 'CLI shell mode unavailable; one process per command');
    await closeShell();
    if (mode !== 'fallback') {
      mode = 'fallback';
      fallbackReason = reason;
      options.onFallback?.(reason);
    }
  };

  const describe = (error: unknown) =>
    error instanceof ProtonCliSessionError
      ? error.message
      : `${error instanceof Error ? error.name : 'error'} from the CLI shell`;

  const run: ProcessRunner = async (binary, argv, opts = {}) => {
    const shellable = mode !== 'fallback' && isSessionCommand(argv) && opts.onStderr === undefined;
    if (!shellable) {
      await closeShell();
      if (mode === 'shell') mode = 'idle';
      return options.fallback(binary, argv, opts);
    }
    if (shell !== null && shellBinary !== binary) await closeShell();
    if (shell === null) {
      try {
        shell = await options.open(binary);
        shellBinary = binary;
        mode = 'shell';
      } catch (error) {
        if (error instanceof UnsafeCredentialsStoreError || error instanceof TypeError) throw error;
        await giveUp(`the shell did not start: ${describe(error)}`);
        return options.fallback(binary, argv, opts);
      }
    }
    try {
      const result = await shell.run(argv, opts.json !== undefined ? { json: opts.json } : {});
      shellCommands += 1;
      return { code: result.code, signal: result.signal, stdout: result.stdout };
    } catch (error) {
      if (error instanceof DisallowedCommandError || error instanceof ProtonCliSessionBusyError) {
        throw error;
      }
      await giveUp(describe(error));
      return options.fallback(binary, argv, opts);
    }
  };

  return {
    run,
    async close() {
      await closeShell();
      if (mode === 'shell') mode = 'idle';
    },
    get mode() {
      return mode;
    },
    get fallbackReason() {
      return fallbackReason;
    },
    get shellCommands() {
      return shellCommands;
    },
  };
}
