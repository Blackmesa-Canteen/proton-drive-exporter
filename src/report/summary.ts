import type { DryRunReport } from '../takeout/dryRun.js';
import type { QueuedDocument } from '../takeout/docsQueue.js';
import type { Symbols } from '../tui/symbols.js';
import type { ExporterManifest } from './exporterManifest.js';

export const PHASE2_PENDING_NOTE = 'Docs/Sheets export arrives in the next milestone';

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
  return `${queued} Docs/Sheets queued; ${PHASE2_PENDING_NOTE}.`;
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
