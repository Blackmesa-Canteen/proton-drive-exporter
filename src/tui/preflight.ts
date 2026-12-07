import { log, note } from '@clack/prompts';

import { getSymbols, type Symbols } from './symbols.js';

/**
 * Result of the preflight checks (implemented in M1, src/preflight/). `null` means "not checked".
 */
export interface PreflightResult {
  cliPath: string | null;
  checksumVerified: boolean | null;
  cliVersion: string | null;
  sdkVersion: string | null;
  loggedIn: boolean | null;
}

/** Placeholder shown by the M0 scaffold: nothing has been checked yet. */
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
  const lines = [
    `Official CLI    ${cli}`,
    `Checksum        ${status(result.checksumVerified, symbols, 'SHA-512 verified', 'MISMATCH or unknown version')}`,
    `CLI version     ${result.cliVersion ?? `${symbols.pending} unknown`}`,
    `SDK version     ${result.sdkVersion ?? `${symbols.pending} unknown`}`,
    `Logged in       ${status(result.loggedIn, symbols, 'yes', 'no')}`,
  ];
  if (result.loggedIn === false) {
    lines.push('', `Log in outside this tool with: ${LOGIN_COMMAND}`);
  }
  return lines;
}

export function renderPreflight(result: Readonly<PreflightResult>, placeholder = false): void {
  const title = placeholder ? 'Preflight (placeholder: checks arrive in M1)' : 'Preflight';
  note(formatPreflight(result, getSymbols()).join('\n'), title);
  if (result.checksumVerified === false) {
    log.warn('The proton-drive binary did not match a pinned checksum.');
  }
}
