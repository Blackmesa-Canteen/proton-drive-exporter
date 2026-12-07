import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import type { Phase2Report } from '../docsExport/run.js';
import type { ChecksumResult } from '../preflight/checksums.js';
import type { VersionInfo } from '../preflight/probes.js';
import { isDocsSkippedItem } from '../protonCli/manifest.js';
import type { DocsQueue, QueuedDocument } from '../takeout/docsQueue.js';
import type { SectionManifests } from '../takeout/manifests.js';
import type { TakeoutResult } from '../takeout/run.js';
import { writeJsonAtomic } from '../util/fs.js';

export const EXPORTER_MANIFEST_FILE = 'exporter-manifest.json';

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
  cli: {
    path: string;
    checksumVerified: boolean;
    pinnedVersion: string | null;
    pinnedTarget: string | null;
    cliVersion: string | null;
    sdkVersion: string | null;
    /** `version --json` output as printed (shape not verified yet). */
    versionOutput: unknown;
  };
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
  };
  phase2: {
    /**
     * `pending`: queued, phase 2 not run yet (also after `--skip-docs` or a declined prompt);
     * `completed`: every document exported or skipped for a reason; `completed-with-errors`:
     * some failed; `aborted`: stopped early (see `report.aborted`).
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
  'completed',
  'completed-with-errors',
  'aborted',
] as const;
export type Phase2Status = (typeof PHASE2_STATUSES)[number];

export interface ExporterManifestInput {
  toolVersion: string;
  createdAt: Date;
  cliPath: string;
  checksum: ChecksumResult | null;
  version: VersionInfo | null;
  takeout: TakeoutResult;
  sectionManifests: SectionManifests;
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

/** Pure: builds `exporter-manifest.json` (PLAN.md 3.3) from the phase 1 results. */
export function buildExporterManifest(input: ExporterManifestInput): ExporterManifest {
  const { runManifest, exitCode } = input.takeout;
  const sections = summariseSections(input.sectionManifests);
  const totals = { items: 0, docsAndSheets: 0, otherSkipped: 0, errors: 0 };
  for (const summary of sections) {
    totals.items += summary.items;
    totals.docsAndSheets += summary.docsAndSheets;
    totals.otherSkipped += summary.otherSkipped;
    totals.errors += summary.errors;
  }
  const missing = [...input.sectionManifests.missing];
  const queue = input.docsQueue.queue;
  const clean = exitCode === 0 && totals.errors === 0 && missing.length === 0;
  return {
    exporterManifestVersion: 1,
    tool: { name: 'proton-drive-exporter', version: input.toolVersion },
    createdAt: input.createdAt.toISOString(),
    cli: {
      path: input.cliPath,
      checksumVerified: input.checksum?.verified ?? false,
      pinnedVersion: input.checksum?.version ?? null,
      pinnedTarget: input.checksum?.target ?? null,
      cliVersion: input.version?.cliVersion ?? null,
      sdkVersion: input.version?.sdkVersion ?? null,
      versionOutput: input.version?.raw ?? null,
    },
    phase1: {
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
    },
    phase2: {
      status: 'pending',
      queued: queue.length,
      docs: queue.filter((doc) => doc.kind === 'doc').length,
      sheets: queue.filter((doc) => doc.kind === 'sheet').length,
      unknownKind: queue.filter((doc) => doc.kind === 'unknown').length,
      invalidUids: input.docsQueue.invalid.length,
      queue: [...queue],
      report: null,
    },
  };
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
  override readonly name = 'ExporterManifestReadError';
}

/** Reads and validates `<outDir>/exporter-manifest.json` for `--only-docs`. */
export async function readExporterManifest(outDir: string): Promise<ExporterManifest> {
  const file = path.join(outDir, EXPORTER_MANIFEST_FILE);
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'error';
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
