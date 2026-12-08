import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import type { Phase2Report } from '../docsExport/run.js';
import type { ChecksumResult } from '../preflight/checksums.js';
import type { VersionInfo } from '../preflight/probes.js';
import { isDocsSkippedItem } from '../protonCli/manifest.js';
import type { DocsQueue, QueuedDocument } from '../takeout/docsQueue.js';
import type { SectionManifests } from '../takeout/manifests.js';
import type { Phase1Attempt } from '../takeout/retry.js';
import type { TakeoutResult } from '../takeout/run.js';
import type { SharedSummary } from '../takeout/sharedWithMe.js';
import type { SizeCheckCounts } from '../takeout/sizeCheck.js';
import type { TrashSummary } from '../takeout/trash.js';
import { writeJsonAtomic, writeJsonAtomicSync } from '../util/fs.js';

export const EXPORTER_MANIFEST_FILE = 'exporter-manifest.json';
export const DRY_RUN_FILE = 'dry-run.json';

export interface Phase1SectionSummary {
  section: string;
  manifest: string;
  items: number;
  skippedItems: number;
  /** Skipped because they are Docs/Sheets: these are the phase 2 queue. */
  docsAndSheets: number;
  /** Skipped for any other reason (see the section manifest). */
  otherSkipped: number;
  errors: number;
}

export interface ExporterManifest {
  exporterManifestVersion: 1;
  tool: { name: 'proton-drive-exporter'; version: string };
  createdAt: string;
  /**
   * `--path`: the Drive folders this run was limited to (phase 1 then ran `filesystem download`
   * per path instead of `takeout run`). Absent for a whole-account run. Optional, so the manifest
   * version stays 1.
   */
  scope?: string[];
  /** Null when no CLI was run (`--only-docs` from dry-run.json). */
  cli: {
    path: string;
    checksumVerified: boolean;
    pinnedVersion: string | null;
    pinnedTarget: string | null;
    cliVersion: string | null;
    sdkVersion: string | null;
    /** `version --json` output as printed (shape not verified yet). */
    versionOutput: unknown;
  } | null;
  /**
   * Null when phase 1 was not run (only opt-in sections selected, or a queue from dry-run.json).
   * A scoped run (`scope` set) fills it from its own downloads: `takeoutExitCode` is then null and
   * `included` holds the sections of the scope.
   */
  phase1: {
    status: 'completed' | 'completed-with-errors';
    takeoutExitCode: number | null;
    startedAt: string;
    finishedAt: string;
    cliVersion: string;
    sdkVersion: string | null;
    included: string[];
    sections: Phase1SectionSummary[];
    missingSectionManifests: string[];
    totals: { items: number; docsAndSheets: number; otherSkipped: number; errors: number };
    /**
     * Every run of `takeout run` or of a scoped `filesystem download` (more than one per command
     * when `--phase1-retries` re-ran it). Optional, so the manifest version stays 1.
     */
    attempts?: Phase1Attempt[];
    /**
     * `--path` runs: the size check right after the download (one `stat` per file against the
     * size declared to Proton). Problems are errors in the section manifests. Optional.
     */
    sizeCheck?: SizeCheckCounts;
  } | null;
  /** `--include shared-with-me`; null when not selected. */
  sharedWithMe: SharedSummary | null;
  /** `--include trash` (inventory only); null when not selected. */
  trash: TrashSummary | null;
  phase2: {
    /**
     * `pending`: queued, phase 2 not run yet (also after `--skip-docs` or a declined prompt);
     * `completed`: every document exported or skipped for a reason; `completed-with-errors`:
     * some failed; `aborted`: stopped early (see `report.aborted`, also Ctrl-C); `in-progress`:
     * phase 2 is running, `report` holds the documents finished so far (rewritten after each
     * document). A run that ended without a final write (killed) leaves `in-progress`.
     */
    status: Phase2Status;
    queued: number;
    docs: number;
    sheets: number;
    unknownKind: number;
    /** Docs/Sheets skipped items whose uid could not be split (cannot be opened in the editor). */
    invalidUids: number;
    queue: QueuedDocument[];
    /** Result of the last phase 2 run; null until phase 2 has run. */
    report: Phase2Report | null;
  };
}

export const PHASE2_STATUSES = [
  'pending',
  'in-progress',
  'completed',
  'completed-with-errors',
  'aborted',
] as const;
export type Phase2Status = (typeof PHASE2_STATUSES)[number];

export interface ExporterManifestInput {
  toolVersion: string;
  createdAt: Date;
  /** Null when no CLI was involved. */
  cliPath: string | null;
  checksum: ChecksumResult | null;
  version: VersionInfo | null;
  /** Phase 1 results; null when takeout did not run. */
  takeout: TakeoutResult | null;
  sectionManifests: SectionManifests | null;
  docsQueue: DocsQueue;
}

export function summariseSections(sectionManifests: SectionManifests): Phase1SectionSummary[] {
  return sectionManifests.sections.map(({ section, manifestPath, manifest }) => {
    const docsAndSheets = manifest.skippedItems.filter(isDocsSkippedItem).length;
    return {
      section,
      manifest: manifestPath,
      items: manifest.items.length,
      skippedItems: manifest.skippedItems.length,
      docsAndSheets,
      otherSkipped: manifest.skippedItems.length - docsAndSheets,
      errors: manifest.errors.length,
    };
  });
}

function phase1Of(
  takeout: TakeoutResult,
  sectionManifests: SectionManifests,
): NonNullable<ExporterManifest['phase1']> {
  const { runManifest, exitCode } = takeout;
  const sections = summariseSections(sectionManifests);
  const totals = { items: 0, docsAndSheets: 0, otherSkipped: 0, errors: 0 };
  for (const summary of sections) {
    totals.items += summary.items;
    totals.docsAndSheets += summary.docsAndSheets;
    totals.otherSkipped += summary.otherSkipped;
    totals.errors += summary.errors;
  }
  const missing = [...sectionManifests.missing];
  const clean = exitCode === 0 && totals.errors === 0 && missing.length === 0;
  return {
    status: clean ? 'completed' : 'completed-with-errors',
    takeoutExitCode: exitCode,
    startedAt: runManifest.startedAt,
    finishedAt: runManifest.finishedAt,
    cliVersion: runManifest.cliVersion,
    sdkVersion: runManifest.sdkVersion ?? null,
    included: [...runManifest.included],
    sections,
    missingSectionManifests: missing,
    totals,
  };
}

/** Queue counts for `phase2`. Pure. */
export function queueStats(queue: readonly QueuedDocument[]) {
  return {
    queued: queue.length,
    docs: queue.filter((doc) => doc.kind === 'doc').length,
    sheets: queue.filter((doc) => doc.kind === 'sheet').length,
    unknownKind: queue.filter((doc) => doc.kind === 'unknown').length,
  };
}

/** Pure: builds `exporter-manifest.json` (docs/history/PLAN.md 3.3) from the phase 1 results. */
export function buildExporterManifest(input: ExporterManifestInput): ExporterManifest {
  const queue = input.docsQueue.queue;
  return {
    exporterManifestVersion: 1,
    tool: { name: 'proton-drive-exporter', version: input.toolVersion },
    createdAt: input.createdAt.toISOString(),
    cli:
      input.cliPath === null
        ? null
        : {
            path: input.cliPath,
            checksumVerified: input.checksum?.verified ?? false,
            pinnedVersion: input.checksum?.version ?? null,
            pinnedTarget: input.checksum?.target ?? null,
            cliVersion: input.version?.cliVersion ?? null,
            sdkVersion: input.version?.sdkVersion ?? null,
            versionOutput: input.version?.raw ?? null,
          },
    phase1:
      input.takeout === null || input.sectionManifests === null
        ? null
        : phase1Of(input.takeout, input.sectionManifests),
    sharedWithMe: null,
    trash: null,
    phase2: {
      status: 'pending',
      ...queueStats(queue),
      invalidUids: input.docsQueue.invalid.length,
      queue: [...queue],
      report: null,
    },
  };
}

export interface ScopedPhase1Input {
  scope: readonly string[];
  startedAt: Date;
  finishedAt: Date;
  version: VersionInfo | null;
  complete: boolean;
  sections: readonly { section: string; items: number; docsAndSheets: number; errors: number }[];
  sizeCheck?: SizeCheckCounts;
}

/** Copy of `manifest` with `scope` and the phase 1 result of a scoped run (`--path`). Pure. */
export function withScopedPhase1(
  manifest: Readonly<ExporterManifest>,
  input: Readonly<ScopedPhase1Input>,
): ExporterManifest {
  const sections: Phase1SectionSummary[] = input.sections.map((s) => ({
    section: s.section,
    manifest: `${s.section}/manifest.json`,
    items: s.items,
    skippedItems: s.docsAndSheets,
    docsAndSheets: s.docsAndSheets,
    otherSkipped: 0,
    errors: s.errors,
  }));
  const totals = { items: 0, docsAndSheets: 0, otherSkipped: 0, errors: 0 };
  for (const s of sections) {
    totals.items += s.items;
    totals.docsAndSheets += s.docsAndSheets;
    totals.errors += s.errors;
  }
  return {
    exporterManifestVersion: manifest.exporterManifestVersion,
    tool: manifest.tool,
    createdAt: manifest.createdAt,
    scope: [...input.scope],
    cli: manifest.cli,
    phase1: {
      status: input.complete && totals.errors === 0 ? 'completed' : 'completed-with-errors',
      takeoutExitCode: null,
      startedAt: input.startedAt.toISOString(),
      finishedAt: input.finishedAt.toISOString(),
      cliVersion: input.version?.cliVersion ?? 'unknown',
      sdkVersion: input.version?.sdkVersion ?? null,
      included: sections.map((s) => s.section),
      sections,
      missingSectionManifests: [],
      totals,
      ...(input.sizeCheck !== undefined ? { sizeCheck: { ...input.sizeCheck } } : {}),
    },
    sharedWithMe: manifest.sharedWithMe,
    trash: manifest.trash,
    phase2: manifest.phase2,
  };
}

/** Copy of `manifest` with the phase 1 command runs recorded (no-op without phase 1). Pure. */
export function withPhase1Attempts(
  manifest: Readonly<ExporterManifest>,
  attempts: readonly Phase1Attempt[],
): ExporterManifest {
  if (manifest.phase1 === null || attempts.length === 0) return { ...manifest };
  return { ...manifest, phase1: { ...manifest.phase1, attempts: [...attempts] } };
}

/** Copy of `manifest` with `extra` appended to the phase 2 queue (uids already queued are skipped). */
export function withMoreQueued(
  manifest: Readonly<ExporterManifest>,
  extra: readonly QueuedDocument[],
): ExporterManifest {
  const seen = new Set(manifest.phase2.queue.map((doc) => doc.uid));
  const queue = [...manifest.phase2.queue];
  for (const doc of extra) {
    if (seen.has(doc.uid)) continue;
    seen.add(doc.uid);
    queue.push(doc);
  }
  return { ...manifest, phase2: { ...manifest.phase2, ...queueStats(queue), queue } };
}

/** Status of a finished phase 2 run. Pure. */
export function phase2StatusOf(report: Readonly<Phase2Report>): Phase2Status {
  if (report.aborted !== null) return 'aborted';
  return report.failed.length > 0 ? 'completed-with-errors' : 'completed';
}

/** Copy of `manifest` with the phase 2 status and report filled in. Pure. */
export function withPhase2(
  manifest: Readonly<ExporterManifest>,
  status: Phase2Status,
  report: Phase2Report | null,
): ExporterManifest {
  return { ...manifest, phase2: { ...manifest.phase2, status, report } };
}

export const QueuedDocumentSchema = z.object({
  uid: z.string().min(1),
  volumeId: z.string().min(1),
  linkId: z.string().min(1),
  sectionPath: z.string().min(1),
  relativePath: z.string().min(1),
  originalName: z.string(),
  kind: z.enum(['doc', 'sheet', 'unknown']),
  modifiedAt: z.string().optional(),
});

/**
 * What `--only-docs` needs from an existing exporter-manifest.json: the version and the queue.
 * Everything else is kept as written (also manifests written by M1, status `not-implemented`).
 */
export const StoredExporterManifestSchema = z.looseObject({
  exporterManifestVersion: z.literal(1),
  phase2: z.looseObject({ queue: z.array(QueuedDocumentSchema) }),
});

export class ExporterManifestReadError extends Error {
  override readonly name: string = 'ExporterManifestReadError';
}

/** No exporter-manifest.json at all (as opposed to an unreadable one). */
export class ExporterManifestMissingError extends ExporterManifestReadError {
  override readonly name = 'ExporterManifestMissingError';
  constructor(code: string) {
    super(
      `--only-docs needs ${EXPORTER_MANIFEST_FILE} or ${DRY_RUN_FILE} from an earlier run in the ` +
        `output folder (${code}). Run phase 1 or a dry run first, or pass the right --out.`,
    );
  }
}

/** Reads and validates `<outDir>/exporter-manifest.json` for `--only-docs`. */
export async function readExporterManifest(outDir: string): Promise<ExporterManifest> {
  const file = path.join(outDir, EXPORTER_MANIFEST_FILE);
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'error';
    if (code === 'ENOENT') throw new ExporterManifestMissingError(code);
    throw new ExporterManifestReadError(
      `--only-docs needs ${EXPORTER_MANIFEST_FILE} from an earlier run in the output folder (${code}). ` +
        'Run phase 1 first (without --only-docs) or pass the right --out.',
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new ExporterManifestReadError(`${EXPORTER_MANIFEST_FILE} is not valid JSON`);
  }
  const parsed = StoredExporterManifestSchema.safeParse(json);
  if (!parsed.success) {
    throw new ExporterManifestReadError(
      `${EXPORTER_MANIFEST_FILE} is not a manifest this version understands: ` +
        z.prettifyError(parsed.error),
    );
  }
  // The queue is validated; the rest is carried over unchanged when the file is rewritten.
  return parsed.data as unknown as ExporterManifest;
}

/** Writes `<outDir>/exporter-manifest.json` atomically and returns its path. */
export async function writeExporterManifest(
  outDir: string,
  manifest: ExporterManifest,
): Promise<string> {
  const file = path.join(outDir, EXPORTER_MANIFEST_FILE);
  await writeJsonAtomic(file, manifest);
  return file;
}

/** `writeExporterManifest` for a SIGINT or exit handler (synchronous, still atomic). */
export function writeExporterManifestSync(outDir: string, manifest: ExporterManifest): string {
  const file = path.join(outDir, EXPORTER_MANIFEST_FILE);
  writeJsonAtomicSync(file, manifest);
  return file;
}

export const StoredDryRunSchema = z.looseObject({
  dryRunVersion: z.literal(1),
  queue: z.array(QueuedDocumentSchema),
});

export interface QueueSource {
  manifest: ExporterManifest;
  /** File the queue was read from, relative to the output folder. */
  source: typeof EXPORTER_MANIFEST_FILE | typeof DRY_RUN_FILE;
}

/**
 * `--only-docs`: the queue from `exporter-manifest.json`, or, when that file does not exist, from
 * the Docs/Sheets list of `dry-run.json` (a manifest without phase 1 is then started).
 */
export async function readQueueSource(
  outDir: string,
  toolVersion: string,
  createdAt: Date,
): Promise<QueueSource> {
  try {
    return { manifest: await readExporterManifest(outDir), source: EXPORTER_MANIFEST_FILE };
  } catch (error) {
    if (!(error instanceof ExporterManifestMissingError)) throw error;
    let raw: string;
    try {
      raw = await readFile(path.join(outDir, DRY_RUN_FILE), 'utf8');
    } catch {
      throw error;
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new ExporterManifestReadError(`${DRY_RUN_FILE} is not valid JSON`);
    }
    const parsed = StoredDryRunSchema.safeParse(json);
    if (!parsed.success) {
      throw new ExporterManifestReadError(
        `${DRY_RUN_FILE} is not a dry run this version understands: ` +
          z.prettifyError(parsed.error),
      );
    }
    const manifest = buildExporterManifest({
      toolVersion,
      createdAt,
      cliPath: null,
      checksum: null,
      version: null,
      takeout: null,
      sectionManifests: null,
      docsQueue: { queue: parsed.data.queue, invalid: [] },
    });
    return { manifest, source: DRY_RUN_FILE };
  }
}
