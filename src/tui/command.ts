import {
  DEFAULT_DOCS_FORMATS,
  DEFAULT_DOWNLOAD_TIMEOUT_SECONDS,
  DEFAULT_EDITOR_TIMEOUT_SECONDS,
  DEFAULT_PHASE1_RETRIES,
  DEFAULT_PACE,
  DEFAULT_SECTIONS,
  DEFAULT_SHEETS_FORMATS,
  type ExportConfig,
} from '../config.js';

export const PROGRAM_NAME = 'proton-drive-exporter';

/** Characters that need no quoting in POSIX shells. */
const SHELL_SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** POSIX shell quoting: bare when safe, otherwise single quotes (`'` written as `'\''`). Pure. */
export function shellQuote(value: string): string {
  if (SHELL_SAFE.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

/**
 * The command line that repeats this run without prompts (docs/history/PLAN.md 12 step 7). Only settings that
 * differ from the defaults are spelled out, plus `--out` and `--non-interactive`. Pure.
 */
export function equivalentCommand(config: Readonly<ExportConfig>): string {
  const args: string[] = ['--out', config.outDir];
  if (config.paths.length > 0) {
    // With --path only trash still counts among the sections (the others would be ignored).
    for (const remotePath of config.paths) args.push('--path', remotePath);
    if (config.include.includes('trash')) args.push('--include', 'trash');
  } else if (!sameList(config.include, DEFAULT_SECTIONS)) {
    for (const section of config.include) args.push('--include', section);
  }
  if (!sameList(config.docsFormats, DEFAULT_DOCS_FORMATS)) {
    args.push('--docs-formats', config.docsFormats.join(','));
  }
  if (!sameList(config.sheetsFormats, DEFAULT_SHEETS_FORMATS)) {
    args.push('--sheets-formats', config.sheetsFormats.join(','));
  }
  if (
    config.pace.minSeconds !== DEFAULT_PACE.minSeconds ||
    config.pace.maxSeconds !== DEFAULT_PACE.maxSeconds
  ) {
    args.push('--pace', `${config.pace.minSeconds}-${config.pace.maxSeconds}`);
  }
  if (config.headless) args.push('--headless');
  if (config.browserChannel !== 'chromium') args.push('--browser-channel', config.browserChannel);
  if (config.ephemeralProfile) args.push('--ephemeral-profile');
  if (config.dryRun) args.push('--dry-run');
  if (config.maxDepth !== undefined) args.push('--max-depth', String(config.maxDepth));
  if (config.verify) args.push('--verify');
  if (config.verifyAfter) args.push('--verify-after');
  if (config.fetchDigests) args.push('--fetch-digests');
  if (config.onlyDocs) args.push('--only-docs');
  if (config.skipDocs) args.push('--skip-docs');
  if (config.limit !== undefined) args.push('--limit', String(config.limit));
  if (config.phase1Retries !== DEFAULT_PHASE1_RETRIES) {
    args.push('--phase1-retries', String(config.phase1Retries));
  }
  if (config.editorTimeoutSeconds !== DEFAULT_EDITOR_TIMEOUT_SECONDS) {
    args.push('--editor-timeout', String(config.editorTimeoutSeconds));
  }
  if (config.downloadTimeoutSeconds !== DEFAULT_DOWNLOAD_TIMEOUT_SECONDS) {
    args.push('--download-timeout', String(config.downloadTimeoutSeconds));
  }
  for (const uid of config.uids) args.push('--uid', uid);
  if (config.cliPath !== undefined) args.push('--cli-path', config.cliPath);
  if (config.allowUnverifiedCli) args.push('--allow-unverified-cli');
  if (!config.screenshots) args.push('--no-screenshots');
  if (config.logoutAfter) args.push('--logout-after');
  if (config.verbose) args.push('--verbose');
  args.push('--non-interactive');
  return [PROGRAM_NAME, ...args.map(shellQuote)].join(' ');
}
