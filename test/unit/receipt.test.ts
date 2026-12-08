import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { Phase2Report } from '../../src/docsExport/run.js';
import { DOCS_SKIP_REASON } from '../../src/protonCli/manifest.js';
import {
  buildExporterManifest,
  withPhase2,
  withScopedPhase1,
  type ExporterManifest,
} from '../../src/report/exporterManifest.js';
import {
  RECEIPT_FILE,
  collectPhase1Issues,
  mdCode,
  renderReceipt,
  writeReceipt,
} from '../../src/report/receipt.js';
import type { VerifyReport } from '../../src/report/verify.js';
import type { QueuedDocument } from '../../src/takeout/docsQueue.js';

function queued(linkId: string, relativePath: string, kind: 'doc' | 'sheet'): QueuedDocument {
  return {
    uid: `vol~${linkId}`,
    volumeId: 'vol',
    linkId,
    sectionPath: 'my-files',
    relativePath,
    originalName: path.posix.basename(relativePath),
    kind,
    modifiedAt: '2026-12-01T10:00:00.000Z',
  };
}

const QUEUE = [
  queued('a', 'Projects/Plan', 'doc'),
  queued('b', 'Projects/Budget', 'sheet'),
  queued('c', 'Old/Trashed note', 'doc'),
  queued('d', 'Notes/Broken | pipe', 'doc'),
  queued('e', 'Notes/Later', 'doc'),
];

const REPORT: Phase2Report = {
  startedAt: '2026-12-08T10:10:00.000Z',
  finishedAt: '2026-12-08T10:20:00.000Z',
  total: 5,
  exported: [
    {
      uid: 'vol~a',
      kind: 'doc',
      format: 'docx',
      file: 'my-files/Projects/Plan-1.docx',
      bytes: 10,
      sha256: 'a'.repeat(64),
      previousFile: 'my-files/Projects/Plan.docx',
    },
    {
      uid: 'vol~d',
      kind: 'doc',
      format: 'docx',
      file: 'my-files/Notes/Broken | pipe.docx',
      bytes: 11,
      sha256: 'b'.repeat(64),
    },
  ],
  skipped: [
    {
      uid: 'vol~b',
      kind: 'sheet',
      format: 'xlsx',
      reason: 'already-exported',
      file: 'my-files/Projects/Budget.xlsx',
    },
    { uid: 'vol~c', kind: 'doc', format: null, reason: 'trashed', screenshot: '_errors/c.png' },
  ],
  failed: [
    {
      uid: 'vol~x',
      kind: 'doc',
      format: 'docx',
      attempts: 3,
      error: 'EditorStepError: no download within 120 s\n(timeout)',
    },
  ],
  aborted: null,
  notAttempted: 1,
  blockedRequests: 0,
};

const VERIFY: VerifyReport = {
  verifyVersion: 1,
  startedAt: '2026-12-08T10:21:00.000Z',
  finishedAt: '2026-12-08T10:22:00.000Z',
  phase2: { ok: 2, mismatch: 0, missing: 1 },
  phase1: {
    ok: 40,
    mismatch: 0,
    missing: 0,
    sizeChecked: 40,
    unknownManifests: 0,
    digest: { ok: 38, mismatch: 0, missing: 0 },
    existenceOnly: 2,
    revisionChanged: 0,
    digestsFetchable: 0,
  },
  problems: [
    { phase: 2, status: 'missing', file: 'my-files/Projects/Gone.docx', detail: 'file not found' },
  ],
};

function manifest(): ExporterManifest {
  const base = buildExporterManifest({
    toolVersion: '0.1.0',
    createdAt: new Date('2026-12-08T10:00:00.000Z'),
    cliPath: '/usr/local/bin/proton-drive',
    checksum: { verified: true, sha512: 'f'.repeat(128), version: '0.9.0', target: 'linux-x64' },
    version: { cliVersion: '0.9.0', sdkVersion: '0.22.2', raw: null },
    takeout: null,
    sectionManifests: null,
    docsQueue: { queue: QUEUE, invalid: [] },
  });
  const scoped = withScopedPhase1(base, {
    scope: ['/my-files/Projects', '/my-files/Notes'],
    startedAt: new Date('2026-12-08T10:00:00.000Z'),
    finishedAt: new Date('2026-12-08T10:09:00.000Z'),
    version: { cliVersion: '0.9.0', sdkVersion: '0.22.2', raw: null },
    complete: false,
    sections: [{ section: 'my-files', items: 40, docsAndSheets: 5, errors: 1 }],
    sizeCheck: { checked: 40, mismatch: 0, missing: 0 },
  });
  return {
    ...withPhase2(scoped, 'completed-with-errors', REPORT),
    trash: {
      sections: [
        { remotePath: '/trash', file: 'trash/inventory.json', items: 3, listingError: false },
        {
          remotePath: '/photos-trash',
          file: 'photos-trash/inventory.json',
          items: 0,
          listingError: true,
        },
      ],
      items: 3,
    },
  };
}

let tmp: string | undefined;
afterEach(async () => {
  if (tmp !== undefined) await rm(tmp, { recursive: true, force: true });
  tmp = undefined;
});

describe('receipt (report.md)', () => {
  it('matches the snapshot: counts, every path with its reason, verification, limitations', () => {
    const text = renderReceipt({
      generatedAt: new Date('2026-12-08T10:23:00.000Z'),
      toolVersion: '0.1.0',
      outDir: '/home/me/proton-drive-export',
      manifest: manifest(),
      phase1Issues: [
        { section: 'my-files', kind: 'error', path: 'Projects/big.iso', detail: 'Network error' },
        { section: 'my-files', kind: 'skipped', path: 'Projects/odd', detail: 'Not a file.' },
      ],
      verify: VERIFY,
      command: 'proton-drive-exporter --out /home/me/proton-drive-export --non-interactive',
    });
    expect(text).toMatchSnapshot();
  });

  it('without a manifest or a verification it still explains the limits and next steps', () => {
    const text = renderReceipt({
      generatedAt: new Date('2026-12-08T10:23:00.000Z'),
      toolVersion: '0.1.0',
      outDir: '/out',
      manifest: null,
      phase1Issues: [],
    });
    expect(text).toContain('No exporter-manifest.json in the output folder');
    expect(text).toContain('Not verified in this run.');
    expect(text).toContain('## Limitations');
    expect(text).toContain('footnotes, page breaks');
    expect(text).toContain('`--logout-after`');
    expect(text).not.toContain('Run the same command again (');
  });

  it('a phase 2 that has not run yet says so', () => {
    const pending = buildExporterManifest({
      toolVersion: '0.1.0',
      createdAt: new Date('2026-12-08T10:00:00.000Z'),
      cliPath: null,
      checksum: null,
      version: null,
      takeout: null,
      sectionManifests: null,
      docsQueue: { queue: QUEUE, invalid: [] },
    });
    const text = renderReceipt({
      generatedAt: new Date('2026-12-08T10:23:00.000Z'),
      toolVersion: '0.1.0',
      outDir: '/out',
      manifest: pending,
      phase1Issues: [],
    });
    expect(text).toContain('Status: not run yet; 5 Docs/Sheets queued.');
    expect(text).toContain('`--only-docs`');
  });

  it('mdCode fences any text, also text with backticks', () => {
    expect(mdCode('a b')).toBe('`a b`');
    expect(mdCode('a`b')).toBe('`` a`b ``');
    expect(mdCode('line\nbreak')).toBe('`line break`');
  });

  it('collects phase 1 errors and non-Docs skipped items from the section manifests', async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'pde-receipt-'));
    await mkdir(path.join(tmp, 'my-files'));
    await writeFile(
      path.join(tmp, 'my-files', 'manifest.json'),
      JSON.stringify({
        items: [],
        skippedItems: [
          { path: 'Doc', uid: 'v~1', originalName: 'Doc', reason: DOCS_SKIP_REASON },
          { path: 'odd', uid: 'v~2', originalName: 'odd', reason: 'Not supported.' },
        ],
        errors: [
          { path: 'big.iso', error: 'Network error' },
          { uid: 'v~3', error: { code: 5 } },
        ],
      }),
    );
    const issues = await collectPhase1Issues(tmp, manifest());
    expect(issues).toEqual([
      { section: 'my-files', kind: 'error', path: 'big.iso', detail: 'Network error' },
      { section: 'my-files', kind: 'error', path: 'v~3', detail: '{"code":5}' },
      { section: 'my-files', kind: 'skipped', path: 'odd', detail: 'Not supported.' },
    ]);

    const file = await writeReceipt({
      generatedAt: new Date('2026-12-08T10:23:00.000Z'),
      toolVersion: '0.1.0',
      outDir: tmp,
      manifest: manifest(),
    });
    expect(file).toBe(path.join(tmp, RECEIPT_FILE));
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readFile(file, 'utf8')).toContain('`my-files/big.iso`: Network error');
  });

  it('a section manifest that cannot be read is listed as an error', async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'pde-receipt-'));
    const issues = await collectPhase1Issues(tmp, manifest());
    expect(issues).toEqual([
      {
        section: 'my-files',
        kind: 'error',
        path: 'manifest.json',
        detail: 'the manifest my-files/manifest.json could not be read (ENOENT)',
      },
    ]);
  });
});
