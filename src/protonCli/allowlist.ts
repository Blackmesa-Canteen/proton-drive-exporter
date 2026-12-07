/**
 * The only official `proton-drive` CLI subcommands this tool may ever run.
 *
 * Every subcommand here is read-only toward the Proton account, except `auth logout`, which only
 * clears the local session and is used solely when the user passes `--logout-after`. Write
 * subcommands (upload, move, rename, copy, create-folder, trash, delete, restore, empty-trash,
 * sharing, album, photo upload) are deliberately absent and must never be added.
 *
 * Changing this list is a security-relevant change: see CONTRIBUTING.md.
 */
export const ALLOWED_COMMAND_PREFIXES = [
  ['version'],
  ['filesystem', 'list'],
  ['filesystem', 'info'],
  ['filesystem', 'download'],
  ['photo', 'download'],
  ['takeout', 'run'],
  ['auth', 'logout'],
] as const satisfies readonly (readonly string[])[];

export type AllowedCommandPrefix = (typeof ALLOWED_COMMAND_PREFIXES)[number];

/**
 * Standalone tokens that only make sense to a shell. We never spawn a shell, so these would be
 * passed literally, but their presence means a caller built argv from untrusted text: refuse.
 */
const SHELL_OPERATOR_TOKENS: ReadonlySet<string> = new Set([
  ';',
  '&',
  '&&',
  '|',
  '||',
  '>',
  '>>',
  '<',
  '`',
  '$(',
]);

// Control characters (NUL, newlines and friends) are never valid in a CLI argument we build.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export class DisallowedCommandError extends Error {
  override readonly name = 'DisallowedCommandError';
  readonly argv: readonly string[];

  constructor(argv: readonly string[], reason: string) {
    // The message names only the command tokens, never paths or names (they may be private).
    super(`Refusing to run proton-drive command: ${reason}`);
    this.argv = [...argv];
  }
}

function describeCommand(argv: readonly string[]): string {
  return argv.slice(0, 2).join(' ') || '(empty)';
}

/** Returns the allowlisted prefix `argv` starts with, or undefined. */
export function matchAllowedPrefix(argv: readonly string[]): AllowedCommandPrefix | undefined {
  return ALLOWED_COMMAND_PREFIXES.find(
    (prefix) =>
      argv.length >= prefix.length && prefix.every((token, index) => argv[index] === token),
  );
}

/**
 * Throws `DisallowedCommandError` unless `argv` starts with an allowlisted command prefix and
 * contains no shell operator tokens or control characters. Options must come after the command
 * tokens, so a leading flag (for example `--verbose filesystem trash`) is refused too.
 */
export function assertAllowed(argv: readonly string[]): void {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new DisallowedCommandError([], 'empty command');
  }
  if (!argv.every((arg) => typeof arg === 'string')) {
    throw new DisallowedCommandError([], 'non-string argument');
  }
  if (matchAllowedPrefix(argv) === undefined) {
    throw new DisallowedCommandError(argv, `"${describeCommand(argv)}" is not on the allowlist`);
  }
  for (const arg of argv) {
    if (SHELL_OPERATOR_TOKENS.has(arg.trim())) {
      throw new DisallowedCommandError(argv, 'argument is a shell operator');
    }
    if (CONTROL_CHARS.test(arg)) {
      throw new DisallowedCommandError(argv, 'argument contains a control character');
    }
  }
}
