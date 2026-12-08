import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import type { Symbols } from '../tui/symbols.js';
import { EXPORTER_MANIFEST_FILE } from './exporterManifest.js';

/**
 * What the start of a run shows about an earlier run in the same output folder (from its
 * `exporter-manifest.json`). Only the fields used here are read, each tolerantly, so a manifest
 * written by an older or newer version still gives a summary.
 */
const CountsSchema = z.looseObject({
  items: z.number(),
  docsAndSheets: z.number(),
  otherSkipped: z.number(),
  errors: z.number(),
});

const ReportSchema = z.looseObject({
  finishedAt: z.string(),
  exported: z.array(z.unknown()),
  skipped: z.array(z.unknown()),
  failed: z.array(z.looseObject({ uid: z.string() })),
  notAttempted: z.number(),
});

export const PreviousRunSchema = z.looseObject({
  exporterManifestVersion: z.literal(1),
  createdAt: z.string(),
  scope: z.array(z.string()).optional(),
  phase1: z
    .looseObject({
      status: z.string(),
      finishedAt: z.string(),
      included: z.array(z.string()),
      totals: CountsSchema,
    })
    .nullable()
    .catch(null),
  sharedWithMe: z.looseObject({ roots: z.number() }).nullable().catch(null),
  trash: z.looseObject({ items: z.number() }).nullable().catch(null),
  phase2: z.looseObject({
    status: z.string(),
    queued: z.number(),
    report: ReportSchema.nullable().catch(null),
  }),
});
export type PreviousRun = z.infer<typeof PreviousRunSchema>;

/**
 * Reads `<outDir>/exporter-manifest.json` for the resume summary: null when there is none,
 * `unreadable` when it exists but is not a manifest this version can summarise.
 */
export async function readPreviousRun(outDir: string): Promise<PreviousRun | null | 'unreadable'> {
  let text: string;
  try {
    text = await readFile(path.join(outDir, EXPORTER_MANIFEST_FILE), 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    return 'unreadable';
  }
  try {
    const parsed = PreviousRunSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : 'unreadable';
  } catch {
    return 'unreadable';
  }
}

/** `2026-12-08T10:01:00.000Z` → `2026-12-08 10:01 UTC`; anything else unchanged. Pure. */
export function formatTimestamp(iso: string): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return iso;
  const text = new Date(time).toISOString();
  return `${text.slice(0, 10)} ${text.slice(11, 16)} UTC`;
}

/**
 * When the previous run last wrote something: the latest of phase 2's end, phase 1's end and the
 * manifest's creation. Pure.
 */
export function previousRunFinishedAt(run: Readonly<PreviousRun>): string {
  const candidates = [run.phase2.report?.finishedAt, run.phase1?.finishedAt, run.createdAt].filter(
    (value): value is string => value !== undefined && !Number.isNaN(Date.parse(value)),
  );
  if (candidates.length === 0) return run.createdAt;
  return candidates.reduce((latest, value) =>
    Date.parse(value) > Date.parse(latest) ? value : latest,
  );
}

/** Docs/Sheets the previous run did not finish: failed (counted once per document) or never tried. */
export function previousRunRemaining(run: Readonly<PreviousRun>): number {
  const report = run.phase2.report;
  if (report === null) return run.phase2.queued;
  return new Set(report.failed.map((entry) => entry.uid)).size + report.notAttempted;
}

const PHASE2_STATUS: Readonly<Record<string, string>> = {
  completed: 'completed',
  'completed-with-errors': 'completed with errors',
  aborted: 'stopped early',
  'in-progress': 'interrupted (the run ended before its final write)',
};

/** The "Previous run" panel shown before a run continues an existing export. Pure. */
export function formatPreviousRun(
  run: Readonly<PreviousRun>,
  symbols: Readonly<Symbols>,
): string[] {
  const lines = [`Finished       ${formatTimestamp(previousRunFinishedAt(run))}`];
  if (run.scope !== undefined && run.scope.length > 0) {
    lines.push(`Scope          ${run.scope.join(', ')}`);
  } else if (run.phase1 !== null) {
    lines.push(`Sections       ${run.phase1.included.join(', ')}`);
  }
  const { phase1 } = run;
  if (phase1 === null) {
    lines.push('Phase 1        not run');
  } else {
    const ok = phase1.status === 'completed';
    const t = phase1.totals;
    lines.push(
      `Phase 1        ${ok ? `${symbols.ok} completed` : `${symbols.fail} completed with errors`}: ` +
        `${t.items} files, ${t.docsAndSheets} Docs/Sheets queued, ${t.otherSkipped} skipped, ` +
        `${t.errors} errors`,
    );
  }
  const extras = [
    ...(run.sharedWithMe !== null ? [`${run.sharedWithMe.roots} items shared with you`] : []),
    ...(run.trash !== null ? [`trash inventory (${run.trash.items} items)`] : []),
  ];
  if (extras.length > 0) lines.push(`Also           ${extras.join(', ')}`);
  const report = run.phase2.report;
  if (report === null) {
    lines.push(
      `Phase 2        ${symbols.pending} not run yet: ${run.phase2.queued} Docs/Sheets queued`,
    );
  } else {
    const status = PHASE2_STATUS[run.phase2.status] ?? run.phase2.status;
    const symbol = run.phase2.status === 'completed' ? symbols.ok : symbols.warn;
    lines.push(
      `Phase 2        ${symbol} ${status}: ${report.exported.length} exported, ` +
        `${report.skipped.length} skipped, ${report.failed.length} failed, ` +
        `${report.notAttempted} not attempted`,
    );
  }
  const remaining = previousRunRemaining(run);
  lines.push(
    '',
    remaining > 0
      ? `${remaining} Docs/Sheets remain. Continuing skips everything already exported.`
      : 'Continuing skips everything already exported and checks for what is new or changed.',
  );
  return lines;
}

/** The one stderr line of a non-interactive run that continues an earlier export. Pure. */
export function previousRunLine(run: Readonly<PreviousRun>): string {
  const report = run.phase2.report;
  const phase2 =
    report === null
      ? `${run.phase2.queued} Docs/Sheets queued`
      : `${report.exported.length} exported, ${report.failed.length} failed, ` +
        `${report.notAttempted} not attempted`;
  return (
    `Previous run found (finished ${formatTimestamp(previousRunFinishedAt(run))}; phase 2: ` +
    `${phase2}): continuing, already exported files are skipped.`
  );
}
