import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { Phase2Report } from '../docsExport/run.js';
import { SectionManifestSchema, isDocsSkippedItem } from '../protonCli/manifest.js';
import type { QueuedDocument } from '../takeout/docsQueue.js';
import { writeTextAtomic } from '../util/fs.js';
import type { ExporterManifest } from './exporterManifest.js';
import { VERIFY_EXPLANATION } from './integrity.js';
import { formatTimestamp } from './previousRun.js';
import { SKIP_LABELS, reexportedCount } from './summary.js';
import type { VerifyReport } from './verify.js';

/**
 * The human-readable receipt `<out>/report.md`: what was exported, what was skipped or failed and
 * why, the verification result, the format limitations and how to continue. Written at the end of
 * every run that did phase 1 or phase 2, and by `--verify`. Rendered from the manifests by a pure
 * function; it holds the user's own file paths (it lives next to the files themselves).
 */
export const RECEIPT_FILE = 'report.md';

/** A file the official CLI reported as failed or skipped in phase 1 (from a section manifest). */
export interface Phase1Issue {
  section: string;
  kind: 'error' | 'skipped';
  /** Path relative to the section, or the node UID when the manifest has no path. */
  path: string;
  detail: string;
}

export interface ReceiptInput {
  generatedAt: Date;
  toolVersion: string;
  outDir: string;
  /** Null when the output folder has no readable exporter-manifest.json (`--verify` only). */
  manifest: Readonly<ExporterManifest> | null;
  phase1Issues: readonly Phase1Issue[];
  /** The verification of this run, if one ran. */
  verify?: Readonly<VerifyReport>;
  /** The command line that repeats this run without prompts, when known. */
  command?: string;
}

/** Inline Markdown code for any text: a backtick fence longer than any run inside it. Pure. */
export function mdCode(text: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\u0000-\u001f\u007f]/g, ' ');
  const longest = Math.max(0, ...(flat.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad = flat.startsWith('`') || flat.endsWith('`') || longest > 0 ? ' ' : '';
  return `${fence}${pad}${flat}${pad}${fence}`;
}

/** One line of free text (an error message) for a Markdown list item. Pure. */
function mdText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function docPath(doc: Pick<QueuedDocument, 'sectionPath' | 'relativePath'>): string {
  return `${doc.sectionPath}/${doc.relativePath}`;
}

/** Fixed text: what the export cannot carry over. */
export const RECEIPT_LIMITATIONS: readonly string[] = [
  'Docs and Sheets are exported as the Proton editor converts them (docx, xlsx, ...): headers ' +
    'and footers, footnotes, page breaks and similar layout are not preserved by Proton Docs.',
  'The trash is inventoried, not downloaded: its items are only listed in an inventory.json ' +
    'file. Restore anything you want to keep in the Proton web app and run the export again.',
  'Items shared with you whose name repeats another shared item (or that the official CLI ' +
    'cannot address by name) are not downloaded; download them by hand in the web app. Their ' +
    'UIDs are in shared-with-me/manifest.json.',
];

function runSection(input: Readonly<ReceiptInput>): string[] {
  const { manifest } = input;
  const lines = ['## Run', ''];
  lines.push(`- Receipt written: ${formatTimestamp(input.generatedAt.toISOString())}`);
  lines.push(`- Tool: proton-drive-exporter ${input.toolVersion}`);
  const cli = manifest?.cli ?? null;
  if (cli !== null) {
    const version = cli.cliVersion ?? 'unknown version';
    const sdk = cli.sdkVersion !== null ? ` (SDK ${cli.sdkVersion})` : '';
    const checked = cli.checksumVerified ? 'checksum verified' : 'checksum NOT verified';
    lines.push(`- Official Proton Drive CLI: ${version}${sdk}, ${checked}`);
  }
  if (manifest !== null) lines.push(`- Export started: ${formatTimestamp(manifest.createdAt)}`);
  lines.push(`- Output folder: ${mdCode(input.outDir)}`);
  if (manifest === null) return lines;
  if (manifest.scope !== undefined && manifest.scope.length > 0) {
    lines.push(`- Scope (only these folders): ${manifest.scope.map(mdCode).join(', ')}`);
  } else if (manifest.phase1 !== null) {
    lines.push(`- Sections: ${manifest.phase1.included.join(', ')}`);
  } else {
    lines.push('- Sections: none through the official CLI in this export (Docs and Sheets only)');
  }
  const optIn = [
    ...(manifest.sharedWithMe !== null ? ['shared with me'] : []),
    ...(manifest.trash !== null ? ['trash inventory'] : []),
  ];
  if (optIn.length > 0) lines.push(`- Also: ${optIn.join(', ')}`);
  return lines;
}

function phase1Section(input: Readonly<ReceiptInput>): string[] {
  const { manifest } = input;
  const lines = ['## Files (official CLI)', ''];
  const phase1 = manifest?.phase1 ?? null;
  if (phase1 === null) {
    lines.push('Not run in this export.');
  } else {
    lines.push(
      `Status: ${phase1.status === 'completed' ? 'completed' : 'completed with errors'} ` +
        `(${formatTimestamp(phase1.startedAt)} to ${formatTimestamp(phase1.finishedAt)}, ` +
        `official CLI ${phase1.cliVersion}).`,
      '',
      '| Section | Files exported | Docs/Sheets (see below) | Skipped | Errors |',
      '| --- | ---: | ---: | ---: | ---: |',
      ...phase1.sections.map(
        (s) =>
          `| ${s.section} | ${s.items} | ${s.docsAndSheets} | ${s.otherSkipped} | ${s.errors} |`,
      ),
      `| **Total** | ${phase1.totals.items} | ${phase1.totals.docsAndSheets} | ` +
        `${phase1.totals.otherSkipped} | ${phase1.totals.errors} |`,
    );
    if (phase1.missingSectionManifests.length > 0) {
      lines.push('', `No manifest was written for: ${phase1.missingSectionManifests.join(', ')}.`);
    }
    if (phase1.sizeCheck !== undefined && phase1.sizeCheck.checked > 0) {
      const s = phase1.sizeCheck;
      lines.push(
        '',
        `Size check after the download: ${s.checked} files compared with the size declared to ` +
          `Proton, ${s.mismatch} differ, ${s.missing} missing.`,
      );
    }
  }
  const shared = manifest?.sharedWithMe ?? null;
  if (shared !== null) {
    lines.push(
      '',
      `Shared with you: ${plural(shared.roots, 'item')}, ${shared.downloaded} downloaded, ` +
        `${shared.failed} failed, ${shared.manual} need a manual download; ${shared.files} files, ` +
        `${shared.docs} Docs, ${shared.sheets} Sheets.`,
    );
  }
  const trash = manifest?.trash ?? null;
  if (trash !== null) {
    lines.push(
      '',
      `Trash inventory (nothing downloaded): ${trash.sections
        .map(
          (s) =>
            `${s.remotePath} ${s.listingError ? 'could not be listed' : plural(s.items, 'item')} ` +
            `(${mdCode(s.file)})`,
        )
        .join(', ')}.`,
    );
  }
  const errors = input.phase1Issues.filter((issue) => issue.kind === 'error');
  const skipped = input.phase1Issues.filter((issue) => issue.kind === 'skipped');
  if (errors.length > 0) {
    lines.push('', '### Errors', '');
    for (const issue of errors) {
      lines.push(`- ${mdCode(`${issue.section}/${issue.path}`)}: ${mdText(issue.detail)}`);
    }
  }
  if (skipped.length > 0) {
    lines.push('', '### Skipped by the official CLI', '');
    for (const issue of skipped) {
      lines.push(`- ${mdCode(`${issue.section}/${issue.path}`)}: ${mdText(issue.detail)}`);
    }
  }
  return lines;
}

const PHASE2_STATUS: Readonly<Record<string, string>> = {
  pending: 'not run yet',
  'in-progress': 'interrupted',
  completed: 'completed',
  'completed-with-errors': 'completed with errors',
  aborted: 'stopped early',
};

function phase2Section(input: Readonly<ReceiptInput>): string[] {
  const lines = ['## Docs and Sheets (Proton web editor)', ''];
  const phase2 = input.manifest?.phase2;
  if (phase2 === undefined) {
    lines.push('No exporter-manifest.json in the output folder: nothing to report.');
    return lines;
  }
  const report: Readonly<Phase2Report> | null = phase2.report;
  const status = PHASE2_STATUS[phase2.status] ?? phase2.status;
  lines.push(`Status: ${status}; ${plural(phase2.queued, 'Doc/Sheet', 'Docs/Sheets')} queued.`);
  if (report === null) {
    if (phase2.queued > 0) {
      lines.push('', 'They have not been exported yet: run again, or with `--only-docs`.');
    }
    return lines;
  }
  const byUid = new Map(phase2.queue.map((doc) => [doc.uid, doc]));
  const where = (uid: string) => {
    const doc = byUid.get(uid);
    return mdCode(doc !== undefined ? docPath(doc) : uid);
  };
  if (report.aborted !== null) lines.push('', `Stopped early: ${mdText(report.aborted.reason)}`);

  lines.push('', `### Exported (${report.exported.length})`, '');
  if (report.exported.length === 0) {
    lines.push('Nothing new was exported in this run.');
  } else {
    lines.push('| File | Format |', '| --- | --- |');
    for (const entry of report.exported) {
      // A `|` ends a table cell even inside a code span (GitHub Flavored Markdown): escape it.
      lines.push(`| ${mdCode(entry.file).replaceAll('|', '\\|')} | ${entry.format} |`);
    }
  }
  const reexported = reexportedCount(report);
  if (reexported > 0) {
    lines.push('', `### Re-exported: changed in Proton (${reexported})`, '');
    for (const entry of report.exported) {
      if (entry.previousFile === undefined) continue;
      lines.push(
        `- ${mdCode(entry.file)}; the earlier export ${mdCode(entry.previousFile)} is kept`,
      );
    }
  }
  if (report.skipped.length > 0) {
    lines.push('', `### Skipped (${report.skipped.length})`, '');
    for (const entry of report.skipped) {
      const format = entry.format !== null ? ` (${entry.format})` : '';
      const file =
        (entry.reason === 'already-exported' || entry.reason === 'content-unchanged') &&
        entry.file !== undefined
          ? `: ${mdCode(entry.file)}`
          : '';
      lines.push(
        `- ${where(entry.uid)}${format}: ${SKIP_LABELS[entry.reason] ?? entry.reason}${file}`,
      );
    }
  }
  if (report.failed.length > 0) {
    lines.push('', `### Failed (${report.failed.length})`, '');
    for (const entry of report.failed) {
      const format = entry.format !== null ? ` (${entry.format})` : '';
      lines.push(
        `- ${where(entry.uid)}${format}: ${mdText(entry.error)} ` +
          `(${plural(entry.attempts, 'attempt')})`,
      );
    }
  }
  if (report.notAttempted > 0) {
    lines.push(
      '',
      `${plural(report.notAttempted, 'Doc/Sheet', 'Docs/Sheets')} not attempted: run again to ` +
        'continue.',
    );
  }
  const screenshots = [...report.skipped, ...report.failed].filter(
    (entry) => entry.screenshot !== undefined,
  ).length;
  if (screenshots > 0) {
    lines.push(
      '',
      `${plural(screenshots, 'error screenshot')} in ${mdCode('_errors/')} (they may show ` +
        'document content).',
    );
  }
  return lines;
}

function verifySection(input: Readonly<ReceiptInput>): string[] {
  const lines = ['## Verification', ''];
  const report = input.verify;
  if (report === undefined) {
    lines.push(
      'Not verified in this run. `--verify` checks every exported file against its recorded ' +
        'checksum (add `--fetch-digests` for files from a full takeout).',
    );
    return lines;
  }
  const { phase1, phase2 } = report;
  lines.push(
    `Verified ${formatTimestamp(report.finishedAt)}:`,
    '',
    `- Files: ${phase1.ok} present, ${phase1.mismatch} mismatch, ${phase1.missing} missing ` +
      `(${phase1.digest.ok + phase1.digest.mismatch} compared by SHA-1, ` +
      `${phase1.existenceOnly} checked for existence only)`,
    `- Docs/Sheets: ${phase2.ok} ok, ${phase2.mismatch} mismatch, ${phase2.missing} missing`,
    '',
    ...VERIFY_EXPLANATION.map((line) => `> ${line}`),
  );
  if (report.problems.length > 0) {
    lines.push('', `### Problems (${report.problems.length})`, '');
    for (const problem of report.problems) {
      lines.push(`- ${problem.status}: ${mdCode(problem.file)} (${mdText(problem.detail)})`);
    }
  } else {
    lines.push('', 'No problems found.');
  }
  return lines;
}

function continueSection(input: Readonly<ReceiptInput>): string[] {
  return [
    '## How to continue',
    '',
    `- Run the same command again${input.command !== undefined ? ` (${mdCode(input.command)})` : ''}: ` +
      'finished files are skipped, failed and missing ones are tried again, and Docs/Sheets ' +
      'changed in Proton since their export are exported again beside the earlier file.',
    '- `--verify`: check the files on disk against their recorded checksums, without network.',
    '- `--only-docs`: export only the queued Docs and Sheets, without the official CLI download.',
    '- `--logout-after`: when you are done, log the official CLI out and delete the browser ' +
      'profile this tool used.',
  ];
}

/** The receipt as Markdown. Pure. */
export function renderReceipt(input: Readonly<ReceiptInput>): string {
  const sections = [
    ['# Proton Drive export receipt'],
    [
      'What this export contains, what was skipped or failed and why. The files listed here are ' +
        'stored unencrypted in this folder; keep it on an encrypted disk.',
    ],
    runSection(input),
    phase1Section(input),
    phase2Section(input),
    verifySection(input),
    ['## Limitations', '', ...RECEIPT_LIMITATIONS.map((line) => `- ${line}`)],
    continueSection(input),
  ];
  return `${sections.map((lines) => lines.join('\n')).join('\n\n')}\n`;
}

/** An `error` value of a manifest as one line of text. Pure. */
function errorText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return 'error (no message recorded)';
  try {
    return JSON.stringify(value) ?? 'error (unreadable message)';
  } catch {
    return 'error (unreadable message)';
  }
}

/**
 * Phase 1 errors and non-Docs skipped items from the section manifests named in `manifest`
 * (phase 1 sections and the shared-with-me manifest). A manifest that cannot be read becomes one
 * error entry itself.
 */
export async function collectPhase1Issues(
  outDir: string,
  manifest: Readonly<ExporterManifest> | null,
): Promise<Phase1Issue[]> {
  if (manifest === null) return [];
  const files = [
    ...(manifest.phase1?.sections ?? []).map((s) => ({ section: s.section, file: s.manifest })),
    ...(manifest.sharedWithMe !== null
      ? [{ section: 'shared-with-me', file: manifest.sharedWithMe.manifest }]
      : []),
  ];
  const issues: Phase1Issue[] = [];
  for (const { section, file } of files) {
    try {
      const parsed = SectionManifestSchema.parse(
        JSON.parse(await readFile(path.join(outDir, file), 'utf8')),
      );
      for (const error of parsed.errors) {
        issues.push({
          section,
          kind: 'error',
          path: error.path ?? error.uid ?? '(no path recorded)',
          detail: errorText(error.error),
        });
      }
      for (const item of parsed.skippedItems) {
        if (isDocsSkippedItem(item)) continue;
        issues.push({ section, kind: 'skipped', path: item.path, detail: item.reason });
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      issues.push({
        section,
        kind: 'error',
        path: path.posix.basename(file),
        detail: `the manifest ${file} could not be read (${code ?? 'invalid content'})`,
      });
    }
  }
  return issues;
}

/** Collects the phase 1 issues, renders the receipt and writes `<outDir>/report.md`. */
export async function writeReceipt(input: Omit<ReceiptInput, 'phase1Issues'>): Promise<string> {
  const phase1Issues = await collectPhase1Issues(input.outDir, input.manifest);
  const file = path.join(input.outDir, RECEIPT_FILE);
  await writeTextAtomic(file, renderReceipt({ ...input, phase1Issues }));
  return file;
}
