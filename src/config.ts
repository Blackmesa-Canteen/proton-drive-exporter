import path from 'node:path';

import { z } from 'zod';

import { splitNodeUid } from './protonCli/manifest.js';
import { joinRemotePath, splitRemotePath } from './protonCli/paths.js';

/** Sections the user can include. The first four map to `takeout run --include`. */
export const SECTIONS = [
  'my-files',
  'devices',
  'photos',
  'revisions',
  'shared-with-me',
  'trash',
] as const;
export type Section = (typeof SECTIONS)[number];

/** Default sections (docs/history/PLAN.md 3.1): revisions, shared-with-me and trash are opt-in. */
export const DEFAULT_SECTIONS: readonly Section[] = ['my-files', 'devices', 'photos'];

/**
 * Drive sections a `--path` may point into: the ones `filesystem download` supports (official CLI
 * 0.9.0, commandFileSystemDownload.ts `SUPPORTED_REMOTE_PATH_TYPES`).
 */
export const SCOPE_SECTIONS = ['my-files', 'devices', 'shared-with-me'] as const;
export type ScopeSection = (typeof SCOPE_SECTIONS)[number];

/** Formats offered by the Docs editor's Download menu (PDF opens a print modal: excluded). */
export const DOCS_FORMATS = ['docx', 'odt', 'html', 'txt', 'md'] as const;
export type DocsFormat = (typeof DOCS_FORMATS)[number];
export const DEFAULT_DOCS_FORMATS: readonly DocsFormat[] = ['docx'];

/** Formats offered by the Sheets editor's Download menu. */
export const SHEETS_FORMATS = ['xlsx', 'csv', 'tsv'] as const;
export type SheetsFormat = (typeof SHEETS_FORMATS)[number];
export const DEFAULT_SHEETS_FORMATS: readonly SheetsFormat[] = ['xlsx'];

export const BROWSER_CHANNELS = ['chromium', 'chrome', 'msedge'] as const;
export type BrowserChannel = (typeof BROWSER_CHANNELS)[number];

/** Lowest allowed pause between documents, in seconds. A guardrail against `--pace 0`. */
export const PACE_FLOOR_SECONDS = 1;
export const DEFAULT_PACE: Pace = { minSeconds: 2, maxSeconds: 5 };

export const DEFAULT_OUT_DIR = 'proton-drive-export';

/** `--phase1-retries`: re-runs of a failed `takeout run` / scoped `filesystem download`. */
export const DEFAULT_PHASE1_RETRIES = 3;
export const MAX_PHASE1_RETRIES = 10;

/**
 * `--editor-timeout` (editor ready) and `--download-timeout` (download event) in seconds. The
 * floor keeps a typo from failing every document; the ceiling is one hour per step.
 */
export const DEFAULT_EDITOR_TIMEOUT_SECONDS = 120;
export const DEFAULT_DOWNLOAD_TIMEOUT_SECONDS = 120;
export const TIMEOUT_FLOOR_SECONDS = 30;
export const TIMEOUT_MAX_SECONDS = 3600;

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

export const PaceSchema = z
  .object({
    minSeconds: z.number().finite().min(PACE_FLOOR_SECONDS),
    maxSeconds: z.number().finite().min(PACE_FLOOR_SECONDS),
  })
  .refine((pace) => pace.maxSeconds >= pace.minSeconds, {
    message: 'pace maximum must be greater than or equal to the minimum',
  });
export type Pace = z.infer<typeof PaceSchema>;

export const ExportConfigSchema = z.strictObject({
  outDir: z.string().min(1),
  include: z.array(z.enum(SECTIONS)).min(1),
  /** True when `--include` was given (a `--path` run warns that it ignores it, except trash). */
  includeExplicit: z.boolean(),
  docsFormats: z.array(z.enum(DOCS_FORMATS)).min(1),
  sheetsFormats: z.array(z.enum(SHEETS_FORMATS)).min(1),
  pace: PaceSchema,
  headless: z.boolean(),
  browserChannel: z.enum(BROWSER_CHANNELS),
  logoutAfter: z.boolean(),
  ephemeralProfile: z.boolean(),
  dryRun: z.boolean(),
  /**
   * `--path`: limit the run to these Drive folders (or files), normalised by `parseScopePath`,
   * duplicates and paths inside another given path removed. Empty: the whole account (takeout).
   */
  paths: z.array(z.string().min(2)),
  /** Dry run only: folder depth still listed below a section root (root = 0). */
  maxDepth: z.number().int().nonnegative().optional(),
  /**
   * Check an existing export on disk: SHA-1 of phase 1 files against the digest declared to
   * Proton, SHA-256 of Docs/Sheets exports against their sidecars, presence of the rest.
   */
  verify: z.boolean(),
  /** Run the same check at the end of an export run (no prompt). */
  verifyAfter: z.boolean(),
  /**
   * With `--verify` / `--verify-after`: first fetch the declared digests of takeout files that
   * have none (`filesystem info` per file, read-only, 200 ms apart) and cache them.
   */
  fetchDigests: z.boolean(),
  /** Phase 2 only: export at most this many queued documents. */
  limit: z.number().int().positive().optional(),
  /** Phase 2 only: export only the queued documents with these UIDs. */
  uids: z.array(z.string().min(1)),
  /** Skip phase 1; read the phase 2 queue from an existing exporter-manifest.json. */
  onlyDocs: z.boolean(),
  /** Phase 1 only; do not open a browser. */
  skipDocs: z.boolean(),
  nonInteractive: z.boolean(),
  cliPath: z.string().min(1).optional(),
  allowUnverifiedCli: z.boolean(),
  screenshots: z.boolean(),
  verbose: z.boolean(),
  /** Phase 1: re-runs of a failed `takeout run` or scoped `filesystem download` (0: none). */
  phase1Retries: z.number().int().min(0).max(MAX_PHASE1_RETRIES),
  /** Phase 2: seconds until the editor must be ready (`readyTimeoutMs`). */
  editorTimeoutSeconds: z.number().int().min(TIMEOUT_FLOOR_SECONDS).max(TIMEOUT_MAX_SECONDS),
  /** Phase 2: seconds until the download must start after the format click. */
  downloadTimeoutSeconds: z.number().int().min(TIMEOUT_FLOOR_SECONDS).max(TIMEOUT_MAX_SECONDS),
});
export type ExportConfig = z.infer<typeof ExportConfigSchema>;

const PACE_PATTERN = /^\s*(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)\s*$/;

/** Parses `--pace <min>-<max>` (seconds, decimals allowed). Enforces the 1 s floor. */
export function parsePace(value: string): Pace {
  const match = PACE_PATTERN.exec(value);
  if (!match) {
    throw new ConfigError(`invalid pace "${value}": expected <min>-<max> in seconds, e.g. 2-5`);
  }
  const minSeconds = Number(match[1]);
  const maxSeconds = Number(match[2]);
  if (minSeconds < PACE_FLOOR_SECONDS) {
    throw new ConfigError(
      `invalid pace "${value}": the minimum pause is ${PACE_FLOOR_SECONDS} s between documents`,
    );
  }
  if (maxSeconds < minSeconds) {
    throw new ConfigError(`invalid pace "${value}": max must be greater than or equal to min`);
  }
  return { minSeconds, maxSeconds };
}

function splitList(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
}

function parseChoiceList<T extends string>(
  value: string,
  allowed: readonly T[],
  label: string,
): T[] {
  const items = splitList(value);
  if (items.length === 0) {
    throw new ConfigError(`${label}: at least one format is required`);
  }
  const result: T[] = [];
  for (const item of items) {
    if (item === 'pdf') {
      throw new ConfigError(`${label}: pdf is not supported (the editor opens a print dialog)`);
    }
    if (!(allowed as readonly string[]).includes(item)) {
      throw new ConfigError(`${label}: unknown format "${item}" (allowed: ${allowed.join(', ')})`);
    }
    if (!result.includes(item as T)) result.push(item as T);
  }
  return result;
}

export function parseDocsFormats(value: string): DocsFormat[] {
  return parseChoiceList(value, DOCS_FORMATS, '--docs-formats');
}

export function parseSheetsFormats(value: string): SheetsFormat[] {
  return parseChoiceList(value, SHEETS_FORMATS, '--sheets-formats');
}

/** Parses one `--include` value (a section name, or a comma-separated list of them). */
export function parseSections(value: string): Section[] {
  const items = splitList(value);
  if (items.length === 0) throw new ConfigError('--include: section name is required');
  for (const item of items) {
    if (!(SECTIONS as readonly string[]).includes(item)) {
      throw new ConfigError(
        `--include: unknown section "${item}" (allowed: ${SECTIONS.join(', ')})`,
      );
    }
  }
  return items as Section[];
}

/** Parses a non-negative whole number for `--max-depth`. */
export function parseMaxDepth(value: string): number {
  if (!/^\s*\d+\s*$/.test(value)) {
    throw new ConfigError(`invalid --max-depth "${value}": expected a whole number, 0 or more`);
  }
  return Number(value);
}

/** Parses a positive whole number for `--limit`. */
export function parseLimit(value: string): number {
  if (!/^\s*\d+\s*$/.test(value) || Number(value) < 1) {
    throw new ConfigError(`invalid --limit "${value}": expected a whole number, 1 or more`);
  }
  return Number(value);
}

/** Parses `--phase1-retries <n>`: a whole number from 0 to `MAX_PHASE1_RETRIES`. */
export function parsePhase1Retries(value: string): number {
  if (!/^\s*\d+\s*$/.test(value) || Number(value) > MAX_PHASE1_RETRIES) {
    throw new ConfigError(
      `invalid --phase1-retries "${value}": expected a whole number from 0 to ${MAX_PHASE1_RETRIES}`,
    );
  }
  return Number(value);
}

/** Parser for a timeout flag in whole seconds, from `TIMEOUT_FLOOR_SECONDS` to the maximum. */
export function timeoutSecondsParser(flag: string): (value: string) => number {
  return (value) => {
    const seconds = Number(value);
    if (
      !/^\s*\d+\s*$/.test(value) ||
      seconds < TIMEOUT_FLOOR_SECONDS ||
      seconds > TIMEOUT_MAX_SECONDS
    ) {
      throw new ConfigError(
        `invalid ${flag} "${value}": expected whole seconds from ${TIMEOUT_FLOOR_SECONDS} to ` +
          `${TIMEOUT_MAX_SECONDS}`,
      );
    }
    return seconds;
  };
}

export const parseEditorTimeout = timeoutSecondsParser('--editor-timeout');
export const parseDownloadTimeout = timeoutSecondsParser('--download-timeout');

/** Validates one `--uid` value (`<volumeId>~<linkId>`, as in exporter-manifest.json). */
export function parseUid(value: string): string {
  const uid = value.trim();
  try {
    splitNodeUid(uid);
  } catch {
    throw new ConfigError('invalid --uid: expected "<volumeId>~<linkId>" as in the manifests');
  }
  return uid;
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * Validates and normalises one `--path` value: an absolute POSIX Drive path below `/my-files`,
 * `/devices` or `/shared-with-me` (at least one segment below the section), without `.` or `..`
 * segments or control characters. `\/` inside a name stays escaped; repeated and trailing slashes
 * are removed. Returns the normalised path.
 */
export function parseScopePath(value: string): string {
  const fail = (why: string) => new ConfigError(`invalid --path "${value}": ${why}`);
  if (CONTROL_CHARS.test(value)) {
    throw new ConfigError('invalid --path: it contains a control character');
  }
  if (!value.startsWith('/')) {
    throw fail('expected an absolute Drive path such as /my-files/<folder>');
  }
  const segments = splitRemotePath(value);
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw fail('"." and ".." are not allowed');
  }
  const section = segments[0];
  if (section === undefined || !(SCOPE_SECTIONS as readonly string[]).includes(section)) {
    throw fail(
      'it must start with /my-files/, /devices/ or /shared-with-me/ (the official CLI downloads ' +
        'only from these)',
    );
  }
  if (segments.length < 2) {
    throw fail(
      `it names the whole /${section} section; use --include ${section} for that, or name a ` +
        'folder inside it',
    );
  }
  const normalised = joinRemotePath(segments);
  if (normalised === null) {
    throw fail('a name ends with a backslash, which the official CLI cannot parse');
  }
  return normalised;
}

/**
 * Removes duplicates and paths inside another given path (the outer one already covers them),
 * keeping the order of first appearance. Compares segments as written (a UID segment and the
 * name of the same folder are not recognised as equal). Pure.
 */
export function dedupeScopePaths(paths: readonly string[]): string[] {
  const split = paths.map((p) => splitRemotePath(p));
  const inside = (inner: readonly string[], outer: readonly string[]) =>
    outer.length < inner.length && outer.every((segment, i) => inner[i] === segment);
  const result: string[] = [];
  paths.forEach((p, i) => {
    const segments = split[i] ?? [];
    if (result.includes(p)) return;
    if (split.some((other) => inside(segments, other))) return;
    result.push(p);
  });
  return result;
}

/**
 * `--include` sections a `--path` run ignores: every explicitly given section except `trash`
 * (the trash inventory still runs). Empty without `--path` or without `--include`. Pure.
 */
export function ignoredIncludes(
  config: Pick<ExportConfig, 'paths' | 'include' | 'includeExplicit'>,
): Section[] {
  if (config.paths.length === 0 || !config.includeExplicit) return [];
  return config.include.filter((section) => section !== 'trash');
}

/** Options as produced by commander (see src/program.ts). Unset flags are undefined. */
export interface RawCliOptions {
  out?: string;
  include?: Section[];
  docsFormats?: DocsFormat[];
  sheetsFormats?: SheetsFormat[];
  pace?: Pace;
  headless?: boolean;
  browserChannel?: BrowserChannel;
  logoutAfter?: boolean;
  ephemeralProfile?: boolean;
  dryRun?: boolean;
  path?: string[];
  maxDepth?: number;
  verify?: boolean;
  verifyAfter?: boolean;
  fetchDigests?: boolean;
  limit?: number;
  uid?: string[];
  onlyDocs?: boolean;
  skipDocs?: boolean;
  nonInteractive?: boolean;
  cliPath?: string;
  allowUnverifiedCli?: boolean;
  screenshots?: boolean;
  verbose?: boolean;
  phase1Retries?: number;
  editorTimeout?: number;
  downloadTimeout?: number;
}

function dedupe<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}

/** Applies defaults, resolves paths against `cwd` and validates the result with zod. */
export function resolveConfig(raw: RawCliOptions, cwd: string = process.cwd()): ExportConfig {
  const include = raw.include && raw.include.length > 0 ? raw.include : DEFAULT_SECTIONS;
  const candidate = {
    outDir: path.resolve(cwd, raw.out ?? DEFAULT_OUT_DIR),
    include: dedupe(include),
    includeExplicit: raw.include !== undefined && raw.include.length > 0,
    docsFormats: dedupe(raw.docsFormats ?? DEFAULT_DOCS_FORMATS),
    sheetsFormats: dedupe(raw.sheetsFormats ?? DEFAULT_SHEETS_FORMATS),
    pace: raw.pace ?? DEFAULT_PACE,
    headless: raw.headless ?? false,
    browserChannel: raw.browserChannel ?? 'chromium',
    logoutAfter: raw.logoutAfter ?? false,
    ephemeralProfile: raw.ephemeralProfile ?? false,
    dryRun: raw.dryRun ?? false,
    paths: dedupeScopePaths((raw.path ?? []).map((p) => parseScopePath(p))),
    ...(raw.maxDepth !== undefined ? { maxDepth: raw.maxDepth } : {}),
    verify: raw.verify ?? false,
    verifyAfter: raw.verifyAfter ?? false,
    fetchDigests: raw.fetchDigests ?? false,
    ...(raw.limit !== undefined ? { limit: raw.limit } : {}),
    uids: dedupe(raw.uid ?? []),
    onlyDocs: raw.onlyDocs ?? false,
    skipDocs: raw.skipDocs ?? false,
    nonInteractive: raw.nonInteractive ?? false,
    ...(raw.cliPath !== undefined ? { cliPath: path.resolve(cwd, raw.cliPath) } : {}),
    allowUnverifiedCli: raw.allowUnverifiedCli ?? false,
    screenshots: raw.screenshots ?? true,
    verbose: raw.verbose ?? false,
    phase1Retries: raw.phase1Retries ?? DEFAULT_PHASE1_RETRIES,
    editorTimeoutSeconds: raw.editorTimeout ?? DEFAULT_EDITOR_TIMEOUT_SECONDS,
    downloadTimeoutSeconds: raw.downloadTimeout ?? DEFAULT_DOWNLOAD_TIMEOUT_SECONDS,
  };
  if (candidate.onlyDocs && candidate.skipDocs) {
    throw new ConfigError('--only-docs and --skip-docs cannot be combined');
  }
  if (candidate.onlyDocs && candidate.dryRun) {
    throw new ConfigError(
      '--only-docs and --dry-run cannot be combined (the dry run never opens a browser)',
    );
  }
  if (candidate.maxDepth !== undefined && !candidate.dryRun) {
    throw new ConfigError('--max-depth only applies to --dry-run');
  }
  const phase2Filter = candidate.limit !== undefined || candidate.uids.length > 0;
  if (phase2Filter && (candidate.dryRun || candidate.skipDocs)) {
    throw new ConfigError(
      '--limit and --uid select Docs/Sheets for phase 2; they cannot be combined with ' +
        '--dry-run or --skip-docs',
    );
  }
  if (candidate.fetchDigests && !candidate.verify && !candidate.verifyAfter) {
    throw new ConfigError('--fetch-digests only applies to --verify or --verify-after');
  }
  if (candidate.verifyAfter && (candidate.verify || candidate.dryRun)) {
    throw new ConfigError(
      '--verify-after verifies at the end of an export run; it cannot be combined with ' +
        (candidate.verify ? '--verify (which verifies without exporting)' : '--dry-run'),
    );
  }
  if (candidate.verify) {
    const others = [
      ['--dry-run', candidate.dryRun],
      ['--only-docs', candidate.onlyDocs],
      ['--skip-docs', candidate.skipDocs],
      ['--logout-after', candidate.logoutAfter],
      ['--limit/--uid', phase2Filter],
    ] as const;
    const clash = others.filter(([, set]) => set).map(([flag]) => flag);
    if (clash.length > 0) {
      throw new ConfigError(
        `--verify only checks files on disk; it cannot be combined with ${clash.join(', ')}`,
      );
    }
  }
  const parsed = ExportConfigSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new ConfigError(`invalid configuration: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}
