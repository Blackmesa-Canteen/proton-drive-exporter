import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { formatVerifySummary } from '../../src/report/summary.js';
import { verifyExport, verifyPassed } from '../../src/report/verify.js';
import { ASCII_SYMBOLS } from '../../src/tui/symbols.js';

const FIXTURE_OUT = fileURLToPath(new URL('../fixtures/takeout', import.meta.url));

const temps: string[] = [];
afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

async function write(out: string, rel: string, content: string): Promise<void> {
  await mkdir(path.dirname(path.join(out, rel)), { recursive: true });
  await writeFile(path.join(out, rel), content);
}

function sidecar(rel: string, content: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    exporterSidecarVersion: 1,
    uid: 'v~l',
    volumeId: 'v',
    linkId: 'l',
    kind: 'doc',
    format: 'docx',
    sectionPath: 'my-files',
    relativePath: rel,
    bytes: Buffer.byteLength(content),
    sha256: sha(content),
    exportedAt: '2026-12-08T10:00:00.000Z',
    editorUrl: 'https://docs.proton.me/doc?type=doc&mode=open&volumeId=v&linkId=l',
    toolVersion: '0.0.0-test',
    ...extra,
  });
}

/** Takeout per-file manifest in the upstream cli/v0.9.0 shape (exportNode.ts). */
function nodeManifest(fileName: string) {
  return JSON.stringify({
    originalName: fileName,
    uid: 'v~f',
    keyAuthor: { email: 'a@example.com', verified: true },
    nameAuthor: { email: 'a@example.com', verified: true },
    mediaType: 'application/pdf',
    latestRevision: {
      uid: 'v~r',
      contentAuthor: { email: 'a@example.com', verified: true },
      extendedAttributes: {},
      creationTime: '2026-01-01T00:00:00.000Z',
      path: `./${fileName}`,
    },
  });
}

async function exportDir(): Promise<string> {
  const out = await mkdtemp(path.join(os.tmpdir(), 'pde-verify-'));
  temps.push(out);
  // Phase 2: one intact, one changed, one missing export.
  await write(out, 'my-files/Notes/Meeting notes.docx', 'docx bytes');
  await write(
    out,
    'my-files/Notes/Meeting notes.docx.manifest.json',
    sidecar('Notes/Meeting notes', 'docx bytes'),
  );
  await write(out, 'my-files/Budget.xlsx', 'changed');
  await write(out, 'my-files/Budget.xlsx.manifest.json', sidecar('Budget', 'xlsx bytes'));
  await write(out, 'my-files/Gone.docx.manifest.json', sidecar('Gone', 'gone'));
  // Phase 1: takeout per-file manifests (upstream shape: no size) and files.
  await write(out, 'my-files/Taxes/return.pdf', 'pdf');
  await write(out, 'my-files/Taxes/return.pdf.manifest.json', nodeManifest('return.pdf'));
  await write(out, 'my-files/lost.pdf.manifest.json', nodeManifest('lost.pdf'));
  await write(out, 'my-files/odd.bin', 'x');
  await write(out, 'my-files/odd.bin.manifest.json', '{"something":"else"}');
  // Error screenshots are not checked.
  await write(out, '_errors/x.png.manifest.json', '{"broken":true}');
  return out;
}

describe('verifyExport', () => {
  it('reports ok, mismatch and missing for phase 2, and existence for phase 1', async () => {
    const out = await exportDir();
    const report = await verifyExport(out, { now: () => new Date('2026-12-08T10:00:00Z') });
    expect(report.phase2).toEqual({ ok: 1, mismatch: 1, missing: 1 });
    expect(report.phase1).toEqual({
      ok: 2,
      mismatch: 0,
      missing: 1,
      sizeChecked: 0,
      unknownManifests: 1,
      digest: { ok: 0, mismatch: 0, missing: 0 },
      existenceOnly: 2,
      revisionChanged: 0,
      digestsFetchable: 0,
    });
    expect(report.problems).toEqual([
      {
        phase: 2,
        status: 'mismatch',
        file: 'my-files/Budget.xlsx',
        detail: 'size 7 bytes, expected 10',
      },
      { phase: 2, status: 'missing', file: 'my-files/Gone.docx', detail: 'file not found' },
      { phase: 1, status: 'missing', file: 'my-files/lost.pdf', detail: 'file not found' },
    ]);
    expect(verifyPassed(report)).toBe(false);
  });

  it('detects same-size content changes by SHA-256', async () => {
    const out = await mkdtemp(path.join(os.tmpdir(), 'pde-verify-'));
    temps.push(out);
    await write(out, 'my-files/A.docx', 'bbbb');
    await write(out, 'my-files/A.docx.manifest.json', sidecar('A', 'aaaa'));
    const report = await verifyExport(out);
    expect(report.problems).toEqual([
      { phase: 2, status: 'mismatch', file: 'my-files/A.docx', detail: 'SHA-256 differs' },
    ]);
  });

  it('checks section manifest items and exports listed in exporter-manifest.json', async () => {
    const out = await mkdtemp(path.join(os.tmpdir(), 'pde-verify-'));
    temps.push(out);
    await cp(FIXTURE_OUT, out, { recursive: true });
    // The fixture's my-files items: Taxes/2025/return.pdf (present) and Photos of whiteboard.png.
    await write(out, 'my-files/Taxes/2025/return.pdf', 'pdf');
    await write(
      out,
      'exporter-manifest.json',
      JSON.stringify({
        phase2: {
          report: {
            exported: [{ file: 'my-files/Lost.docx', bytes: 1, sha256: 'a'.repeat(64) }],
          },
        },
      }),
    );
    const report = await verifyExport(out);
    const missing = report.problems.map((p) => [p.phase, p.status, p.file]);
    expect(missing).toContainEqual([1, 'missing', 'my-files/Photos of whiteboard.png']);
    expect(missing).toContainEqual([2, 'missing', 'my-files/Lost.docx']);
    expect(missing).not.toContainEqual([1, 'missing', 'my-files/Taxes/2025/return.pdf']);
  });

  it('a revision path that escapes the output folder is a mismatch, never read', async () => {
    const out = await mkdtemp(path.join(os.tmpdir(), 'pde-verify-'));
    temps.push(out);
    await write(
      out,
      'my-files/x.manifest.json',
      JSON.stringify({
        originalName: null,
        uid: 'v~f',
        latestRevision: { path: '../../../etc/passwd' },
      }),
    );
    const report = await verifyExport(out);
    expect(report.problems[0]).toMatchObject({ phase: 1, status: 'mismatch' });
  });

  it('passes on an intact export and says that phase 1 is existence-only', async () => {
    const out = await exportDir();
    await unlink(path.join(out, 'my-files/Gone.docx.manifest.json'));
    await unlink(path.join(out, 'my-files/lost.pdf.manifest.json'));
    await write(out, 'my-files/Budget.xlsx', 'xlsx bytes');
    const report = await verifyExport(out);
    expect(verifyPassed(report)).toBe(true);
    const lines = formatVerifySummary(report, ASCII_SYMBOLS);
    expect(lines[0]).toBe(
      'Docs/Sheets (phase 2): 2 ok, 0 mismatch, 0 missing (size and SHA-256 against each .manifest.json)',
    );
    expect(lines.join('\n')).toContain(
      "Existence only for 2: takeout's manifests record no size or checksum.",
    );
    expect(lines[1]).toContain("cannot be compared with Proton's copy");
    expect(lines.join('\n')).toContain('1 .manifest.json files had an unknown shape');
    expect(lines.at(-1)).toBe('[ok] Everything checked is present and intact.');
  });

  it('prints affected paths only with --verbose', async () => {
    const report = await verifyExport(await exportDir());
    expect(formatVerifySummary(report, ASCII_SYMBOLS).join('\n')).not.toContain('Budget');
    expect(formatVerifySummary(report, ASCII_SYMBOLS, true)).toContain(
      '  [x] mismatch: my-files/Budget.xlsx (size 7 bytes, expected 10)',
    );
  });

  it('an empty folder is not a passing export', async () => {
    const out = await mkdtemp(path.join(os.tmpdir(), 'pde-verify-'));
    temps.push(out);
    const report = await verifyExport(out);
    expect(report.problems).toEqual([]);
    expect(verifyPassed(report)).toBe(false);
    expect(formatVerifySummary(report, ASCII_SYMBOLS).at(-1)).toBe(
      '[x] Nothing was checked: no export manifests found in the output folder.',
    );
  });

  it('throws ENOENT for a missing output folder', async () => {
    await expect(verifyExport('/nonexistent/pde-verify')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
