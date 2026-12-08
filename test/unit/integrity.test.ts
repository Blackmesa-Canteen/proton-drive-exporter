import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { RunProtonCli } from '../../src/preflight/probes.js';
import { createSessionRunner, type CliShell } from '../../src/protonCli/session.js';
import { parseStreamedJsonArray } from '../../src/protonCli/spawn.js';
import {
  VERIFY_EXPLANATION,
  estimateHashMs,
  sha1File,
  verifyOfferDecision,
  verifyOfferQuestion,
} from '../../src/report/integrity.js';
import { formatSizeCheckLine, formatVerifySummary } from '../../src/report/summary.js';
import {
  needsDigestFetch,
  planVerification,
  verifyExport,
  verifyPassed,
} from '../../src/report/verify.js';
import { digestRemotePath, fetchDigests, planDigestFetch } from '../../src/takeout/fetchDigests.js';
import { claimedContent, normaliseSha1 } from '../../src/takeout/listing.js';
import {
  checkScopeSizes,
  createCliNodeResolver,
  downloadScope,
  enumerateScope,
  mergeSectionManifest,
  scopeComplete,
  writeScopedManifests,
} from '../../src/takeout/scoped.js';
import { checkSharedSizes, type SharedEnumeration } from '../../src/takeout/sharedWithMe.js';
import { checkDownloadedSizes } from '../../src/takeout/sizeCheck.js';
import { ASCII_SYMBOLS } from '../../src/tui/symbols.js';
import { DownloadMeter, measureFiles, measureTree } from '../../src/util/diskUsage.js';

const REAL = fileURLToPath(new URL('../fixtures/real', import.meta.url));
const real = (file: string) => readFileSync(path.join(REAL, file), 'utf8');

type Node = Record<string, unknown> & {
  uid: string;
  name: { value: string };
  activeRevision?: Record<string, unknown> & { claimedSize?: number };
};

/** Real (redacted) listings of /my-files/pde-test, see test/fixtures/real/README.md. */
const PDE_TEST = parseStreamedJsonArray(real('filesystem-list-pde-test.stdout.txt')) as Node[];
const OFFICE = parseStreamedJsonArray(real('filesystem-list-pde-test-office.stdout.txt')) as Node[];
const PDE_TEST_INFO = JSON.parse(real('filesystem-info-pde-test.json')) as unknown;

const sha1 = (data: Buffer | string) => createHash('sha1').update(data).digest('hex');

/** Deterministic content of `size` bytes for a file name. */
function contentFor(name: string, size: number): Buffer {
  const seed = Buffer.from(`${name}:`);
  const out = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) out[i] = seed[i % seed.length] as number;
  return out;
}

/**
 * The real file nodes with `claimedDigests.sha1` (redacted in the recording) set to the SHA-1 of
 * `contentFor(name, claimedSize)`: a fixture whose declared digests can be checked on disk.
 */
function withDigests(nodes: readonly Node[]): Node[] {
  return nodes.map((node) => {
    const revision = node.activeRevision;
    if (revision?.claimedSize === undefined) return node;
    const digest = sha1(contentFor(node.name.value, revision.claimedSize));
    return {
      ...node,
      activeRevision: {
        ...revision,
        claimedDigests: { sha1: digest, sha1Verified: false },
      },
    };
  });
}

const PDE = withDigests(PDE_TEST);
const OFF = withDigests(OFFICE);
const byName = (nodes: readonly Node[], name: string) =>
  nodes.find((node) => node.name.value === name) as Node;

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'pde-integrity-'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const noSleep = () => Promise.resolve();

async function enumeratePdeTest(paths: string[]) {
  const office = byName(PDE, 'office');
  const tree: Record<string, unknown[]> = {
    '/my-files/pde-test/office': OFF,
    [`/my-files/pde-test/${office.uid}`]: OFF,
  };
  return enumerateScope(paths, {
    list: (remotePath) => Promise.resolve(tree[remotePath] ?? []),
    resolveNode: (remotePath) => {
      if (remotePath === '/my-files/pde-test') return Promise.resolve(PDE_TEST_INFO as never);
      const name = remotePath.slice('/my-files/pde-test/'.length);
      return Promise.resolve((byName(PDE, name) as never) ?? null);
    },
    sleep: noSleep,
  });
}

/** Stub `filesystem download`: writes `<local>/<name>` (and the office children) as told. */
function downloader(write: (name: string) => Buffer | null): RunProtonCli & { argvs: string[][] } {
  const argvs: string[][] = [];
  const run: RunProtonCli = async (_binary, argv) => {
    argvs.push([...argv]);
    const local = argv[7] as string;
    const name = (argv[6] as string).split('/').at(-1) as string;
    if (name === 'office') {
      await mkdir(path.join(local, 'office'), { recursive: true });
      for (const node of OFF) {
        const data = write(node.name.value);
        if (data !== null) await writeFile(path.join(local, 'office', node.name.value), data);
      }
    } else {
      const data = write(name);
      if (data !== null) await writeFile(path.join(local, name), data);
    }
    return { code: 0, signal: null, stdout: '' };
  };
  return Object.assign(run, { argvs });
}

const declared = (name: string) => {
  const node = byName([...PDE, ...OFF], name);
  return contentFor(name, node.activeRevision?.claimedSize ?? 0);
};

describe('claimed digests from the listing (real file-node shape)', () => {
  it('reads activeRevision.claimedSize and claimedDigests.sha1; Docs/Sheets have none', () => {
    // The recording has the SHA-1 redacted: not a digest, so not taken.
    const readme = claimedContent(byName(PDE_TEST, 'README.txt'));
    expect(readme.claimedSha1).toBeUndefined();
    expect(readme.claimedSize).toBe(byName(PDE_TEST, 'README.txt').activeRevision?.claimedSize);
    const doc = OFFICE.find((node) => node.mediaType === 'application/vnd.proton.doc');
    expect(claimedContent(doc)).toEqual({});
    const docx = claimedContent(byName(OFF, 'export-test.docx'));
    expect(docx).toEqual({
      claimedSize: 47805,
      claimedSha1: sha1(contentFor('export-test.docx', 47805)),
      revisionUid: 'PdeTestVol000000000001~PdeTestLnk000000000011~PdeTestRev000000000002',
    });
    expect(normaliseSha1('A'.repeat(40))).toBe('a'.repeat(40));
    expect(normaliseSha1('a'.repeat(39))).toBeUndefined();
    expect(claimedContent({ activeRevision: { claimedSize: -1, uid: 'r' } })).toEqual({});
  });
});

describe('size check right after a --path download (stubbed runner)', () => {
  it('stat only: a wrong size and a missing file are phase 1 errors in the manifest', async () => {
    const result = await enumeratePdeTest([
      '/my-files/pde-test/office',
      '/my-files/pde-test/README.txt',
    ]);
    const run = downloader((name) => {
      if (name === 'export-test.xlsx') return Buffer.from('short');
      if (name === 'README.txt') return null; // the CLI "succeeded" but wrote nothing
      return declared(name);
    });
    await downloadScope('/bin/pd', tmp, result, { run });
    expect(result.targets.map((t) => t.status)).toEqual(['downloaded', 'downloaded']);
    const counts = await checkScopeSizes(tmp, result);
    expect(counts).toEqual({ checked: 3, mismatch: 1, missing: 1 });
    expect(result.sizeCheck).toEqual(counts);
    expect(scopeComplete(result)).toBe(false);
    await writeScopedManifests(tmp, result, new Date('2026-12-08T12:00:00Z'));
    const manifest = JSON.parse(
      await readFile(path.join(tmp, 'my-files', 'manifest.json'), 'utf8'),
    ) as { errors: Record<string, unknown>[]; items: Record<string, unknown>[] };
    expect(manifest.errors).toEqual([
      {
        path: 'pde-test/office/export-test.xlsx',
        uid: byName(OFF, 'export-test.xlsx').uid,
        error: 'size check: 5 bytes on disk, the uploader declared 12823',
        check: 'size',
      },
      {
        path: 'pde-test/README.txt',
        uid: byName(PDE, 'README.txt').uid,
        error: 'size check: the file is not on disk after the download',
        check: 'size',
      },
    ]);
    // The digests are recorded on the items for --verify.
    expect(manifest.items[0]).toMatchObject({
      claimedSize: 47805,
      claimedSha1: sha1(declared('export-test.docx')),
    });
    expect(formatSizeCheckLine(counts, ASCII_SYMBOLS)[0]).toContain(
      '[x] Size check: 1 of 3 downloaded files differ in size',
    );
    expect(formatSizeCheckLine({ checked: 3, mismatch: 0, missing: 0 }, ASCII_SYMBOLS)).toEqual([
      '[ok] Size check: 3 downloaded files have the size the uploader declared to Proton',
    ]);
  });

  it('ignores entries without a declared size and paths that leave the folder', async () => {
    await writeFile(path.join(tmp, 'a'), 'abc');
    const result = await checkDownloadedSizes(tmp, [
      { path: 'a', uid: 'u1', claimedSize: 3 },
      { path: 'b', uid: 'u2' },
      { path: '../etc/passwd', uid: 'u3', claimedSize: 1 },
    ]);
    expect(result).toEqual({ checked: 1, mismatch: 0, missing: 0, errors: [] });
  });

  it('shared-with-me: only items of downloaded roots are checked', async () => {
    await mkdir(path.join(tmp, 'shared-with-me', 'Team', 'Team'), { recursive: true });
    await writeFile(path.join(tmp, 'shared-with-me', 'Team', 'Team', 'a.txt'), 'abcd');
    const enumeration = {
      roots: [
        { localName: 'Team', download: { status: 'downloaded', exitCode: 0 } },
        { localName: 'Other', download: { status: 'failed', exitCode: 1 } },
      ],
      items: [
        { path: 'Team/Team/a.txt', uid: 'u1', originalName: 'a.txt', owner: null, claimedSize: 5 },
        {
          path: 'Other/Other/b.txt',
          uid: 'u2',
          originalName: 'b.txt',
          owner: null,
          claimedSize: 1,
        },
      ],
      errors: [],
    } as unknown as SharedEnumeration;
    expect(await checkSharedSizes(tmp, enumeration)).toEqual({
      checked: 1,
      mismatch: 1,
      missing: 0,
    });
    expect(enumeration.errors).toEqual([
      expect.objectContaining({ path: 'Team/Team/a.txt', check: 'size' }),
    ]);
  });
});

describe('--verify: SHA-1 against the digest declared to Proton', () => {
  async function scopedExport() {
    const result = await enumeratePdeTest([
      '/my-files/pde-test/office',
      '/my-files/pde-test/README.txt',
    ]);
    await downloadScope('/bin/pd', tmp, result, { run: downloader(declared) });
    expect(await checkScopeSizes(tmp, result)).toEqual({ checked: 3, mismatch: 0, missing: 0 });
    await writeScopedManifests(tmp, result, new Date('2026-12-08T12:00:00Z'));
  }

  it('matching files pass, with the digest counts', async () => {
    await scopedExport();
    const progress: number[] = [];
    const report = await verifyExport(tmp, { onProgress: (p) => progress.push(p.bytesHashed) });
    expect(report.phase1).toMatchObject({
      ok: 3,
      mismatch: 0,
      missing: 0,
      sizeChecked: 3,
      digest: { ok: 3, mismatch: 0, missing: 0 },
      existenceOnly: 0,
    });
    expect(verifyPassed(report)).toBe(true);
    const total = 47805 + 12823 + (byName(PDE, 'README.txt').activeRevision?.claimedSize ?? 0);
    expect(progress.at(-1)).toBe(total);
    const plan = await planVerification(tmp);
    expect(plan).toEqual({ files: 3, bytes: total });
    expect(formatVerifySummary(report, ASCII_SYMBOLS).join('\n')).toContain(
      '3 compared by SHA-1 with the digest the uploading app declared to Proton (3 ok, 0 ' +
        'mismatch, 0 missing); this does not depend on the official CLI',
    );
  });

  it('reports a same-size content change as a SHA-1 mismatch, and a missing file', async () => {
    await scopedExport();
    const docx = path.join(tmp, 'my-files', 'pde-test', 'office', 'export-test.docx');
    const tampered = Buffer.from(declared('export-test.docx'));
    tampered[100] = (tampered[100] as number) ^ 0xff;
    await writeFile(docx, tampered);
    await unlink(path.join(tmp, 'my-files', 'pde-test', 'README.txt'));
    const report = await verifyExport(tmp);
    expect(report.phase1.digest).toEqual({ ok: 1, mismatch: 1, missing: 1 });
    expect(report.problems).toEqual([
      {
        phase: 1,
        status: 'mismatch',
        file: 'my-files/pde-test/office/export-test.docx',
        detail: 'SHA-1 differs from the one the uploader declared to Proton',
      },
      {
        phase: 1,
        status: 'missing',
        file: 'my-files/pde-test/README.txt',
        detail: 'file not found',
      },
    ]);
    expect(verifyPassed(report)).toBe(false);
    expect(await sha1File(docx)).toBe(sha1(tampered));
  });

  it('a scoped re-merge without listing data keeps the recorded digests', () => {
    const existing = {
      items: [
        { path: 'a', uid: 'v~1', claimedSize: 3, claimedSha1: 'a'.repeat(40), revisionUid: 'r1' },
      ],
      skippedItems: [],
      errors: [],
    };
    const keep = mergeSectionManifest(
      existing,
      {
        paths: ['/my-files/a'],
        roots: ['a'],
        items: [{ path: 'a', uid: 'v~1' }],
        skippedItems: [],
        errors: [],
      },
      new Date(0),
    );
    expect((keep.items as unknown[])[0]).toMatchObject({
      claimedSha1: 'a'.repeat(40),
      revisionUid: 'r1',
    });
    const replace = mergeSectionManifest(
      existing,
      {
        paths: ['/my-files/a'],
        roots: ['a'],
        items: [{ path: 'a', uid: 'v~1', claimedSize: 4, revisionUid: 'r2' }],
        skippedItems: [],
        errors: [],
      },
      new Date(0),
    );
    expect((replace.items as unknown[])[0]).toEqual({
      path: 'a',
      uid: 'v~1',
      claimedSize: 4,
      revisionUid: 'r2',
    });
  });
});

// Takeout-mode layout: takeout's manifests carry no digest (upstream cli/v0.9.0).
const UID_A = 'TakeoutVol000000000001~TakeoutLnk000000000001';
const UID_B = 'TakeoutVol000000000001~TakeoutLnk000000000002';
const UID_C = 'TakeoutVol000000000001~TakeoutLnk000000000003';
const rev = (uid: string, n: number) => `${uid}~TakeoutRev00000000000${n}`;

async function takeoutExport(): Promise<void> {
  const write = async (rel: string, data: string | Buffer) => {
    await mkdir(path.dirname(path.join(tmp, rel)), { recursive: true });
    await writeFile(path.join(tmp, rel), data);
  };
  await write(
    'manifest.json',
    JSON.stringify({
      version: 1,
      startedAt: '2026-12-08T09:00:00.000Z',
      finishedAt: '2026-12-08T09:10:00.000Z',
      cliVersion: '0.9.0',
      included: ['my-files'],
      sections: { 'my-files': { path: './my-files' } },
    }),
  );
  await write(
    'my-files/manifest.json',
    JSON.stringify({
      items: [
        { originalName: 'a.txt', path: 'a.txt', uid: UID_A },
        { originalName: 'b.txt', path: 'Docs/b.txt', uid: UID_B },
        { originalName: 'gone.txt', path: 'gone.txt', uid: UID_C },
      ],
      skippedItems: [],
      errors: [],
    }),
  );
  const nodeManifest = (name: string, uid: string, n: number) =>
    JSON.stringify({
      originalName: name,
      uid,
      keyAuthor: { email: null, verified: true },
      nameAuthor: { email: null, verified: true },
      latestRevision: {
        uid: rev(uid, n),
        contentAuthor: { email: null, verified: true },
        extendedAttributes: {},
        creationTime: '2026-01-01T00:00:00.000Z',
        path: `./${name}`,
      },
    });
  await write('my-files/a.txt', 'alpha');
  await write('my-files/a.txt.manifest.json', nodeManifest('a.txt', UID_A, 1));
  await write('my-files/Docs/b.txt', 'bravo');
  await write('my-files/Docs/b.txt.manifest.json', nodeManifest('b.txt', UID_B, 1));
}

/** `filesystem info --json` answer in the real node shape (fields as in test/fixtures/real). */
function infoNode(uid: string, content: string, revision: string): Record<string, unknown> {
  const template = byName(PDE_TEST, 'README.txt');
  return {
    ...template,
    uid,
    activeRevision: {
      ...template.activeRevision,
      uid: revision,
      claimedSize: Buffer.byteLength(content),
      claimedDigests: { sha1: sha1(content), sha1Verified: false },
    },
  };
}

describe('takeout mode: existence only, or --fetch-digests through a (stubbed) CLI shell', () => {
  it('without digests: existence only, and the summary says how to get a full check', async () => {
    await takeoutExport();
    const report = await verifyExport(tmp);
    expect(report.phase1).toMatchObject({
      ok: 2,
      existenceOnly: 2,
      digestsFetchable: 3,
      digest: { ok: 0, mismatch: 0, missing: 0 },
    });
    const text = formatVerifySummary(report, ASCII_SYMBOLS).join('\n');
    expect(text).toContain(
      '3 takeout files have no recorded digest. For a full check run --verify --fetch-digests',
    );
    expect(text).toContain("Existence only for 2: takeout's manifests record no size or checksum.");
  });

  it('remote paths address the node by UID below its section', () => {
    expect(digestRemotePath('my-files', 'a/b.txt', UID_A)).toBe(`/my-files/${UID_A}`);
    expect(digestRemotePath('photos', 'x.jpg', UID_A)).toBe(`/photos/${UID_A}`);
    expect(digestRemotePath('devices', 'Lap/top/x', UID_A)).toBe(`/devices/Lap/${UID_A}`);
    expect(digestRemotePath('my-files', 'x', 'fakeVolume0001==~fakeLink0001==')).toBeNull();
    expect(digestRemotePath('shared-with-me', 'x', UID_A)).toBeNull();
    expect(needsDigestFetch('my-files', { path: 'a', uid: UID_A })).toBe(true);
    expect(needsDigestFetch('my-files', { path: 'a', uid: UID_A, revisionUid: 'r' })).toBe(false);
    expect(
      needsDigestFetch('my-files', { path: 'a', uid: UID_A, claimedDigestsFetchedAt: 'x' }),
    ).toBe(false);
    expect(needsDigestFetch('shared-with-me', { path: 'a', uid: UID_A })).toBe(false);
  });

  it('fetches, caches and then hashes; a newer revision in Proton is not compared', async () => {
    await takeoutExport();
    const lines: string[] = [];
    const shell: CliShell = {
      run: (argv) => {
        lines.push(argv.join(' '));
        const target = argv[2];
        const node =
          target === `/my-files/${UID_A}`
            ? infoNode(UID_A, 'alpha', rev(UID_A, 1))
            : target === `/my-files/${UID_B}`
              ? infoNode(UID_B, 'brav0', rev(UID_B, 2)) // changed in Proton since the export
              : null;
        return Promise.resolve(
          node === null
            ? { code: 1, signal: null, stdout: '', stderr: 'Node not found' }
            : { code: 0, signal: null, stdout: `${JSON.stringify(node)}\n`, stderr: '' },
        );
      },
      close: () => Promise.resolve(),
    };
    const fallback = () => Promise.reject(new Error('no per-process call expected'));
    const runner = createSessionRunner({ fallback, open: () => Promise.resolve(shell) });
    const plan = await planDigestFetch(tmp);
    // gone.txt is not on disk: not asked about.
    expect(plan.candidates.map((c) => c.remotePath)).toEqual([
      `/my-files/${UID_A}`,
      `/my-files/${UID_B}`,
    ]);
    const pauses: number[] = [];
    const result = await fetchDigests(tmp, plan, {
      resolveNode: createCliNodeResolver('/bin/pd', runner.run),
      sleep: (ms) => {
        pauses.push(ms);
        return Promise.resolve();
      },
      now: () => new Date('2026-12-08T13:00:00.000Z'),
    });
    await runner.close();
    expect(lines).toEqual([
      `filesystem info /my-files/${UID_A}`,
      `filesystem info /my-files/${UID_B}`,
    ]);
    expect(pauses).toEqual([200]);
    expect(result).toMatchObject({ planned: 2, fetched: 2, failed: 0, stopped: null });
    expect(result.written).toEqual(['my-files/manifest.json']);
    const manifest = JSON.parse(
      await readFile(path.join(tmp, 'my-files', 'manifest.json'), 'utf8'),
    ) as { items: Record<string, unknown>[] };
    expect(manifest.items[0]).toEqual({
      originalName: 'a.txt',
      path: 'a.txt',
      uid: UID_A,
      claimedSize: 5,
      claimedSha1: sha1('alpha'),
      revisionUid: rev(UID_A, 1),
      claimedDigestsFetchedAt: '2026-12-08T13:00:00.000Z',
    });
    // Nothing left to fetch for files on disk.
    expect((await planDigestFetch(tmp)).candidates).toEqual([]);

    const report = await verifyExport(tmp);
    expect(report.phase1).toMatchObject({
      digest: { ok: 1, mismatch: 0, missing: 0 },
      revisionChanged: 1,
      digestsFetchable: 1, // gone.txt, never asked
      missing: 1,
    });
    expect(report.problems).toEqual([
      { phase: 1, status: 'missing', file: 'my-files/gone.txt', detail: 'file not found' },
    ]);
    // A tampered file is caught now.
    await writeFile(path.join(tmp, 'my-files', 'a.txt'), 'alphA');
    expect((await verifyExport(tmp)).phase1.digest).toEqual({ ok: 0, mismatch: 1, missing: 0 });
  });

  it('stops after three failed lookups in a row at the start (not logged in?)', async () => {
    await takeoutExport();
    await writeFile(path.join(tmp, 'my-files', 'gone.txt'), 'x');
    const extra = 'TakeoutVol000000000001~TakeoutLnk000000000004';
    const manifestFile = path.join(tmp, 'my-files', 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8')) as { items: unknown[] };
    manifest.items.push({ originalName: 'd.txt', path: 'd.txt', uid: extra });
    await writeFile(manifestFile, JSON.stringify(manifest));
    await writeFile(path.join(tmp, 'my-files', 'd.txt'), 'd');
    const asked: string[] = [];
    const result = await fetchDigests(tmp, await planDigestFetch(tmp), {
      resolveNode: (remotePath) => {
        asked.push(remotePath);
        return Promise.resolve(null);
      },
      sleep: noSleep,
    });
    expect(asked).toHaveLength(3);
    expect(result).toMatchObject({ planned: 4, fetched: 0, failed: 3, written: [] });
    expect(result.stopped).toContain('is the official CLI logged in');
  });
});

describe('the offer at the end of a run', () => {
  it('asks only interactive runs that wrote files; --verify-after runs without asking', () => {
    const base = { interactive: true, verifyAfter: false, exportedSomething: true };
    expect(verifyOfferDecision(base)).toBe('ask');
    expect(verifyOfferDecision({ ...base, exportedSomething: false })).toBe('skip');
    expect(verifyOfferDecision({ ...base, interactive: false })).toBe('skip');
    expect(verifyOfferDecision({ ...base, interactive: false, verifyAfter: true })).toBe('run');
    expect(verifyOfferDecision({ ...base, verifyAfter: true })).toBe('run');
  });

  it('states the files, the size and an SSD estimate, and what is and is not proven', () => {
    expect(verifyOfferQuestion({ files: 1200, bytes: 4 * 1024 ** 3 })).toBe(
      'Verify the export now? It hashes every downloaded file (1200 files, about 4.0 GiB) and ' +
        'takes roughly 11 s on an SSD; you can also run it later with --verify.',
    );
    expect(estimateHashMs(0)).toBe(1_000);
    expect(VERIFY_EXPLANATION).toHaveLength(2);
    expect(VERIFY_EXPLANATION[0]).toContain('SHA-1 the uploading app declared to Proton');
    expect(VERIFY_EXPLANATION[1]).toContain('editor converts them');
  });
});

describe('download progress: bytes on disk', () => {
  it('sums file sizes below the roots and gives up above the file cap', async () => {
    await mkdir(path.join(tmp, 'a', 'b'), { recursive: true });
    await writeFile(path.join(tmp, 'a', 'one'), '12345');
    await writeFile(path.join(tmp, 'a', 'b', 'two'), '123');
    expect(await measureTree([path.join(tmp, 'a'), path.join(tmp, 'missing')])).toEqual({
      bytes: 8,
      files: 2,
      capped: false,
    });
    expect((await measureTree([path.join(tmp, 'a')], 1)).capped).toBe(true);

    let t = 0;
    const meter = new DownloadMeter([path.join(tmp, 'a')], { clock: () => t });
    expect(await meter.sample()).toEqual({ bytes: 8, bytesPerSecond: undefined });
    t = 2_000;
    await writeFile(path.join(tmp, 'a', 'three'), Buffer.alloc(2048));
    expect(await meter.sample()).toEqual({ bytes: 2056, bytesPerSecond: 1024 });
    const capped = new DownloadMeter([path.join(tmp, 'a')], { maxFiles: 1 });
    expect(await capped.sample()).toBeNull();
    expect(capped.disabled).toBe(true);
    expect(capped.last).toBeNull();
  });

  it('with the expected files, earlier exports and manifests in the folder do not count', async () => {
    await mkdir(path.join(tmp, 'a'), { recursive: true });
    await writeFile(path.join(tmp, 'a', 'expected'), '12345');
    await writeFile(path.join(tmp, 'a', 'Doc.docx'), Buffer.alloc(100));
    await writeFile(path.join(tmp, 'a', 'Doc.docx.manifest.json'), '{}');
    const files = [path.join(tmp, 'a', 'expected'), path.join(tmp, 'a', 'not-yet')];
    expect(await measureFiles(files)).toEqual({ bytes: 5, files: 1, capped: false });
    expect((await measureFiles(files, 1)).capped).toBe(true);
    const meter = new DownloadMeter([path.join(tmp, 'a')], { files });
    expect(await meter.sample()).toEqual({ bytes: 5, bytesPerSecond: undefined });
  });
});
