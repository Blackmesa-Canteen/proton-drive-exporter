/**
 * Status symbols with an ASCII fallback. Meaning is always carried by words as well, never by
 * symbol or colour alone. Colour handling (including `NO_COLOR`) is left to @clack/prompts.
 */
export interface Symbols {
  ok: string;
  fail: string;
  warn: string;
  pending: string;
  bullet: string;
  arrow: string;
}

export const UNICODE_SYMBOLS: Readonly<Symbols> = {
  ok: '✔',
  fail: '✖',
  warn: '▲',
  pending: '○',
  bullet: '•',
  arrow: '→',
};

export const ASCII_SYMBOLS: Readonly<Symbols> = {
  ok: '[ok]',
  fail: '[x]',
  warn: '[!]',
  pending: '[ ]',
  bullet: '-',
  arrow: '->',
};

/**
 * Same heuristic as @clack/prompts (`is-unicode-supported`), plus `TERM=dumb`, so the symbols in
 * our own text match the ones clack draws around it.
 */
export function supportsUnicode(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (env.TERM === 'dumb') return false;
  if (platform !== 'win32') return env.TERM !== 'linux';
  return Boolean(
    env.CI ||
    env.WT_SESSION ||
    env.TERMINUS_SUBLIME ||
    env.ConEmuTask === '{cmd::Cmder}' ||
    env.TERM_PROGRAM === 'vscode' ||
    env.TERM === 'xterm-256color' ||
    env.TERM === 'alacritty',
  );
}

export function getSymbols(unicode: boolean = supportsUnicode()): Readonly<Symbols> {
  return unicode ? UNICODE_SYMBOLS : ASCII_SYMBOLS;
}
