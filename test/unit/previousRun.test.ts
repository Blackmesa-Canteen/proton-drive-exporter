import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  PreviousRunSchema,
  formatPreviousRun,
  formatTimestamp,
  previousRunFinishedAt,
  previousRunLine,
  previousRunRemaining,
  readPreviousRun,
  type PreviousRun,
} from '../../src/report/previousRun.js';
import { ASCII_SYMBOLS } from '../../src/tui/symbols.js';

function run(extra: Record<string, unknown> = {}): PreviousRun {
  return PreviousRunSchema.parse({
    exporterManifestVersion: 1,
    createdAt: '2026-12-07T09:00:00.000Z',
    phase1: {
      status: 'completed',
      finishedAt: '2026-12-07T09:30:00.000Z',
      included: ['my-files', 'devices', 'photos'],
      totals: { items: 1200, docsAndSheets: 12, otherSkipped: 1, errors: 0 },
    },
    sharedWithMe: null,
    trash: null,
    phase2: {
      status: 'aborted',
      queued: 12,
      report: {
        finishedAt: '2026-12-07T10:05:00.000Z',
        exported: [{}, {}, {}, {}, {}],
        skipped: [{}],
        failed: [{ uid: 'v~1' }, { uid: 'v~1' }],
        notAttempted: 5,
      },
    },
    ...extra,
  });
}

let tmp: string | undefined;
afterEach(async () => {
  if (tmp !== undefined) await rm(tmp, { recursive: true, force: true });
  tmp = undefined;
});

describe('previous run summary', () => {
  it('formats the panel: finish time, sections, both phases, what remains', () => {
    expect(formatPreviousRun(run(), ASCII_SYMBOLS)).toEqual([
      'Finished       2026-12-07 10:05 UTC',
      'Sections       my-files, devices, photos',
      'Phase 1        [ok] completed: 1200 files, 12 Docs/Sheets queued, 1 skipped, 0 errors',
      'Phase 2        [!] stopped early: 5 exported, 1 skipped, 2 failed, 5 not attempted',
      '',
      '6 Docs/Sheets remain. Continuing skips everything already exported.',
    ]);
  });

  it('shows the scope of a --path run and a phase 2 that has not run', () => {
    const lines = formatPreviousRun(
      run({
        scope: ['/my-files/A', '/devices/Laptop'],
        phase1: {
          status: 'completed-with-errors',
          finishedAt: '2026-12-07T09:30:00.000Z',
          included: ['my-files', 'devices'],
          totals: { items: 3, docsAndSheets: 2, otherSkipped: 0, errors: 1 },
        },
        trash: { items: 4 },
        phase2: { status: 'pending', queued: 2, report: null },
      }),
      ASCII_SYMBOLS,
    );
    expect(lines).toEqual([
      'Finished       2026-12-07 09:30 UTC',
      'Scope          /my-files/A, /devices/Laptop',
      'Phase 1        [x] completed with errors: 3 files, 2 Docs/Sheets queued, 0 skipped, 1 errors',
      'Also           trash inventory (4 items)',
      'Phase 2        [ ] not run yet: 2 Docs/Sheets queued',
      '',
      '2 Docs/Sheets remain. Continuing skips everything already exported.',
    ]);
  });

  it('an --only-docs run without phase 1, completed', () => {
    const lines = formatPreviousRun(
      run({
        phase1: null,
        phase2: {
          status: 'completed',
          queued: 1,
          report: {
            finishedAt: '2026-12-07T11:00:00.000Z',
            exported: [{}],
            skipped: [],
            failed: [],
            notAttempted: 0,
          },
        },
      }),
      ASCII_SYMBOLS,
    );
    expect(lines).toContain('Phase 1        not run');
    expect(lines).toContain(
      'Phase 2        [ok] completed: 1 exported, 0 skipped, 0 failed, 0 not attempted',
    );
    expect(lines.at(-1)).toBe(
      'Continuing skips everything already exported and checks for what is new or changed.',
    );
  });

  it('finish time: the latest time recorded; remaining counts a failed document once', () => {
    expect(previousRunFinishedAt(run())).toBe('2026-12-07T10:05:00.000Z');
    const interrupted = run({
      phase2: {
        status: 'in-progress',
        queued: 12,
        report: { finishedAt: '', exported: [], skipped: [], failed: [], notAttempted: 12 },
      },
    });
    expect(previousRunFinishedAt(interrupted)).toBe('2026-12-07T09:30:00.000Z');
    expect(previousRunRemaining(run())).toBe(6);
    expect(formatTimestamp('not a date')).toBe('not a date');
  });

  it('one line for non-interactive runs', () => {
    expect(previousRunLine(run())).toBe(
      'Previous run found (finished 2026-12-07 10:05 UTC; phase 2: 5 exported, 2 failed, 5 not ' +
        'attempted): continuing, already exported files are skipped.',
    );
  });

  it('reads the manifest: null when absent, unreadable when broken', async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'pde-previous-'));
    expect(await readPreviousRun(tmp)).toBeNull();
    expect(await readPreviousRun(path.join(tmp, 'missing'))).toBeNull();
    await writeFile(path.join(tmp, 'exporter-manifest.json'), '{oops');
    expect(await readPreviousRun(tmp)).toBe('unreadable');
    await writeFile(path.join(tmp, 'exporter-manifest.json'), JSON.stringify(run()));
    expect(await readPreviousRun(tmp)).toMatchObject({ phase2: { status: 'aborted' } });
  });
});
