import { describe, expect, it } from 'vitest';

import { resolveConfig } from '../../src/config.js';
import type { DocumentExportResult } from '../../src/docsExport/exporter.js';
import { equivalentCommand, shellQuote } from '../../src/tui/command.js';
import { Phase2Tally, documentOutcomeOf } from '../../src/tui/phase2.js';
import {
  DRY_RUN_PACE_NOTE,
  RateWindow,
  Throttle,
  averageEtaMs,
  etaMs,
  fitSpinnerMessage,
  formatBytes,
  formatDownloadProgress,
  formatElapsed,
  formatPhase2Progress,
  formatRate,
  formatVerifyProgress,
  formatWalkProgress,
  remainingWalkMs,
} from '../../src/tui/progress.js';

describe('progress lines', () => {
  it('formats elapsed time', () => {
    expect(formatElapsed(0)).toBe('0 s');
    expect(formatElapsed(59_999)).toBe('59 s');
    expect(formatElapsed(65_000)).toBe('1 min 05 s');
    expect(formatElapsed(3_725_000)).toBe('1 h 02 min');
    expect(formatElapsed(-5)).toBe('0 s');
  });

  it('throttles to one line per interval, the first one immediately', () => {
    let t = 1_000;
    const throttle = new Throttle(5_000, () => t);
    expect(throttle.due()).toBe(true);
    t += 4_999;
    expect(throttle.due()).toBe(false);
    t += 1;
    expect(throttle.due()).toBe(true);
    expect(throttle.due()).toBe(false);
  });

  it('dry run: folders listed, Docs/Sheets found, elapsed; never names', () => {
    expect(formatWalkProgress({ listCalls: 1, files: 0, docs: 1, sheets: 0 }, 6_000)).toBe(
      'Listing your Drive: 1 folder listed, 1 Docs/Sheets found, 6 s elapsed',
    );
    expect(formatWalkProgress({ listCalls: 12, files: 3, docs: 2, sheets: 3 }, 72_000)).toBe(
      'Listing your Drive: 12 folders listed, 3 files, 5 Docs/Sheets found, 1 min 12 s elapsed',
    );
    expect(DRY_RUN_PACE_NOTE).toMatch(/one folder per proton-drive call.*about 1 s/);
    expect(DRY_RUN_PACE_NOTE).toContain('--max-depth');
  });

  it('spinner messages fit one row with the frame and the dots, cut at a part boundary', () => {
    const line =
      'Listing your Drive: 13 folders listed, at least 3 more to list, 20 files (3.1 MiB), 2 Docs/Sheets found, 23 s elapsed, at least 5 s left';
    expect(line).toHaveLength(136);
    expect(fitSpinnerMessage(line, 160)).toBe(line);
    expect(fitSpinnerMessage(line, 143)).toBe(line);
    // 140 columns: the message alone fits, frame and dots would wrap it.
    expect(fitSpinnerMessage(line, 140)).toBe(
      'Listing your Drive: 13 folders listed, at least 3 more to list, 20 files (3.1 MiB), 2 Docs/Sheets found, 23 s elapsed',
    );
    expect(fitSpinnerMessage(line, 80)).toBe(
      'Listing your Drive: 13 folders listed, at least 3 more to list',
    );
    for (const columns of [10, 40, 80, 100, 140]) {
      expect(fitSpinnerMessage(line, columns).length + 6).toBeLessThan(columns);
    }
    // No boundary in reach: a hard cut.
    expect(fitSpinnerMessage('Checking the official proton-drive CLI', 20)).toBe('Checking the');
    expect(fitSpinnerMessage(line, undefined)).toBe(line);
    expect(fitSpinnerMessage(line, 0)).toBe(line);
  });

  it('phase 2: i/N with exported, skipped and failed counters, ETA after two documents', () => {
    expect(
      formatPhase2Progress({ done: 1, total: 10, exported: 1, skipped: 0, failed: 0 }, 20_000),
    ).toBe('Phase 2: 1/10 documents (1 exported, 0 skipped, 0 failed), 20 s elapsed');
    // 245 s / 3 documents × 7 left = 571.7 s.
    expect(
      formatPhase2Progress({ done: 3, total: 10, exported: 2, skipped: 0, failed: 1 }, 245_000),
    ).toBe(
      'Phase 2: 3/10 documents (2 exported, 0 skipped, 1 failed), 4 min 05 s elapsed, ' +
        'about 9 min 31 s left',
    );
    expect(averageEtaMs(2, 4, 10_000)).toBe(10_000);
    expect(averageEtaMs(1, 4, 10_000)).toBeUndefined();
    expect(averageEtaMs(4, 4, 10_000)).toBeUndefined();
  });

  it('humanises bytes and rates', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1023)).toBe('1023 B');
    expect(formatBytes(1536)).toBe('1.5 KiB');
    expect(formatBytes(5 * 1024 ** 3)).toBe('5.0 GiB');
    expect(formatRate(12.4 * 1024 ** 2)).toBe('12.4 MiB/s');
  });

  it('listing: pending folders, files and bytes, and a lower-bound estimate', () => {
    const line = formatWalkProgress(
      { listCalls: 10, files: 230, docs: 2, sheets: 1, bytes: 1288490189, pendingFolders: 5 },
      40_000,
    );
    // 40 s / 10 folders × 5 pending = 20 s, at least (subfolders not known yet).
    expect(line).toBe(
      'Listing your Drive: 10 folders listed, at least 5 more to list, 230 files (1.2 GiB), ' +
        '3 Docs/Sheets found, 40 s elapsed, at least 20 s left',
    );
    expect(remainingWalkMs(1, 5, 4_000)).toBeUndefined();
    expect(remainingWalkMs(4, 0, 4_000)).toBeUndefined();
    expect(remainingWalkMs(4, undefined, 4_000)).toBeUndefined();
    expect(remainingWalkMs(4, 2, 4_000)).toBe(2_000);
  });

  it('download: share done, rate over a 30 s window, ETA; bytes and rate when the total is unknown', () => {
    const rates = new RateWindow(30_000);
    rates.add(0, 0);
    expect(rates.bytesPerSecond()).toBeUndefined();
    rates.add(10_000, 10 * 1024 ** 2);
    expect(rates.bytesPerSecond()).toBe(1024 ** 2);
    rates.add(40_000, 70 * 1024 ** 2);
    // The window keeps the sample at 10 s (the last one at or before 40 s - 30 s).
    expect(rates.bytesPerSecond()).toBe(2 * 1024 ** 2);
    rates.add(70_000, 70 * 1024 ** 2);
    expect(rates.bytesPerSecond()).toBe(0);
    expect(etaMs(100, 0)).toBeUndefined();
    expect(etaMs(0, 10)).toBeUndefined();
    expect(etaMs(1024 ** 2, 1024 ** 2)).toBe(1_000);
    expect(
      formatDownloadProgress({
        bytes: 1.2 * 1024 ** 3,
        totalBytes: 3.4 * 1024 ** 3,
        bytesPerSecond: 12 * 1024 ** 2,
      }),
    ).toBe('1.2 GiB of 3.4 GiB on disk (35 %), 12.0 MiB/s, about 3 min 07 s left');
    expect(formatDownloadProgress({ bytes: 2048, bytesPerSecond: 1024 })).toBe(
      '2.0 KiB on disk so far, 1.0 KiB/s',
    );
    // Never more on disk than the total.
    expect(formatDownloadProgress({ bytes: 5, totalBytes: 4 })).toBe('4 B of 4 B on disk (100 %)');
  });

  it('verify: files checked and bytes hashed, with the share when the total is known', () => {
    expect(formatVerifyProgress(1, 0)).toBe('Verifying: 1 file checked, 0 B hashed');
    expect(formatVerifyProgress(12, 512, 2048)).toBe(
      'Verifying: 12 files checked, 512 B of 2.0 KiB hashed (25 %)',
    );
  });

  it('tallies one outcome per document', () => {
    const result = (statuses: ('exported' | 'skipped' | 'failed')[]): DocumentExportResult => ({
      uid: 'v~l',
      kind: 'doc',
      editorUrl: null,
      outcomes: statuses.map((status) =>
        status === 'exported'
          ? { status, format: 'docx', file: '/x', bytes: 1, sha256: 'a'.repeat(64) }
          : status === 'skipped'
            ? { status, format: 'docx', reason: 'already-exported' }
            : { status, format: 'docx', error: 'x', retryable: false },
      ),
    });
    expect(documentOutcomeOf(result(['exported', 'failed']))).toBe('failed');
    expect(documentOutcomeOf(result(['skipped', 'exported']))).toBe('exported');
    expect(documentOutcomeOf(result(['skipped']))).toBe('skipped');
    const tally = new Phase2Tally();
    for (const r of [result(['exported']), result(['skipped']), result(['failed', 'exported'])]) {
      tally.record(r);
    }
    expect([tally.done, tally.exported, tally.skipped, tally.failed]).toEqual([3, 1, 1, 1]);
  });
});

describe('equivalentCommand', () => {
  it('defaults: only --out and --non-interactive', () => {
    expect(equivalentCommand(resolveConfig({ out: '/home/u/export' }))).toBe(
      'proton-drive-exporter --out /home/u/export --non-interactive',
    );
  });

  it('spells out every non-default setting, quoted for the shell', () => {
    const config = resolveConfig({
      out: "/home/u/My Export's",
      include: ['my-files', 'shared-with-me', 'trash'],
      docsFormats: ['docx', 'md'],
      sheetsFormats: ['csv'],
      pace: { minSeconds: 3, maxSeconds: 8 },
      headless: true,
      browserChannel: 'chrome',
      ephemeralProfile: true,
      onlyDocs: true,
      limit: 2,
      uid: ['v~l1', 'v~l2'],
      cliPath: '/opt/pd/proton-drive',
      allowUnverifiedCli: true,
      screenshots: false,
      logoutAfter: true,
      verbose: true,
      nonInteractive: false,
    });
    expect(equivalentCommand(config)).toBe(
      "proton-drive-exporter --out '/home/u/My Export'\\''s' --include my-files " +
        '--include shared-with-me --include trash --docs-formats docx,md --sheets-formats csv ' +
        '--pace 3-8 --headless --browser-channel chrome --ephemeral-profile --only-docs ' +
        "--limit 2 --uid 'v~l1' --uid 'v~l2' --cli-path /opt/pd/proton-drive " +
        '--allow-unverified-cli --no-screenshots --logout-after --verbose --non-interactive',
    );
  });

  it('repeats --verify-after and --fetch-digests', () => {
    expect(
      equivalentCommand(resolveConfig({ out: '/x', verifyAfter: true, fetchDigests: true })),
    ).toBe('proton-drive-exporter --out /x --verify-after --fetch-digests --non-interactive');
  });

  it('spells out the resilience flags when they differ from the defaults', () => {
    expect(
      equivalentCommand(
        resolveConfig({ out: '/x', phase1Retries: 0, editorTimeout: 600, downloadTimeout: 300 }),
      ),
    ).toBe(
      'proton-drive-exporter --out /x --phase1-retries 0 --editor-timeout 600 ' +
        '--download-timeout 300 --non-interactive',
    );
    expect(
      equivalentCommand(
        resolveConfig({ out: '/x', phase1Retries: 3, editorTimeout: 120, downloadTimeout: 120 }),
      ),
    ).toBe('proton-drive-exporter --out /x --non-interactive');
  });

  it('dry run with --max-depth, and --verify', () => {
    expect(equivalentCommand(resolveConfig({ out: '/x', dryRun: true, maxDepth: 1 }))).toBe(
      'proton-drive-exporter --out /x --dry-run --max-depth 1 --non-interactive',
    );
    expect(equivalentCommand(resolveConfig({ out: '/x', verify: true }))).toBe(
      'proton-drive-exporter --out /x --verify --non-interactive',
    );
  });

  it('--path: each path, quoted; of --include only trash is kept (the rest is ignored)', () => {
    const config = resolveConfig({
      out: '/x',
      path: ['/my-files/Tax returns/', '/my-files/A\\/B', '/devices/Laptop'],
      include: ['shared-with-me', 'trash'],
      skipDocs: true,
    });
    expect(equivalentCommand(config)).toBe(
      "proton-drive-exporter --out /x --path '/my-files/Tax returns' --path '/my-files/A\\/B' " +
        '--path /devices/Laptop --include trash --skip-docs --non-interactive',
    );
    expect(
      equivalentCommand(resolveConfig({ out: '/x', path: ['/my-files/A'], include: ['devices'] })),
    ).toBe('proton-drive-exporter --out /x --path /my-files/A --non-interactive');
  });

  it('quotes only what needs quoting', () => {
    expect(shellQuote('/plain/path-1.0')).toBe('/plain/path-1.0');
    expect(shellQuote('a b')).toBe("'a b'");
    expect(shellQuote('$(rm -rf ~)')).toBe("'$(rm -rf ~)'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });
});
