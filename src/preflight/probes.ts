import { LOGIN_COMMAND } from '../tui/preflight.js';
import {
  StreamedJsonParseError,
  parseStreamedJsonArray,
  runProtonCli,
  type ProtonCliResult,
  type RunProtonCliOptions,
} from '../protonCli/spawn.js';

/** Signature of `runProtonCli`, injectable so tests never spawn a real binary. */
export type RunProtonCli = (
  binary: string,
  argv: readonly string[],
  opts?: RunProtonCliOptions,
) => Promise<ProtonCliResult>;

/** Upper bound for a probe; both probes are single small requests. */
export const PROBE_TIMEOUT_MS = 60_000;

export class CliProbeError extends Error {
  override readonly name = 'CliProbeError';
  readonly code: number | null;

  constructor(message: string, code: number | null) {
    super(message);
    this.code = code;
  }
}

export class NotLoggedInError extends Error {
  override readonly name = 'NotLoggedInError';
  constructor() {
    super(
      `The official CLI is not logged in. Log in outside this tool with: ${LOGIN_COMMAND}\n` +
        'Then run this tool again. This tool never asks for or handles your Proton credentials.',
    );
  }
}

/** First non-empty line of the CLI's stderr, shortened, for error messages. */
function summariseStderr(stderr: string): string {
  const line = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (line === undefined) return '';
  return `: ${line.length > 200 ? `${line.slice(0, 200)}...` : line}`;
}

async function runProbe(
  run: RunProtonCli,
  binary: string,
  argv: readonly string[],
): Promise<ProtonCliResult & { stderr: string }> {
  const stderr: string[] = [];
  const result = await run(binary, argv, {
    onStderr: (chunk) => stderr.push(chunk),
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  return { ...result, stderr: stderr.join('') };
}

export interface VersionInfo {
  cliVersion: string | null;
  sdkVersion: string | null;
  /** Parsed JSON, or the trimmed text when stdout was not JSON. Kept for the manifest. */
  raw: unknown;
}

const SEMVER = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/;

function pickString(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) return value;
    if (typeof value === 'object' && value !== null) {
      const nested = (value as Record<string, unknown>).version;
      if (typeof nested === 'string' && nested.length > 0) return nested;
    }
  }
  return null;
}

/**
 * Extracts CLI and SDK versions from `version --json` output.
 *
 * UNVERIFIED shape (docs/facts.md (unknowns)): only "prints CLI and SDK version" is known. Accepted:
 * an object with `cliVersion`/`version`/`cli` and `sdkVersion`/`sdk` (strings, or objects with a
 * `version` string); otherwise the first two semver-looking strings in the text are taken as CLI
 * and SDK version, in that order.
 */
export function parseVersionOutput(stdout: string): VersionInfo {
  const text = stdout.trim();
  let raw: unknown = text;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    // Not JSON: fall back to the text scan below.
  }
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    const cliVersion = pickString(record, ['cliVersion', 'version', 'cli']);
    const sdkVersion = pickString(record, ['sdkVersion', 'sdk']);
    if (cliVersion !== null || sdkVersion !== null) return { cliVersion, sdkVersion, raw };
  }
  const matches = [...text.matchAll(new RegExp(SEMVER, 'g'))].map((m) => m[0]);
  return { cliVersion: matches[0] ?? null, sdkVersion: matches[1] ?? null, raw };
}

/** Runs `proton-drive version --json`. A non-zero exit is an error; an unknown shape is not. */
export async function probeVersion(
  binary: string,
  run: RunProtonCli = runProtonCli,
): Promise<VersionInfo> {
  const result = await runProbe(run, binary, ['version']);
  if (result.code !== 0) {
    throw new CliProbeError(
      `"proton-drive version" failed with exit code ${String(result.code)}${summariseStderr(result.stderr)}`,
      result.code,
    );
  }
  return parseVersionOutput(result.stdout);
}

/**
 * Heuristic for "the CLI has no session" (UNVERIFIED against a real run, docs/facts.md (unknowns)).
 *
 * The official CLI exits non-zero for every failure, so the exit code alone cannot tell a missing
 * login from a network error. The decision is made on the text the CLI prints (stderr, and stdout
 * in case it reports errors there): any of the phrases below means "not logged in". Network
 * failures, timeouts and anything else are reported as `CliProbeError` with the exit code and the
 * first stderr line, so a wrong guess shows up as a readable error rather than a false
 * "please log in". Update the patterns once the real message is recorded in docs/facts.md.
 */
export const NOT_LOGGED_IN_PATTERNS: readonly RegExp[] = [
  /\bnot\s+(?:logged|signed)\s+in\b/i,
  /\b(?:please|you\s+must|you\s+need\s+to)\s+(?:log|sign)\s*in\b/i,
  /\b(?:log|sign)\s*in\s+(?:first|required|again)\b/i,
  /\bauth\s+login\b/i,
  /\bno\s+(?:active\s+|valid\s+|saved\s+|stored\s+)?(?:session|credentials?)\b/i,
  /\bsession\s+(?:has\s+)?(?:expired|not\s+found|is\s+missing)\b/i,
  /\bunauthori[sz]ed\b/i,
  /\bnot\s+authenticated\b/i,
];

export function looksNotLoggedIn(text: string): boolean {
  return NOT_LOGGED_IN_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Names of the entries printed by `filesystem list / --json`. UNVERIFIED shape: elements may be
 * strings, objects with a string `path` or `name`, or NodeEntity-like objects with
 * `name: {ok, value}`. Elements without a usable name are left out.
 */
export function rootSectionNames(items: readonly unknown[]): string[] {
  const names: string[] = [];
  for (const item of items) {
    if (typeof item === 'string') {
      names.push(item);
      continue;
    }
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.path === 'string') {
      names.push(record.path);
    } else if (typeof record.name === 'string') {
      names.push(record.name);
    } else if (typeof record.name === 'object' && record.name !== null) {
      const name = record.name as Record<string, unknown>;
      if (name.ok === true && typeof name.value === 'string') names.push(name.value);
    }
  }
  return names;
}

export interface LoginProbe {
  loggedIn: true;
  /** Root sections as printed by the CLI (for example `/my-files`). */
  rootSections: string[];
}

/**
 * Read-only login probe: `proton-drive filesystem list / --json`.
 * - exit 0 with a JSON array: logged in, returns the root sections;
 * - output matching `NOT_LOGGED_IN_PATTERNS` (any exit code): `NotLoggedInError`;
 * - anything else: `CliProbeError`.
 */
export async function probeLogin(
  binary: string,
  run: RunProtonCli = runProtonCli,
): Promise<LoginProbe> {
  const result = await runProbe(run, binary, ['filesystem', 'list', '/']);
  if (result.code === 0) {
    try {
      return {
        loggedIn: true,
        rootSections: rootSectionNames(parseStreamedJsonArray(result.stdout)),
      };
    } catch (error) {
      if (!(error instanceof StreamedJsonParseError)) throw error;
      if (looksNotLoggedIn(`${result.stderr}\n${result.stdout}`)) throw new NotLoggedInError();
      throw new CliProbeError(
        `"proton-drive filesystem list /" exited 0 but did not print a JSON array (${error.message})`,
        result.code,
      );
    }
  }
  if (looksNotLoggedIn(`${result.stderr}\n${result.stdout}`)) throw new NotLoggedInError();
  throw new CliProbeError(
    `"proton-drive filesystem list /" failed with exit code ${String(result.code)}` +
      `${result.signal ? ` (signal ${result.signal})` : ''}${summariseStderr(result.stderr)}`,
    result.code,
  );
}
