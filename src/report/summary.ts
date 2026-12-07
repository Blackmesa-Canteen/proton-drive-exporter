import type { Phase2Report } from '../docsExport/run.js';
import type { DryRunReport } from '../takeout/dryRun.js';
import type { QueuedDocument } from '../takeout/docsQueue.js';
import type { Symbols } from '../tui/symbols.js';
import type { ExporterManifest } from './exporterManifest.js';

/** `1536` → `1.5 KiB`. */
export function formatBytes(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${value} ${units[0]}` : `${value.toFixed(1)} ${units[unit]}`;
}

function queuePaths(queue: readonly QueuedDocument[], symbols: Readonly<Symbols>): string[] {
  return queue.map(
    (doc) => `  ${symbols.bullet} [${doc.kind}] ${doc.sectionPath}/${doc.relativePath}`,
  );
}

export function queuedLine(queued: number): string {
  return `${queued} Docs/Sheets queued for export through the web editor.`;
}

/** Human summary of a dry run. Paths only with `verbose` (they are private). Pure. */
export function formatDryRunSummary(
  report: Readonly<DryRunReport>,
  symbols: Readonly<Symbols>,
  verbose = false,
): string[] {
  const lines: string[] = [];
  for (const s of report.sections) {
    const size =
      s.filesWithSize === s.files
        ? formatBytes(s.bytes)
        : `${formatBytes(s.bytes)} (size known for ${s.filesWithSize} of ${s.files} files)`;
    lines.push(
      `${s.section}${s.section === 'devices' ? ` (${s.devices} devices)` : ''}: ` +
        `${s.files} files, ${s.folders} folders, ${size}, ${s.docs} Docs, ${s.sheets} Sheets`,
    );
    const issues = [
      [s.unreadableNames, 'entries with unreadable names skipped'],
      [s.invalidEntries, 'unrecognised entries skipped'],
      [s.listingErrors, 'folders could not be listed'],
      [s.duplicateDeviceNames, 'devices share a name with another device and were skipped'],
    ] as const;
    for (const [count, label] of issues) {
      if (count > 0) lines.push(`  ${symbols.warn} ${count} ${label}`);
    }
  }
  const { totals } = report;
  lines.push(
    '',
    `Total: ${totals.files} files, ${totals.folders} folders, ${formatBytes(totals.bytes)}`,
    `Docs: ${totals.docs}`,
    `Sheets: ${totals.sheets}`,
  );
  if (report.notEnumerated.length > 0) {
    lines.push(`Not enumerated in a dry run: ${report.notEnumerated.join(', ')}`);
  }
  if (verbose && report.queue.length > 0) {
    lines.push('', 'Docs and Sheets:', ...queuePaths(report.queue, symbols));
  }
  lines.push('', 'Dry run: nothing was downloaded.');
  return lines;
}

/** Human summary after phase 1. Pure. */
export function formatPhase1Summary(
  manifest: Readonly<ExporterManifest>,
  symbols: Readonly<Symbols>,
  verbose = false,
): string[] {
  const { phase1, phase2 } = manifest;
  const lines = phase1.sections.map(
    (s) =>
      `${s.section}: ${s.items} exported, ${s.docsAndSheets} Docs/Sheets queued, ` +
      `${s.otherSkipped} skipped, ${s.errors} errors`,
  );
  if (phase1.missingSectionManifests.length > 0) {
    lines.push(`${symbols.warn} No manifest for: ${phase1.missingSectionManifests.join(', ')}`);
  }
  if (phase1.takeoutExitCode !== 0) {
    lines.push(`${symbols.warn} takeout exited with code ${String(phase1.takeoutExitCode)}`);
  }
  lines.push(
    '',
    `Phase 1 ${phase1.status === 'completed' ? `${symbols.ok} completed` : `${symbols.fail} completed with errors`}`,
    `Docs: ${phase2.docs}, Sheets: ${phase2.sheets}, kind unknown: ${phase2.unknownKind}`,
  );
  if (phase2.invalidUids > 0) {
    lines.push(`${symbols.warn} ${phase2.invalidUids} Docs/Sheets have an invalid uid`);
  }
  if (verbose && phase2.queue.length > 0) {
    lines.push('', 'Docs and Sheets:', ...queuePaths(phase2.queue, symbols));
  }
  lines.push('', queuedLine(phase2.queued));
  return lines;
}

const SKIP_LABELS: Readonly<Record<string, string>> = {
  'already-exported': 'already exported (resumed)',
  'blocked-by-dialog': 'blocked by a dialog in the editor',
  trashed: 'in the trash',
  'format-unavailable': 'format not offered by the editor',
};

function countBy<T>(items: readonly T[], key: (item: T) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return counts;
}

/**
 * Human summary of phase 2. Counts are per exported format (one document exported as docx and
 * md counts twice). Names, IDs and paths only with `verbose`. Pure.
 */
export function formatPhase2Summary(
  report: Readonly<Phase2Report>,
  symbols: Readonly<Symbols>,
  verbose = false,
): string[] {
  const status =
    report.aborted !== null
      ? `${symbols.fail} stopped early`
      : report.failed.length > 0
        ? `${symbols.fail} completed with errors`
        : `${symbols.ok} completed`;
  const lines = [
    `Phase 2 ${status} (${report.total} Docs/Sheets in the queue)`,
    `Exported: ${report.exported.length}`,
    `Skipped: ${report.skipped.length}`,
  ];
  for (const [reason, count] of countBy(report.skipped, (s) => s.reason)) {
    lines.push(`  ${symbols.bullet} ${count} ${SKIP_LABELS[reason] ?? reason}`);
  }
  lines.push(`Failed: ${report.failed.length}`);
  if (report.aborted !== null) {
    lines.push(
      `${symbols.warn} ${report.aborted.reason}`,
      `${symbols.warn} ${report.notAttempted} Docs/Sheets were not attempted; run again to resume.`,
    );
  }
  const screenshots = [...report.skipped, ...report.failed].filter(
    (entry) => entry.screenshot !== undefined,
  ).length;
  if (screenshots > 0) {
    lines.push(`Error screenshots (may show document content): ${screenshots} in _errors/`);
  }
  if (verbose) {
    for (const entry of report.exported) {
      lines.push(`  ${symbols.ok} ${entry.file}`);
    }
    for (const entry of report.skipped) {
      lines.push(`  ${symbols.pending} ${entry.uid} ${entry.format ?? ''} ${entry.reason}`.trim());
    }
    for (const entry of report.failed) {
      lines.push(`  ${symbols.fail} ${entry.uid} ${entry.format ?? ''} ${entry.error}`);
    }
  }
  return lines;
}
