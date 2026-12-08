import type { Phase2Report } from '../docsExport/run.js';
import type { DryRunReport } from '../takeout/dryRun.js';
import type { QueuedDocument } from '../takeout/docsQueue.js';
import type { ScopeTarget } from '../takeout/scoped.js';
import { formatBytes, formatElapsed } from '../tui/progress.js';
import type { Symbols } from '../tui/symbols.js';
import type { SharedSummary } from '../takeout/sharedWithMe.js';
import type { TrashSummary } from '../takeout/trash.js';
import type { ExporterManifest } from './exporterManifest.js';
import type { FetchDigestsResult } from '../takeout/fetchDigests.js';
import { FETCH_SECONDS_PER_FILE } from '../takeout/fetchDigests.js';
import type { SizeCheckCounts } from '../takeout/sizeCheck.js';
import type { VerifyReport } from './verify.js';

export { formatBytes };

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
  if (report.scope !== undefined) lines.push(scopeLine(report.scope));
  for (const s of report.sections) {
    const size =
      s.filesWithSize === s.files
        ? formatBytes(s.bytes)
        : `${formatBytes(s.bytes)} (size known for ${s.filesWithSize} of ${s.files} files)`;
    lines.push(
      `${s.section}${s.section === 'devices' ? ` (${s.devices} devices)` : ''}` +
        `${s.section === 'shared-with-me' ? ` (${s.sharedRoots} shared items)` : ''}: ` +
        `${s.files} files, ${s.folders} folders, ${size}, ${s.docs} Docs, ${s.sheets} Sheets`,
    );
    const issues = [
      [s.unreadableNames, 'entries with unreadable names skipped'],
      [s.invalidEntries, 'unrecognised entries skipped'],
      [s.listingErrors, 'folders could not be listed'],
      [s.duplicateDeviceNames, 'devices share a name with another device and were skipped'],
      [s.manualRoots, 'shared items need a manual download (duplicate or unusable name)'],
      [s.foldersNotListed, 'folders below --max-depth not listed (their content is not counted)'],
    ] as const;
    for (const [count, label] of issues) {
      if (count > 0) lines.push(`  ${symbols.warn} ${count} ${label}`);
    }
  }
  const { totals } = report;
  lines.push(
    '',
    `Total: ${totals.files} files, ${totals.folders} folders, ${formatBytes(totals.bytes)}`,
    ...(totals.files > 0
      ? [
          `Proton holds the SHA-1 the uploading app declared for ${totals.filesWithSha1} of ` +
            `${totals.files} files (--verify compares it after the export)`,
        ]
      : []),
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
  const scope = manifest.scope !== undefined ? [scopeLine(manifest.scope)] : [];
  if (phase1 === null) {
    return [
      ...scope,
      'Phase 1 (takeout) was not run.',
      `Docs: ${phase2.docs}, Sheets: ${phase2.sheets}, kind unknown: ${phase2.unknownKind}`,
      '',
      queuedLine(phase2.queued),
    ];
  }
  const lines = [
    ...scope,
    ...phase1.sections.map(
      (s) =>
        `${s.section}: ${s.items} exported, ${s.docsAndSheets} Docs/Sheets queued, ` +
        `${s.otherSkipped} skipped, ${s.errors} errors`,
    ),
  ];
  if (phase1.missingSectionManifests.length > 0) {
    lines.push(`${symbols.warn} No manifest for: ${phase1.missingSectionManifests.join(', ')}`);
  }
  if (phase1.takeoutExitCode !== 0 && manifest.scope === undefined) {
    lines.push(`${symbols.warn} takeout exited with code ${String(phase1.takeoutExitCode)}`);
  }
  lines.push(...formatSizeCheckLine(phase1.sizeCheck, symbols));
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

/** `Scope: /my-files/A, /my-files/B`: the paths the user gave with `--path`. Pure. */
export function scopeLine(scope: readonly string[]): string {
  return `Scope: ${scope.join(', ')}`;
}

const TARGET_LABELS: Readonly<Record<ScopeTarget['status'], string>> = {
  pending: 'not downloaded',
  queued: 'Doc/Sheet, queued for phase 2',
  downloaded: 'downloaded',
  failed: 'download failed',
  'not-found': 'not found',
  refused: 'not downloaded',
};

/**
 * One line per `--path` of a scoped phase 1: what happened to it. The paths are the ones the user
 * typed; the names below them are not printed. Pure.
 */
export function formatScopeTargets(
  targets: readonly ScopeTarget[],
  symbols: Readonly<Symbols>,
): string[] {
  return targets.map((target) => {
    const ok = target.status === 'downloaded' || target.status === 'queued';
    const clean = ok && target.content.errors.length === 0;
    const symbol = clean ? symbols.ok : ok ? symbols.warn : symbols.fail;
    const { counts } = target.content;
    const found =
      target.kind === 'folder'
        ? ` (${counts.files} files, ${counts.docs} Docs, ${counts.sheets} Sheets` +
          `${counts.listingErrors > 0 ? `, ${counts.listingErrors} folders not listed` : ''})`
        : '';
    const why = !ok && target.error !== undefined ? `: ${target.error}` : '';
    return `${symbol} ${target.path}: ${TARGET_LABELS[target.status]}${found}${why}`;
  });
}

export const SKIP_LABELS: Readonly<Record<string, string>> = {
  'already-exported': 'already exported (resumed)',
  'blocked-by-dialog': 'blocked by a dialog in the editor',
  trashed: 'in the trash',
  'format-unavailable': 'format not offered by the editor',
  'content-unchanged': 'unchanged (content identical, time updated)',
};

function countBy<T>(items: readonly T[], key: (item: T) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return counts;
}

/** Exported formats that replaced an outdated earlier export (changed in Proton). Pure. */
export function reexportedCount(report: Readonly<Pick<Phase2Report, 'exported'>>): number {
  return report.exported.filter((entry) => entry.previousFile !== undefined).length;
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
  const reexported = reexportedCount(report);
  const lines = [
    `Phase 2 ${status} (${report.total} Docs/Sheets in the queue)`,
    `Exported: ${report.exported.length}`,
    ...(reexported > 0
      ? [
          `  ${symbols.bullet} ${reexported} re-exported (changed in Proton; the earlier file is ` +
            'kept beside it)',
        ]
      : []),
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

/** Human summary of the shared-with-me download. Counts only. Pure. */
export function formatSharedSummary(
  summary: Readonly<SharedSummary>,
  symbols: Readonly<Symbols>,
): string[] {
  const lines = [
    `Shared with you: ${summary.roots} items (${summary.downloaded} downloaded, ` +
      `${summary.failed} failed)`,
    `Files: ${summary.files}, Docs: ${summary.docs}, Sheets: ${summary.sheets} (Docs and Sheets ` +
      'go to phase 2)',
  ];
  if (summary.manual > 0) {
    lines.push(
      `${symbols.warn} ${summary.manual} shared items cannot be downloaded by the official CLI ` +
        '(same name as another shared item, or a name it cannot address). Download them in the ' +
        `web app; their UIDs are in ${summary.manifest}.`,
    );
  }
  if (summary.listingErrors > 0) {
    lines.push(`${symbols.warn} ${summary.listingErrors} shared folders could not be listed`);
  }
  lines.push(...formatSizeCheckLine(summary.sizeCheck, symbols));
  if (summary.failed > 0) {
    lines.push(`${symbols.warn} Run again to retry: existing files are skipped, folders merged.`);
  }
  lines.push(`Manifest: ${summary.manifest}`);
  return lines;
}

/** Human summary of the trash inventory. Counts only, never names. Pure. */
export function formatTrashSummary(
  summary: Readonly<TrashSummary>,
  symbols: Readonly<Symbols>,
): string[] {
  const lines = summary.sections.map(
    (s) =>
      `${s.remotePath}: ${s.listingError ? `${symbols.fail} could not be listed` : `${s.items} items`}` +
      ` (${s.file})`,
  );
  lines.push(
    '',
    'Inventory only: nothing in the trash was downloaded or restored.',
    summary.items > 0
      ? 'If anything there matters, restore it in the Proton web app and run this tool again.'
      : 'The trash is empty.',
  );
  return lines;
}

/** Rough duration of `--fetch-digests` for `files` lookups (shell start included). Pure. */
export function fetchDigestsEstimate(files: number): string {
  return formatElapsed(5_000 + files * FETCH_SECONDS_PER_FILE * 1_000);
}

/**
 * Human summary of `--verify`, saying what each check proves. File paths only with `verbose`.
 * Pure.
 */
export function formatVerifySummary(
  report: Readonly<VerifyReport>,
  symbols: Readonly<Symbols>,
  verbose = false,
): string[] {
  const { phase1, phase2 } = report;
  const { digest } = phase1;
  const digestTotal = digest.ok + digest.mismatch + digest.missing;
  const lines = [
    `Docs/Sheets (phase 2): ${phase2.ok} ok, ${phase2.mismatch} mismatch, ${phase2.missing} ` +
      'missing (size and SHA-256 against each .manifest.json)',
    `  ${symbols.bullet} Compared with the checksum recorded at download time. They cannot be ` +
      "compared with Proton's copy: the editor converts them on export.",
    `Files (phase 1): ${phase1.ok} present, ${phase1.mismatch} mismatch, ${phase1.missing} missing`,
  ];
  if (digestTotal > 0) {
    lines.push(
      `  ${symbols.bullet} ${digestTotal} compared by SHA-1 with the digest the uploading app ` +
        `declared to Proton (${digest.ok} ok, ${digest.mismatch} mismatch, ${digest.missing} ` +
        'missing); this does not depend on the official CLI that downloaded them.',
    );
  }
  const sizeOnly = phase1.sizeChecked - (digest.ok + digest.mismatch);
  if (sizeOnly > 0) {
    lines.push(
      `  ${symbols.bullet} ${sizeOnly} compared by size only (no digest recorded for them).`,
    );
  }
  if (phase1.existenceOnly > 0) {
    lines.push(
      `  ${symbols.bullet} Existence only for ${phase1.existenceOnly}: takeout's manifests record ` +
        'no size or checksum.',
    );
  }
  if (phase1.revisionChanged > 0) {
    lines.push(
      `  ${symbols.warn} ${phase1.revisionChanged} changed in Proton after the export: the digest ` +
        'is of the newer version, so they were not compared. Export them again to update them.',
    );
  }
  if (phase1.digestsFetchable > 0) {
    lines.push(
      `  ${symbols.warn} ${phase1.digestsFetchable} takeout files have no recorded digest. For a ` +
        'full check run --verify --fetch-digests: it asks Proton for each digest (one read-only ' +
        `lookup per file, about ${fetchDigestsEstimate(phase1.digestsFetchable)}), keeps them, ` +
        'then hashes.',
    );
  }
  if (phase1.unknownManifests > 0) {
    lines.push(
      `  ${symbols.warn} ${phase1.unknownManifests} .manifest.json files had an unknown shape: ` +
        'only the file next to each was checked for existence',
    );
  }
  if (verbose) {
    for (const problem of report.problems) {
      lines.push(`  ${symbols.fail} ${problem.status}: ${problem.file} (${problem.detail})`);
    }
  } else if (report.problems.length > 0) {
    lines.push(`  ${symbols.bullet} --verbose lists the affected files`);
  }
  const checked =
    phase1.ok + phase1.mismatch + phase1.missing + phase2.ok + phase2.mismatch + phase2.missing;
  lines.push(
    '',
    checked === 0
      ? `${symbols.fail} Nothing was checked: no export manifests found in the output folder.`
      : report.problems.length === 0
        ? `${symbols.ok} Everything checked is present and intact.`
        : `${symbols.fail} ${report.problems.length} problems found.`,
  );
  return lines;
}

/** Lines about `--fetch-digests` (counts only). Pure. */
export function formatFetchDigestsSummary(
  result: Readonly<FetchDigestsResult>,
  symbols: Readonly<Symbols>,
): string[] {
  const lines = [
    `Digests fetched from Proton: ${result.fetched} of ${result.planned} takeout files` +
      (result.withoutDigest > 0 ? ` (${result.withoutDigest} have no digest in Proton)` : ''),
  ];
  if (result.failed > 0) {
    lines.push(
      `  ${symbols.warn} ${result.failed} could not be looked up (gone from Proton, or not ` +
        'addressable); they are checked for existence only and asked again next time.',
    );
  }
  if (result.unaddressable > 0) {
    lines.push(
      `  ${symbols.warn} ${result.unaddressable} cannot be addressed in an official CLI path; ` +
        'existence only.',
    );
  }
  if (result.stopped !== null) lines.push(`  ${symbols.fail} Stopped: ${result.stopped}`);
  for (const written of result.written) lines.push(`Cached in ${written}`);
  return lines;
}

/** One line about the size check after a download, or none. Pure. */
export function formatSizeCheckLine(
  sizeCheck: Readonly<SizeCheckCounts> | undefined,
  symbols: Readonly<Symbols>,
): string[] {
  if (sizeCheck === undefined || sizeCheck.checked === 0) return [];
  const problems = sizeCheck.mismatch + sizeCheck.missing;
  return [
    problems === 0
      ? `${symbols.ok} Size check: ${sizeCheck.checked} downloaded files have the size the ` +
        'uploader declared to Proton'
      : `${symbols.fail} Size check: ${sizeCheck.mismatch} of ${sizeCheck.checked} downloaded ` +
        `files differ in size from what the uploader declared, ${sizeCheck.missing} are missing ` +
        '(listed as errors in the section manifest; --verbose with --verify shows them)',
  ];
}

/** Takeout panel: where the plaintext downloads go. Pure. */
export function unencryptedDownloadsLine(outDir: string): string {
  return `Downloads are written unencrypted to ${outDir}.`;
}

/** Closing line of a run that wrote exported files. Pure. */
export function unencryptedFilesLine(outDir: string): string {
  return `Files are unencrypted at ${outDir}; keep them on an encrypted disk.`;
}

/** True when the run wrote files: takeout items, shared-with-me downloads or phase 2 exports. */
export function exportedAnything(manifest: Readonly<ExporterManifest>): boolean {
  return (
    (manifest.phase1?.totals.items ?? 0) > 0 ||
    (manifest.sharedWithMe?.downloaded ?? 0) > 0 ||
    (manifest.phase2.report?.exported.length ?? 0) > 0
  );
}
