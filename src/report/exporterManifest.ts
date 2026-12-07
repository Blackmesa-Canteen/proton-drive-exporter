import path from 'node:path';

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
    status: 'not-implemented';
    queued: number;
    docs: number;
    sheets: number;
    unknownKind: number;
    /** Docs/Sheets skipped items whose uid could not be split (cannot be opened in the editor). */
    invalidUids: number;
    queue: QueuedDocument[];
  };
}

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
      status: 'not-implemented',
      queued: queue.length,
      docs: queue.filter((doc) => doc.kind === 'doc').length,
      sheets: queue.filter((doc) => doc.kind === 'sheet').length,
      unknownKind: queue.filter((doc) => doc.kind === 'unknown').length,
      invalidUids: input.docsQueue.invalid.length,
      queue: [...queue],
    },
  };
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
