import { log, note } from '@clack/prompts';

import { getSymbols, type Symbols } from './symbols.js';

/**
 * Result of the preflight checks (src/preflight/runPreflight). `null` means "not checked".
 */
export interface PreflightResult {
  cliPath: string | null;
  checksumVerified: boolean | null;
  cliVersion: string | null;
  sdkVersion: string | null;
  loggedIn: boolean | null;
  /** The checksum is unknown but `--allow-unverified-cli` was passed. */
  unverifiedAllowed?: boolean;
  /** Non-blocking findings, shown under the panel. */
  warnings?: readonly string[];
}

/** Initial state: nothing has been checked yet. */
export const PLACEHOLDER_PREFLIGHT: Readonly<PreflightResult> = {
  cliPath: null,
  checksumVerified: null,
  cliVersion: null,
  sdkVersion: null,
  loggedIn: null,
};

export const LOGIN_COMMAND = 'proton-drive auth login';

function status(value: boolean | null, symbols: Readonly<Symbols>, ok: string, bad: string) {
  if (value === null) return `${symbols.pending} not checked`;
  return value ? `${symbols.ok} ${ok}` : `${symbols.fail} ${bad}`;
}

/** Plain-text lines for the preflight panel. Pure, so it can be snapshot-tested. */
export function formatPreflight(
  result: Readonly<PreflightResult>,
  symbols: Readonly<Symbols>,
): string[] {
  const cli =
    result.cliPath === null ? `${symbols.pending} not located` : `${symbols.ok} ${result.cliPath}`;
  const checksum =
    result.checksumVerified === false && result.unverifiedAllowed === true
      ? `${symbols.warn} not pinned (allowed by --allow-unverified-cli)`
      : status(result.checksumVerified, symbols, 'SHA-512 verified', 'MISMATCH or unknown version');
  const lines = [
    `Official CLI    ${cli}`,
    `Checksum        ${checksum}`,
    `CLI version     ${result.cliVersion ?? `${symbols.pending} unknown`}`,
    `SDK version     ${result.sdkVersion ?? `${symbols.pending} unknown`}`,
    `Logged in       ${status(result.loggedIn, symbols, 'yes', 'no')}`,
  ];
  if (result.loggedIn === false) {
    lines.push('', `Log in outside this tool with: ${LOGIN_COMMAND}`);
  }
  if (result.warnings !== undefined && result.warnings.length > 0) {
    lines.push('', ...result.warnings.map((warning) => `${symbols.warn} ${warning}`));
  }
  return lines;
}

export function renderPreflight(result: Readonly<PreflightResult>): void {
  note(formatPreflight(result, getSymbols()).join('\n'), 'Preflight');
  if (result.checksumVerified === false) {
    log.warn('The proton-drive binary did not match a pinned checksum.');
  }
}
