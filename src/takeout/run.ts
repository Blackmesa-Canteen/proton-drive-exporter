import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import type { Section } from '../config.js';
import type { RunProtonCli } from '../preflight/probes.js';
import { RunManifestSchema, type RunManifest } from '../protonCli/manifest.js';
import {
  StreamedJsonParseError,
  parseStreamedJsonArray,
  runProtonCli,
} from '../protonCli/spawn.js';
import { retryingRun, type RetryingRunOptions } from './retry.js';

/** Sections `takeout run --include` accepts (docs/facts.md). */
export const TAKEOUT_SECTIONS = [
  'my-files',
  'devices',
  'photos',
  'revisions',
] as const satisfies readonly Section[];
export type TakeoutSection = (typeof TAKEOUT_SECTIONS)[number];

export function isTakeoutSection(section: string): section is TakeoutSection {
  return (TAKEOUT_SECTIONS as readonly string[]).includes(section);
}

/** The selected sections that takeout handles, in canonical order. */
export function takeoutSectionsOf(include: readonly Section[]): TakeoutSection[] {
  return TAKEOUT_SECTIONS.filter((section) => include.includes(section));
}

export class TakeoutError extends Error {
  override readonly name = 'TakeoutError';
  readonly code: number | null;

  constructor(message: string, code: number | null = null) {
    super(message);
    this.code = code;
  }
}

/**
 * `takeout run <outDir> --include <s> [--include <s>...]`, one `--include` per section
 * (repeatable flag per the upstream source; docs/facts.md (unknowns) lists this as still to confirm
 * with `takeout run --help`). `--json` is appended by `runProtonCli`.
 */
export function buildTakeoutArgv(outDir: string, sections: readonly string[]): string[] {
  const unique = [...new Set(sections)];
  if (unique.length === 0) throw new TakeoutError('takeout needs at least one section');
  for (const section of unique) {
    if (!isTakeoutSection(section)) {
      throw new TakeoutError(
        `"${section}" is not a takeout section (${TAKEOUT_SECTIONS.join(', ')})`,
      );
    }
  }
  if (!path.isAbsolute(outDir)) throw new TakeoutError('takeout output folder must be absolute');
  return ['takeout', 'run', outDir, ...unique.flatMap((section) => ['--include', section])];
}

function lastValidManifest(candidates: readonly unknown[]): RunManifest | undefined {
  for (const candidate of [...candidates].reverse()) {
    const parsed = RunManifestSchema.safeParse(candidate);
    if (parsed.success) return parsed.data;
  }
  return undefined;
}

/**
 * Parses the run manifest that `takeout run --json` prints on stdout. Upstream prints it with
 * `printObject`, so a single JSON object is expected; a streamed array (last valid element wins)
 * and stray lines before the JSON are tolerated as well. Returns undefined when no valid run
 * manifest is found.
 */
export function parseRunManifestOutput(stdout: string): RunManifest | undefined {
  const text = stdout.trim();
  if (text.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return lastValidManifest(Array.isArray(parsed) ? parsed : [parsed]);
  } catch {
    // Not a single JSON document: try the fallbacks below.
  }
  try {
    const fromArray = lastValidManifest(parseStreamedJsonArray(text));
    if (fromArray) return fromArray;
  } catch (error) {
    if (!(error instanceof StreamedJsonParseError)) throw error;
  }
  // An object preceded by progress lines: try each line that opens an object as the start.
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (!(lines[i] ?? '').trimStart().startsWith('{')) continue;
    try {
      const manifest = lastValidManifest([JSON.parse(lines.slice(i).join('\n'))]);
      if (manifest) return manifest;
    } catch {
      // Keep looking.
    }
  }
  return undefined;
}

/** Reads `<outDir>/manifest.json` if it was written after `notBefore`. */
async function readFreshRunManifest(
  outDir: string,
  notBefore: Date,
): Promise<RunManifest | undefined> {
  const file = path.join(outDir, 'manifest.json');
  try {
    const info = await stat(file);
    if (info.mtimeMs < notBefore.getTime()) return undefined;
    return lastValidManifest([JSON.parse(await readFile(file, 'utf8'))]);
  } catch {
    return undefined;
  }
}

export interface RunTakeoutOptions {
  /** Receives the official CLI's stderr (progress) as it arrives. */
  onProgress?: (chunk: string) => void;
  run?: RunProtonCli;
  signal?: AbortSignal;
  /** Clock, injectable for tests. */
  now?: () => Date;
  /**
   * Re-run `takeout run` after a non-zero exit or a spawn error (`retryingRun`); it resumes by
   * itself. A run that looks not logged in throws `NotLoggedInError` instead.
   */
  retry?: Omit<RetryingRunOptions, 'command' | 'target'>;
}

export interface TakeoutResult {
  runManifest: RunManifest;
  /** Exit code of `takeout run`. Non-zero with a manifest means a partial run. */
  exitCode: number | null;
}

/**
 * Runs phase 1. The run manifest comes from stdout; if stdout has none (for example progress
 * lines got in the way), `<outDir>/manifest.json` is used when it was written during this run.
 * A non-zero exit without any run manifest throws `TakeoutError`.
 */
export async function runTakeout(
  binary: string,
  outDir: string,
  sections: readonly string[],
  options: RunTakeoutOptions = {},
): Promise<TakeoutResult> {
  const argv = buildTakeoutArgv(outDir, sections);
  const baseRun = options.run ?? runProtonCli;
  const run =
    options.retry === undefined
      ? baseRun
      : retryingRun(baseRun, { ...options.retry, command: 'takeout run' });
  const now = options.now ?? (() => new Date());
  // File mtimes have coarse resolution on some file systems: allow two seconds of slack.
  const startedAt = new Date(now().getTime() - 2000);
  const result = await run(binary, argv, {
    ...(options.onProgress !== undefined ? { onStderr: options.onProgress } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  const runManifest =
    parseRunManifestOutput(result.stdout) ?? (await readFreshRunManifest(outDir, startedAt));
  if (runManifest === undefined) {
    throw new TakeoutError(
      result.code === 0
        ? 'takeout finished but no run manifest was found on stdout or in the output folder'
        : `takeout failed with exit code ${String(result.code)}` +
            `${result.signal ? ` (signal ${result.signal})` : ''} and wrote no run manifest`,
      result.code,
    );
  }
  return { runManifest, exitCode: result.code };
}
