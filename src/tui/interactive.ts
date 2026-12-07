export interface InteractiveOptions {
  nonInteractive: boolean;
  stdinIsTTY?: boolean | undefined;
}

/** Interactive (wizard and prompts) only when stdin is a TTY and `--non-interactive` is unset. */
export function isInteractive(options: InteractiveOptions): boolean {
  const stdinIsTTY = options.stdinIsTTY ?? process.stdin.isTTY;
  return stdinIsTTY && !options.nonInteractive;
}
