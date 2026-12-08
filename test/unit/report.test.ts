import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { RunManifestSchema } from '../../src/protonCli/manifest.js';
import type { Phase2Report } from '../../src/docsExport/run.js';
import {
  EXPORTER_MANIFEST_FILE,
  ExporterManifestReadError,
  buildExporterManifest,
  exportedAnything,
  formatBytes,
  formatPhase1Summary,
  formatPhase2Summary,
  phase2StatusOf,
  readExporterManifest,
  readQueueSource,
  unencryptedDownloadsLine,
  unencryptedFilesLine,
  withMoreQueued,
  withPhase2,
  withScopedPhase1,
  writeExporterManifest,
} from '../../src/report/index.js';
import { collectDocsQueue, readSectionManifests } from '../../src/takeout/index.js';
import { ASCII_SYMBOLS } from '../../src/tui/symbols.js';

const FIXTURE_OUT = fileURLToPath(new URL('../fixtures/takeout', import.meta.url));
const RUN_MANIFEST = RunManifestSchema.parse(
  JSON.parse(readFileSync(path.join(FIXTURE_OUT, 'manifest.json'), 'utf8')),
);

async function fixtureManifest(exitCode: number | null = 0) {
  const sectionManifests = await readSectionManifests(FIXTURE_OUT, RUN_MANIFEST);
  const docsQueue = await collectDocsQueue(sectionManifests.sections, {
    resolveKind: (target) =>
      Promise.resolve(target.remotePath.endsWith('Budget 2026') ? 'sheet' : 'doc'),
    sleep: () => Promise.resolve(),
  });
  return buildExporterManifest({
    toolVersion: '0.0.0-test',
    createdAt: new Date('2026-12-08T10:00:00.000Z'),
    cliPath: '/home/user/.local/bin/proton-drive',
    checksum: { verified: true, sha512: 'f'.repeat(128), version: '0.9.0', target: 'linux-x64' },
    version: {
      cliVersion: '0.9.0',
      sdkVersion: '0.25.0',
      raw: { cliVersion: '0.9.0', sdkVersion: '0.25.0' },
    },
    takeout: { runManifest: RUN_MANIFEST, exitCode },
    sectionManifests,
    docsQueue,
  });
}

let tmp: string | undefined;
afterEach(async () => {
  if (tmp !== undefined) await rm(tmp, { recursive: true, force: true });
  tmp = undefined;
});

describe('exporter manifest', () => {
  it('matches the snapshot', async () => {
    expect(await fixtureManifest()).toMatchSnapshot();
  });

  it('is completed-with-errors when takeout reported errors or failed', async () => {
    // The my-files fixture has one error entry.
    expect((await fixtureManifest()).phase1?.status).toBe('completed-with-errors');
    expect((await fixtureManifest(1)).phase1?.takeoutExitCode).toBe(1);
  });

  it('is written atomically as pretty JSON with mode 0600', async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'pde-report-'));
    const manifest = await fixtureManifest();
    const file = await writeExporterManifest(tmp, manifest);
    expect(file).toBe(path.join(tmp, EXPORTER_MANIFEST_FILE));
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(manifest);
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it('summarises phase 1 and the pending phase 2', async () => {
    const lines = formatPhase1Summary(await fixtureManifest(), ASCII_SYMBOLS);
    expect(lines).toEqual([
      'my-files: 2 exported, 2 Docs/Sheets queued, 1 skipped, 1 errors',
      'devices: 1 exported, 1 Docs/Sheets queued, 0 skipped, 0 errors',
      'photos: 1 exported, 0 Docs/Sheets queued, 0 skipped, 0 errors',
      '',
      'Phase 1 [x] completed with errors',
      'Docs: 2, Sheets: 1, kind unknown: 0',
      '',
      '3 Docs/Sheets queued for export through the web editor.',
    ]);
  });
});

describe('formatBytes', () => {
  it.each([
    [0, '0 B'],
    [1023, '1023 B'],
    [1536, '1.5 KiB'],
    [5 * 1024 ** 3, '5.0 GiB'],
  ])('%d -> %s', (bytes, text) => {
    expect(formatBytes(bytes)).toBe(text);
  });
});

const PHASE2: Phase2Report = {
  startedAt: '2026-12-08T10:00:00.000Z',
  finishedAt: '2026-12-08T10:05:00.000Z',
  total: 4,
  exported: [
    {
      uid: 'v~a',
      kind: 'doc',
      format: 'docx',
      file: 'my-files/Notes/Meeting notes.docx',
      bytes: 10,
      sha256: 'a'.repeat(64),
    },
  ],
  skipped: [
    { uid: 'v~b', kind: 'doc', format: 'docx', reason: 'trashed', screenshot: '_errors/v_b.png' },
    {
      uid: 'v~c',
      kind: 'sheet',
      format: 'xlsx',
      reason: 'already-exported',
      file: 'my-files/c.xlsx',
    },
  ],
  failed: [
    { uid: 'v~d', kind: 'doc', format: 'docx', attempts: 3, error: 'EditorStepError: timeout' },
  ],
  aborted: null,
  notAttempted: 0,
  blockedRequests: 2,
};

describe('phase 2 in the exporter manifest', () => {
  it('derives the status from the report', () => {
    expect(phase2StatusOf(PHASE2)).toBe('completed-with-errors');
    expect(phase2StatusOf({ ...PHASE2, failed: [] })).toBe('completed');
    expect(phase2StatusOf({ ...PHASE2, aborted: { reason: 'x' } })).toBe('aborted');
  });

  it('merges the report without touching phase 1 or the queue', async () => {
    const manifest = await fixtureManifest();
    const merged = withPhase2(manifest, 'completed-with-errors', PHASE2);
    expect(merged.phase1).toEqual(manifest.phase1);
    expect(merged.phase2).toEqual({
      ...manifest.phase2,
      status: 'completed-with-errors',
      report: PHASE2,
    });
    expect(manifest.phase2.report).toBeNull();
  });

  it('reads a written manifest back for --only-docs', async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'pde-report-'));
    const manifest = withPhase2(await fixtureManifest(), 'completed', { ...PHASE2, failed: [] });
    await writeExporterManifest(tmp, manifest);
    expect(await readExporterManifest(tmp)).toEqual(manifest);
  });

  it('accepts an M1 manifest (status not-implemented) and refuses broken ones', async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'pde-report-'));
    const m1 = await fixtureManifest();
    const legacy = { ...m1, phase2: { ...m1.phase2, status: 'not-implemented' } };
    await writeFile(path.join(tmp, EXPORTER_MANIFEST_FILE), JSON.stringify(legacy));
    expect((await readExporterManifest(tmp)).phase2.queue).toEqual(m1.phase2.queue);

    await expect(readExporterManifest(path.join(tmp, 'missing'))).rejects.toThrow(
      /--only-docs needs exporter-manifest.json/,
    );
    await writeFile(path.join(tmp, EXPORTER_MANIFEST_FILE), '{');
    await expect(readExporterManifest(tmp)).rejects.toThrow(ExporterManifestReadError);
    const badQueue = { ...m1, phase2: { queue: [{ uid: 'x' }] } };
    await writeFile(path.join(tmp, EXPORTER_MANIFEST_FILE), JSON.stringify(badQueue));
    await expect(readExporterManifest(tmp)).rejects.toThrow(/not a manifest this version/);
  });

  it('summarises phase 2 without names, IDs or paths unless verbose', () => {
    const lines = formatPhase2Summary(PHASE2, ASCII_SYMBOLS);
    expect(lines).toEqual([
      'Phase 2 [x] completed with errors (4 Docs/Sheets in the queue)',
      'Exported: 1',
      'Skipped: 2',
      '  - 1 in the trash',
      '  - 1 already exported (resumed)',
      'Failed: 1',
      'Error screenshots (may show document content): 1 in _errors/',
    ]);
    expect(lines.join('\n')).not.toMatch(/v~|Meeting|my-files/);
    const verbose = formatPhase2Summary(PHASE2, ASCII_SYMBOLS, true).join('\n');
    expect(verbose).toContain('[ok] my-files/Notes/Meeting notes.docx');
    expect(verbose).toContain('[x] v~d docx EditorStepError: timeout');
  });

  it('counts re-exports of documents that changed in Proton', () => {
    const [first] = PHASE2.exported;
    if (first === undefined) throw new Error('fixture without an export');
    const lines = formatPhase2Summary(
      {
        ...PHASE2,
        exported: [{ ...first, file: 'x-1.docx', previousFile: 'x.docx' }, first],
      },
      ASCII_SYMBOLS,
    );
    expect(lines.slice(1, 3)).toEqual([
      'Exported: 2',
      '  - 1 re-exported (changed in Proton; the earlier file is kept beside it)',
    ]);
  });

  it('says when phase 2 stopped early', () => {
    const lines = formatPhase2Summary(
      {
        ...PHASE2,
        failed: [],
        aborted: { reason: 'The browser is not logged in.' },
        notAttempted: 3,
      },
      ASCII_SYMBOLS,
    );
    expect(lines[0]).toBe('Phase 2 [x] stopped early (4 Docs/Sheets in the queue)');
    expect(lines).toContain('[!] The browser is not logged in.');
    expect(lines).toContain('[!] 3 Docs/Sheets were not attempted; run again to resume.');
  });
});

describe('manifests without phase 1', () => {
  const doc = (uid: string) => ({
    uid,
    volumeId: uid.split('~')[0] ?? '',
    linkId: uid.split('~')[1] ?? '',
    sectionPath: 'shared-with-me',
    relativePath: `Team/Team/${uid}`,
    originalName: uid,
    kind: 'doc' as const,
  });

  it('phase1 and cli are null when takeout did not run; the summary says so', () => {
    const manifest = buildExporterManifest({
      toolVersion: '0.0.0-test',
      createdAt: new Date('2026-12-08T10:00:00.000Z'),
      cliPath: null,
      checksum: null,
      version: null,
      takeout: null,
      sectionManifests: null,
      docsQueue: { queue: [doc('v~a')], invalid: [] },
    });
    expect(manifest).toMatchObject({ cli: null, phase1: null, sharedWithMe: null, trash: null });
    expect(formatPhase1Summary(manifest, ASCII_SYMBOLS)[0]).toBe('Phase 1 (takeout) was not run.');
  });

  it('a scoped run (--path) records the scope and fills phase 1 from its own downloads', () => {
    const base = buildExporterManifest({
      toolVersion: '0.0.0-test',
      createdAt: new Date('2026-12-08T10:00:00.000Z'),
      cliPath: '/bin/pd',
      checksum: null,
      version: { cliVersion: '0.9.0', sdkVersion: '0.22.2', raw: 'x' },
      takeout: null,
      sectionManifests: null,
      docsQueue: { queue: [doc('v~a')], invalid: [] },
    });
    const manifest = withScopedPhase1(base, {
      scope: ['/my-files/Taxes', '/devices/Laptop/Docs'],
      startedAt: new Date('2026-12-08T10:00:00.000Z'),
      finishedAt: new Date('2026-12-08T10:05:00.000Z'),
      version: { cliVersion: '0.9.0', sdkVersion: '0.22.2', raw: 'x' },
      complete: true,
      sections: [
        { section: 'my-files', items: 4, docsAndSheets: 1, errors: 0 },
        { section: 'devices', items: 2, docsAndSheets: 0, errors: 0 },
      ],
    });
    expect(manifest.exporterManifestVersion).toBe(1);
    expect(Object.keys(manifest).slice(0, 5)).toEqual([
      'exporterManifestVersion',
      'tool',
      'createdAt',
      'scope',
      'cli',
    ]);
    expect(manifest.scope).toEqual(['/my-files/Taxes', '/devices/Laptop/Docs']);
    expect(manifest.phase1).toMatchObject({
      status: 'completed',
      takeoutExitCode: null,
      cliVersion: '0.9.0',
      included: ['my-files', 'devices'],
      totals: { items: 6, docsAndSheets: 1, otherSkipped: 0, errors: 0 },
    });
    expect(manifest.phase2).toEqual(base.phase2);
    const lines = formatPhase1Summary(manifest, ASCII_SYMBOLS);
    expect(lines[0]).toBe('Scope: /my-files/Taxes, /devices/Laptop/Docs');
    expect(lines.join('\n')).not.toContain('takeout exited');
    expect(exportedAnything(manifest)).toBe(true);

    const failed = withScopedPhase1(base, {
      scope: ['/my-files/Taxes'],
      startedAt: new Date(),
      finishedAt: new Date(),
      version: null,
      complete: false,
      sections: [],
    });
    expect(failed.phase1).toMatchObject({ status: 'completed-with-errors', cliVersion: 'unknown' });
    // Without --path there is no scope field at all.
    expect(base).not.toHaveProperty('scope');
  });

  it('withMoreQueued appends shared Docs/Sheets once and recounts', async () => {
    const manifest = await fixtureManifest();
    const more = withMoreQueued(manifest, [doc('v~a'), doc('v~a'), manifest.phase2.queue[0]!]);
    expect(more.phase2.queued).toBe(manifest.phase2.queued + 1);
    expect(more.phase2.docs).toBe(manifest.phase2.docs + 1);
    expect(more.phase1).toEqual(manifest.phase1);
  });

  it('readQueueSource prefers exporter-manifest.json, falls back to dry-run.json', async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'pde-queue-'));
    await expect(readQueueSource(tmp, 't', new Date())).rejects.toThrow(
      /needs exporter-manifest.json or dry-run.json/,
    );
    await writeFile(
      path.join(tmp, 'dry-run.json'),
      JSON.stringify({ dryRunVersion: 1, queue: [doc('v~a')] }),
    );
    const fromDryRun = await readQueueSource(tmp, 't', new Date('2026-12-08T10:00:00.000Z'));
    expect(fromDryRun.source).toBe('dry-run.json');
    expect(fromDryRun.manifest.phase2.queue).toEqual([doc('v~a')]);
    expect(fromDryRun.manifest.phase1).toBeNull();

    await writeExporterManifest(tmp, await fixtureManifest());
    expect((await readQueueSource(tmp, 't', new Date())).source).toBe(EXPORTER_MANIFEST_FILE);

    await writeFile(path.join(tmp, EXPORTER_MANIFEST_FILE), '{');
    await expect(readQueueSource(tmp, 't', new Date())).rejects.toThrow(ExporterManifestReadError);
  });

  it('refuses a dry-run.json it does not understand', async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'pde-queue-'));
    await writeFile(path.join(tmp, 'dry-run.json'), JSON.stringify({ dryRunVersion: 2 }));
    await expect(readQueueSource(tmp, 't', new Date())).rejects.toThrow(/not a dry run/);
  });
});

describe('unencrypted notices', () => {
  it('name the output folder', () => {
    expect(unencryptedDownloadsLine('/data/export')).toBe(
      'Downloads are written unencrypted to /data/export.',
    );
    expect(unencryptedFilesLine('/data/export')).toBe(
      'Files are unencrypted at /data/export; keep them on an encrypted disk.',
    );
  });

  it('exportedAnything: takeout items, shared downloads or phase 2 exports', async () => {
    const manifest = await fixtureManifest();
    expect(manifest.phase1?.totals.items).toBeGreaterThan(0);
    expect(exportedAnything(manifest)).toBe(true);
    const empty = { ...manifest, phase1: null };
    expect(exportedAnything(empty)).toBe(false);
    const report = {
      startedAt: '',
      finishedAt: '',
      total: 1,
      exported: [],
      skipped: [],
      failed: [],
      aborted: null,
      notAttempted: 0,
      blockedRequests: 0,
    };
    expect(exportedAnything(withPhase2(empty, 'completed', report))).toBe(false);
    const one = {
      uid: 'u',
      kind: 'doc' as const,
      format: 'docx' as const,
      file: 'a.docx',
      bytes: 1,
      sha256: 'a',
    };
    expect(exportedAnything(withPhase2(empty, 'completed', { ...report, exported: [one] }))).toBe(
      true,
    );
  });
});
