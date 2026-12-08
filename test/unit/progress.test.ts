import { describe, expect, it } from 'vitest';

import { resolveConfig } from '../../src/config.js';
import type { DocumentExportResult } from '../../src/docsExport/exporter.js';
import { equivalentCommand, shellQuote } from '../../src/tui/command.js';
import { Phase2Tally, documentOutcomeOf } from '../../src/tui/phase2.js';
import {
  DRY_RUN_PACE_NOTE,
  Throttle,
  formatElapsed,
  formatPhase2Progress,
  formatWalkProgress,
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
    expect(formatWalkProgress({ listCalls: 1, files: 3, docs: 1, sheets: 0 }, 6_000)).toBe(
      'Listing your Drive: 1 folder listed, 1 Docs/Sheets found, 6 s elapsed',
    );
    expect(formatWalkProgress({ listCalls: 12, files: 3, docs: 2, sheets: 3 }, 72_000)).toBe(
      'Listing your Drive: 12 folders listed, 5 Docs/Sheets found, 1 min 12 s elapsed',
    );
    expect(DRY_RUN_PACE_NOTE).toMatch(/one folder per proton-drive call.*about 1 s/);
    expect(DRY_RUN_PACE_NOTE).toContain('--max-depth');
  });

  it('phase 2: i/N with exported, skipped and failed counters', () => {
    expect(
      formatPhase2Progress({ done: 3, total: 10, exported: 2, skipped: 0, failed: 1 }, 245_000),
    ).toBe('Phase 2: 3/10 documents (2 exported, 0 skipped, 1 failed), 4 min 05 s elapsed');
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
