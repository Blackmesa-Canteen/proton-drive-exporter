import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { NotLoggedInError, type RunProtonCli } from '../../src/preflight/probes.js';
import { assertAllowed } from '../../src/protonCli/allowlist.js';
import { DOCS_SKIP_REASON, NodeEntitySchema } from '../../src/protonCli/manifest.js';
import { parseStreamedJsonArray } from '../../src/protonCli/spawn.js';
import { formatDryRunSummary, formatScopeTargets } from '../../src/report/summary.js';
import { verifyExport } from '../../src/report/verify.js';
import type { QueuedDocument } from '../../src/takeout/docsQueue.js';
import type { Phase1Attempt } from '../../src/takeout/retry.js';
import {
  ScopedDownloadError,
  buildScopedDownloadArgv,
  createCliNodeResolver,
  downloadScope,
  enumerateScope,
  filterQueueByScope,
  mergeSectionManifest,
  scopeComplete,
  scopeExpectedFiles,
  scopeLocalPrefix,
  scopedDryRun,
  scopedSectionCounts,
  writeScopedManifests,
  type ResolveNode,
} from '../../src/takeout/scoped.js';
import { ASCII_SYMBOLS } from '../../src/tui/symbols.js';

const REAL = fileURLToPath(new URL('../fixtures/real', import.meta.url));
const real = (file: string) => readFileSync(path.join(REAL, file), 'utf8');

/** Real (redacted) output of the official CLI for /my-files/pde-test, see fixtures/real/. */
const PDE_TEST_INFO = JSON.parse(real('filesystem-info-pde-test.json')) as unknown;
const PDE_TEST = parseStreamedJsonArray(real('filesystem-list-pde-test.stdout.txt'));
const OFFICE = parseStreamedJsonArray(real('filesystem-list-pde-test-office.stdout.txt'));
const LEVEL2 = parseStreamedJsonArray(real('filesystem-list-pde-test-deep-level2.stdout.txt'));

const VOL = 'PdeTestVol000000000001';
const lnk = (n: number) => `${VOL}~PdeTestLnk${String(n).padStart(12, '0')}`;
const nameOf = (node: unknown) => (node as { name: { value: string } }).name.value;
const byName = (nodes: unknown[], name: string) => nodes.find((n) => nameOf(n) === name);

/** Listings by remote path: the real ones, the other folders empty. */
function realTree(): Record<string, unknown[]> {
  const tree: Record<string, unknown[]> = {
    '/my-files/pde-test': PDE_TEST,
    '/my-files/pde-test/office': OFFICE,
  };
  for (const node of PDE_TEST) {
    const uid = (node as { uid: string }).uid;
    tree[`/my-files/pde-test/${uid}`] = nameOf(node) === 'office' ? OFFICE : [];
  }
  return tree;
}

/** Info by remote path: the pde-test root, and its children by name. */
function realInfo(remotePath: string): unknown {
  if (remotePath === '/my-files/pde-test') return PDE_TEST_INFO;
  const prefix = '/my-files/pde-test/';
  if (!remotePath.startsWith(prefix)) return undefined;
  const rest = remotePath.slice(prefix.length).split('/');
  if (rest.length === 1) return byName(PDE_TEST, rest[0] as string);
  if (rest.length === 2 && rest[0] === 'office') return byName(OFFICE, rest[1] as string);
  return undefined;
}

function fakeList(tree: Record<string, unknown[]>, failing: readonly string[] = []) {
  const calls: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  return {
    calls,
    maxInFlight: () => maxInFlight,
    list: async (remotePath: string) => {
      calls.push(remotePath);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      if (failing.includes(remotePath)) throw new Error('list failed');
      const children = tree[remotePath];
      if (children === undefined) throw new Error(`no fixture for ${remotePath}`);
      return children;
    },
  };
}

function fakeResolve(lookup: (remotePath: string) => unknown) {
  const calls: string[] = [];
  const resolveNode: ResolveNode = (remotePath) => {
    calls.push(remotePath);
    const raw = lookup(remotePath);
    return Promise.resolve(raw === undefined ? null : NodeEntitySchema.parse(raw));
  };
  return { calls, resolveNode };
}

const noSleep = () => Promise.resolve();

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'pde-scoped-'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe('real fixtures of /my-files/pde-test', () => {
  it('parse as nodes; converted Docs/Sheets carry the Proton media types', () => {
    expect(NodeEntitySchema.safeParse(PDE_TEST_INFO).success).toBe(true);
    for (const node of [...PDE_TEST, ...OFFICE, ...LEVEL2]) {
      expect(NodeEntitySchema.safeParse(node).success).toBe(true);
    }
    const media = OFFICE.map((n) => [nameOf(n), (n as { mediaType?: string }).mediaType]);
    expect(media).toContainEqual(['export-test', 'application/vnd.proton.doc']);
    expect(media).toContainEqual(['export-test (1)', 'application/vnd.proton.sheet']);
    // Docs/Sheets are type "file" like every other file.
    expect(OFFICE.every((n) => (n as { type: string }).type === 'file')).toBe(true);
  });
});

describe('buildScopedDownloadArgv', () => {
  it('builds skip/merge argv that passes the allowlist', () => {
    const argv = buildScopedDownloadArgv('/my-files/pde-test', '/out/my-files');
    expect(argv).toEqual([
      'filesystem',
      'download',
      '-f',
      'skip',
      '-d',
      'merge',
      '/my-files/pde-test',
      '/out/my-files',
    ]);
    expect(() => assertAllowed(argv)).not.toThrow();
    for (const remote of ['/devices/Laptop/Docs', '/shared-with-me/Team plan/sub']) {
      expect(() => assertAllowed(buildScopedDownloadArgv(remote, '/out/x'))).not.toThrow();
    }
  });

  it('keeps an escaped "/" inside a name as one argument', () => {
    const argv = buildScopedDownloadArgv('/my-files/A\\/B testing', '/out/my-files');
    expect(argv[6]).toBe('/my-files/A\\/B testing');
    expect(argv).toHaveLength(8);
  });

  it.each([
    ['/photos/2024', '/out'],
    ['/trash/x', '/out'],
    ['/my-files', '/out'],
    ['my-files/x', '/out'],
    ['/my-files/../devices', '/out'],
    ['/my-files/a\nb', '/out'],
    ['/my-files/x', 'relative/out'],
  ])('refuses %j into %j', (remote, local) => {
    expect(() => buildScopedDownloadArgv(remote, local)).toThrow(ScopedDownloadError);
  });

  it.each(['/out/[2024]', '/out/a*b', '/out/what?', '/out/{x}'])(
    'refuses a local folder the CLI would expand as a glob: %j',
    (local) => {
      expect(() => buildScopedDownloadArgv('/my-files/x', local)).toThrow(/pattern/);
    },
  );
});

describe('scopeLocalPrefix and filterQueueByScope', () => {
  it.each([
    ['/my-files/Taxes', { section: 'my-files', relativePath: 'Taxes' }],
    ['/my-files/A\\/B/c:d', { section: 'my-files', relativePath: 'A_B/c_d' }],
    ['/devices/Laptop', { section: 'devices', relativePath: 'Laptop' }],
    ['/devices/Laptop/Docs', { section: 'devices', relativePath: 'Laptop/Docs' }],
    [
      '/shared-with-me/Plan [v2]',
      { section: 'shared-with-me', relativePath: 'Plan _v2_/Plan [v2]' },
    ],
    ['/shared-with-me/Team/sub', { section: 'shared-with-me', relativePath: 'Team/Team/sub' }],
  ])('%j lands at %j', (remote, expected) => {
    expect(scopeLocalPrefix(remote)).toEqual(expected);
  });

  it('cannot place a path with a UID segment without the CLI', () => {
    expect(scopeLocalPrefix(`/my-files/${lnk(5)}`)).toBeNull();
    expect(scopeLocalPrefix(`/devices/Laptop/${lnk(5)}/x`)).toBeNull();
    expect(scopeLocalPrefix('/photos/x')).toBeNull();
  });

  it('selects queued documents inside the paths only', () => {
    const doc = (sectionPath: string, relativePath: string): QueuedDocument => ({
      uid: `${sectionPath}~${relativePath}`,
      volumeId: 'v',
      linkId: 'l',
      sectionPath,
      relativePath,
      originalName: 'x',
      kind: 'doc',
    });
    const queue = [
      doc('my-files', 'Taxes/2025/Return'),
      doc('my-files', 'Taxes'),
      doc('my-files', 'Taxes 2/Other'),
      doc('devices', 'Taxes/x'),
      doc('my-files', 'Notes/Meeting'),
    ];
    const { selected, unmatched } = filterQueueByScope(queue, [
      '/my-files/Taxes',
      `/my-files/${lnk(1)}`,
    ]);
    expect(selected.map((d) => d.relativePath)).toEqual(['Taxes/2025/Return', 'Taxes']);
    expect(unmatched).toEqual([`/my-files/${lnk(1)}`]);
  });
});

describe('enumerateScope (real-shaped fixtures, stubbed CLI)', () => {
  it('resolves the path, walks it one listing at a time by UID, queues Docs/Sheets', async () => {
    const lister = fakeList(realTree());
    const info = fakeResolve(realInfo);
    const pauses: number[] = [];
    const result = await enumerateScope(['/my-files/pde-test'], {
      list: lister.list,
      resolveNode: info.resolveNode,
      sleep: (ms) => {
        pauses.push(ms);
        return Promise.resolve();
      },
    });
    expect(info.calls).toEqual(['/my-files/pde-test']);
    expect(lister.calls[0]).toBe('/my-files/pde-test');
    // Every subfolder below the path is addressed by UID, never by name.
    expect(lister.calls.slice(1).every((p) => p.startsWith('/my-files/pde-test/PdeTestVol'))).toBe(
      true,
    );
    expect(lister.calls).toHaveLength(1 + 7);
    expect(lister.maxInFlight()).toBe(1);
    // One pause between every two CLI calls (info + lists), 200 ms each.
    expect(pauses).toHaveLength(info.calls.length + lister.calls.length - 1);
    expect(new Set(pauses)).toEqual(new Set([200]));

    const [target] = result.targets;
    expect(target).toMatchObject({
      path: '/my-files/pde-test',
      section: 'my-files',
      uid: lnk(1),
      kind: 'folder',
      localFolder: 'my-files',
      relativePath: 'pde-test',
      status: 'pending',
    });
    expect(result.queue).toEqual([
      {
        uid: lnk(13),
        volumeId: VOL,
        linkId: 'PdeTestLnk000000000013',
        sectionPath: 'my-files',
        relativePath: 'pde-test/office/export-test',
        originalName: 'export-test',
        kind: 'doc',
        modifiedAt: '2026-12-08T01:59:39.000Z',
      },
      {
        uid: lnk(14),
        volumeId: VOL,
        linkId: 'PdeTestLnk000000000014',
        sectionPath: 'my-files',
        relativePath: 'pde-test/office/export-test (1)',
        originalName: 'export-test (1)',
        kind: 'sheet',
        modifiedAt: '2026-12-08T02:02:01.000Z',
      },
    ]);
    expect(target?.content.items.map((i) => i.path)).toEqual([
      'pde-test/README.txt',
      'pde-test/office/export-test.docx',
      'pde-test/office/export-test.xlsx',
    ]);
    expect(target?.content.items[0]).toMatchObject({ uid: lnk(3), size: 210 });
    expect(target?.content.skippedItems.map((i) => i.reason)).toEqual([
      DOCS_SKIP_REASON,
      DOCS_SKIP_REASON,
    ]);
    expect(target?.content.counts).toMatchObject({ files: 3, folders: 7, docs: 1, sheets: 1 });
    expect(result).toMatchObject({ listCalls: 8, infoCalls: 1 });
    // The download progress sums only these files.
    expect(scopeExpectedFiles('/out', result)).toEqual([
      path.join('/out', 'my-files', 'pde-test', 'README.txt'),
      path.join('/out', 'my-files', 'pde-test', 'office', 'export-test.docx'),
      path.join('/out', 'my-files', 'pde-test', 'office', 'export-test.xlsx'),
    ]);
  });

  it('a Doc given directly goes to the queue, a file is one item, nothing walked', async () => {
    const lister = fakeList({});
    const info = fakeResolve(realInfo);
    const result = await enumerateScope(
      ['/my-files/pde-test/office/export-test', '/my-files/pde-test/README.txt'],
      { list: lister.list, resolveNode: info.resolveNode, sleep: noSleep },
    );
    expect(lister.calls).toEqual([]);
    expect(result.targets.map((t) => [t.kind, t.status, t.localFolder, t.relativePath])).toEqual([
      ['doc', 'queued', 'my-files/pde-test/office', 'pde-test/office/export-test'],
      ['file', 'pending', 'my-files/pde-test', 'pde-test/README.txt'],
    ]);
    expect(result.queue.map((d) => d.relativePath)).toEqual(['pde-test/office/export-test']);
  });

  it('a path that does not resolve is reported, the others still run', async () => {
    const info = fakeResolve(realInfo);
    const result = await enumerateScope(['/my-files/missing', '/my-files/pde-test/README.txt'], {
      list: fakeList({}).list,
      resolveNode: info.resolveNode,
      sleep: noSleep,
    });
    expect(result.targets[0]).toMatchObject({ status: 'not-found', uid: null });
    expect(result.targets[0]?.content.errors[0]?.error).toContain('/my-files/missing');
    expect(result.targets[1]?.status).toBe('pending');
    expect(scopeComplete(result)).toBe(false);
  });

  it('a folder given by UID gets its local name from filesystem info', async () => {
    const office = byName(PDE_TEST, 'office') as { uid: string };
    const info = fakeResolve((remotePath) => {
      if (remotePath === `/my-files/pde-test/${office.uid}`) return office;
      if (remotePath === `/my-files/${lnk(1)}`) return PDE_TEST_INFO;
      if (remotePath === `/my-files/${lnk(1)}/${office.uid}`) return office;
      return undefined;
    });
    const lister = fakeList({
      [`/my-files/pde-test/${office.uid}`]: OFFICE,
      [`/my-files/${lnk(1)}/${office.uid}`]: OFFICE,
    });
    const result = await enumerateScope(
      [`/my-files/pde-test/${office.uid}`, `/my-files/${lnk(1)}/${office.uid}`],
      { list: lister.list, resolveNode: info.resolveNode, sleep: noSleep },
    );
    expect(result.targets.map((t) => t.relativePath)).toEqual([
      'pde-test/office',
      'pde-test/office',
    ]);
    // The parent given by UID was resolved with one more info call.
    expect(info.calls).toContain(`/my-files/${lnk(1)}`);
    // The same documents are queued once.
    expect(result.queue).toHaveLength(2);
  });

  it('resolves a UID segment below an escaped name with the escaped prefix', async () => {
    const office = byName(PDE_TEST, 'office') as { uid: string };
    const readme = byName(PDE_TEST, 'README.txt');
    const target = `/my-files/A\\/B/${office.uid}/README.txt`;
    const info = fakeResolve((remotePath) => {
      if (remotePath === target) return readme;
      if (remotePath === `/my-files/A\\/B/${office.uid}`) return office;
      return undefined;
    });
    const result = await enumerateScope([target], {
      list: fakeList({}).list,
      resolveNode: info.resolveNode,
      sleep: noSleep,
    });
    expect(info.calls).toEqual([target, `/my-files/A\\/B/${office.uid}`]);
    expect(result.targets[0]).toMatchObject({
      localFolder: 'my-files/A_B/office',
      relativePath: 'A_B/office/README.txt',
    });
  });

  it('refuses a UID segment whose name cannot be read', async () => {
    const readme = byName(PDE_TEST, 'README.txt');
    const target = `/my-files/${lnk(77)}/README.txt`;
    const result = await enumerateScope([target], {
      list: fakeList({}).list,
      resolveNode: fakeResolve((p) => (p === target ? readme : undefined)).resolveNode,
      sleep: noSleep,
    });
    expect(result.targets[0]).toMatchObject({ status: 'refused', localFolder: null });
    expect(result.targets[0]?.error).toMatch(/give the path by name/);
  });

  it('lays out devices and shared-with-me like a full export', async () => {
    const node = (link: number, name: string, extra: Record<string, unknown> = {}) => ({
      ...(PDE_TEST_INFO as Record<string, unknown>),
      uid: lnk(link),
      name: { ok: true, value: name },
      ownedBy: { email: 'alice@example.com' },
      ...extra,
    });
    const info = fakeResolve((remotePath) => {
      if (remotePath === '/devices/Laptop/Documents') return node(50, 'Documents');
      if (remotePath === '/shared-with-me/Plan [v2]') return node(51, 'Plan [v2]');
      if (remotePath === '/shared-with-me/Team/Q1: plan') {
        return node(52, 'Q1: plan', { type: 'file', mediaType: 'application/vnd.proton.sheet' });
      }
      return undefined;
    });
    const result = await enumerateScope(
      ['/devices/Laptop/Documents', '/shared-with-me/Plan [v2]', '/shared-with-me/Team/Q1: plan'],
      {
        list: fakeList({ '/devices/Laptop/Documents': [], '/shared-with-me/Plan [v2]': [] }).list,
        resolveNode: info.resolveNode,
        sleep: noSleep,
      },
    );
    expect(result.targets.map((t) => [t.localFolder, t.relativePath])).toEqual([
      ['devices/Laptop', 'Laptop/Documents'],
      ['shared-with-me/Plan _v2_', 'Plan _v2_/Plan [v2]'],
      ['shared-with-me/Team/Team', 'Team/Team/Q1_ plan'],
    ]);
    expect(result.queue[0]).toMatchObject({
      sectionPath: 'shared-with-me',
      relativePath: 'Team/Team/Q1_ plan',
      kind: 'sheet',
    });
    // Owners are recorded for shared items only.
    expect(result.targets[2]?.content.skippedItems[0]?.owner).toBe('alice@example.com');
  });
});

describe('downloadScope and section manifests', () => {
  async function enumerated(paths: string[]) {
    return enumerateScope(paths, {
      list: fakeList(realTree()).list,
      resolveNode: fakeResolve(realInfo).resolveNode,
      sleep: noSleep,
    });
  }

  it('retries a failed target download, records every attempt, and goes on', async () => {
    const result = await enumerated(['/my-files/pde-test/office', '/my-files/pde-test/README.txt']);
    const calls: string[] = [];
    const run: RunProtonCli = (_binary, argv, opts) => {
      const remote = argv[6] as string;
      calls.push(remote);
      if (calls.length === 1) {
        opts?.onStderr?.('request timed out\n');
        return Promise.resolve({ code: 1, signal: null, stdout: '' });
      }
      return Promise.resolve({ code: 0, signal: null, stdout: '{}' });
    };
    const attempts: Phase1Attempt[] = [];
    const sleeps: number[] = [];
    await downloadScope('/bin/pd', tmp, result, {
      run,
      retry: {
        retries: 3,
        attempts,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      },
    });
    expect(calls).toEqual([
      '/my-files/pde-test/office',
      '/my-files/pde-test/office',
      '/my-files/pde-test/README.txt',
    ]);
    expect(sleeps).toEqual([30_000]);
    expect(result.targets.map((t) => t.status)).toEqual(['downloaded', 'downloaded']);
    expect(attempts.map((a) => [a.command, a.target, a.attempt, a.outcome])).toEqual([
      ['filesystem download', '/my-files/pde-test/office', 1, 'failed'],
      ['filesystem download', '/my-files/pde-test/office', 2, 'succeeded'],
      ['filesystem download', '/my-files/pde-test/README.txt', 1, 'succeeded'],
    ]);
  });

  it('stops all downloads when the CLI is not logged in (no retry)', async () => {
    const result = await enumerated(['/my-files/pde-test/office', '/my-files/pde-test/README.txt']);
    let calls = 0;
    const run: RunProtonCli = (_binary, _argv, opts) => {
      calls += 1;
      opts?.onStderr?.('You need to login first\n');
      return Promise.resolve({ code: 1, signal: null, stdout: '' });
    };
    const attempts: Phase1Attempt[] = [];
    await expect(
      downloadScope('/bin/pd', tmp, result, {
        run,
        retry: { retries: 3, attempts, sleep: noSleep },
      }),
    ).rejects.toBeInstanceOf(NotLoggedInError);
    expect(calls).toBe(1);
    expect(attempts.map((a) => a.outcome)).toEqual(['not-logged-in']);
  });

  it('downloads each target into the folder a full takeout would use, one at a time', async () => {
    const result = await enumerated(['/my-files/pde-test/office', '/my-files/pde-test/README.txt']);
    const argvs: string[][] = [];
    const run: RunProtonCli = async (_binary, argv) => {
      argvs.push([...argv]);
      // What the CLI does: write <localFolder>/<name>.
      const local = argv[7] as string;
      const remote = argv[6] as string;
      const name = remote.split('/').at(-1) as string;
      if (name === 'office') {
        await mkdir(path.join(local, 'office'), { recursive: true });
        await writeFile(path.join(local, 'office', 'export-test.docx'), 'x');
        await writeFile(path.join(local, 'office', 'export-test.xlsx'), 'x');
      } else {
        await writeFile(path.join(local, name), 'x');
      }
      return { code: 0, signal: null, stdout: '{"transferred":2}' };
    };
    await downloadScope('/bin/pd', tmp, result, { run });
    expect(argvs).toEqual([
      [
        'filesystem',
        'download',
        '-f',
        'skip',
        '-d',
        'merge',
        '/my-files/pde-test/office',
        path.join(tmp, 'my-files', 'pde-test'),
      ],
      [
        'filesystem',
        'download',
        '-f',
        'skip',
        '-d',
        'merge',
        '/my-files/pde-test/README.txt',
        path.join(tmp, 'my-files', 'pde-test'),
      ],
    ]);
    for (const argv of argvs) expect(() => assertAllowed(argv)).not.toThrow();
    expect(result.targets.map((t) => t.status)).toEqual(['downloaded', 'downloaded']);
    expect(result.targets[0]?.cliSummary).toEqual({ transferred: 2 });
    expect(scopeComplete(result)).toBe(true);

    const written = await writeScopedManifests(tmp, result, new Date('2026-12-08T12:00:00Z'));
    expect(written).toEqual({ written: ['my-files/manifest.json'], failed: [] });
    const manifest = JSON.parse(
      await readFile(path.join(tmp, 'my-files', 'manifest.json'), 'utf8'),
    ) as Record<string, unknown[]>;
    expect(manifest.items?.map((i) => (i as { path: string }).path)).toEqual([
      'pde-test/office/export-test.docx',
      'pde-test/office/export-test.xlsx',
      'pde-test/README.txt',
    ]);
    // No owner on my-files entries (takeout has none).
    expect(manifest.items?.[0]).not.toHaveProperty('owner');
    expect(manifest.skippedItems).toHaveLength(2);
    expect(manifest.scope).toEqual(['/my-files/pde-test/office', '/my-files/pde-test/README.txt']);
    expect(scopedSectionCounts(result)).toEqual([
      { section: 'my-files', items: 3, docsAndSheets: 2, errors: 0 },
    ]);

    // The listing recorded what the uploader declared (real fixture: claimedSize 47805 etc.).
    expect(manifest.items?.[0]).toMatchObject({
      claimedSize: 47805,
      revisionUid: `${VOL}~PdeTestLnk000000000011~PdeTestRev000000000002`,
    });
    // --verify checks the scoped manifest's items even without a takeout run manifest; the stub
    // wrote 1-byte files, so every declared size differs.
    const report = await verifyExport(tmp);
    expect(report.phase1).toMatchObject({ ok: 0, mismatch: 3, missing: 0, sizeChecked: 3 });
    await rm(path.join(tmp, 'my-files', 'pde-test', 'README.txt'));
    expect((await verifyExport(tmp)).phase1).toMatchObject({ mismatch: 2, missing: 1 });
  });

  it('a failed download keeps its items out of the manifest and records the error', async () => {
    const result = await enumerated(['/my-files/pde-test/office']);
    const run: RunProtonCli = () => Promise.resolve({ code: 2, signal: null, stdout: '' });
    await downloadScope('/bin/pd', tmp, result, { run });
    expect(result.targets[0]).toMatchObject({ status: 'failed', exitCode: 2 });
    await writeScopedManifests(tmp, result, new Date());
    const manifest = JSON.parse(
      await readFile(path.join(tmp, 'my-files', 'manifest.json'), 'utf8'),
    ) as { items: unknown[]; skippedItems: unknown[]; errors: { error: string }[] };
    expect(manifest.items).toEqual([]);
    expect(manifest.skippedItems).toHaveLength(2);
    expect(manifest.errors[0]?.error).toContain('exited with code 2');
    expect(formatScopeTargets(result.targets, ASCII_SYMBOLS)[0]).toContain(
      '/my-files/pde-test/office: download failed',
    );
  });

  it('refuses an output folder the CLI would treat as a pattern, without running it', async () => {
    const out = path.join(tmp, 'export [1]');
    const result = await enumerated(['/my-files/pde-test/README.txt']);
    const run: RunProtonCli = () => {
      throw new Error('must not run');
    };
    await downloadScope('/bin/pd', out, result, { run });
    expect(result.targets[0]).toMatchObject({ status: 'refused' });
    expect(result.targets[0]?.error).toMatch(/pattern/);
  });

  it('leaves an unreadable section manifest alone', async () => {
    const result = await enumerated(['/my-files/pde-test/README.txt']);
    await mkdir(path.join(tmp, 'my-files'));
    await writeFile(path.join(tmp, 'my-files', 'manifest.json'), '{not json');
    const written = await writeScopedManifests(tmp, result, new Date());
    expect(written.written).toEqual([]);
    expect(written.failed[0]?.error).toContain('not valid JSON');
    expect(await readFile(path.join(tmp, 'my-files', 'manifest.json'), 'utf8')).toBe('{not json');
  });
});

describe('mergeSectionManifest', () => {
  const at = new Date('2026-12-08T12:00:00Z');
  const update = {
    paths: ['/my-files/A'],
    roots: ['A'],
    items: [
      { path: 'A/new.txt', uid: 'v~2', originalName: 'new.txt' },
      { path: 'A/moved.txt', uid: 'v~1', originalName: 'moved.txt' },
    ],
    skippedItems: [{ path: 'A/Doc', uid: 'v~9', originalName: 'Doc', reason: DOCS_SKIP_REASON }],
    errors: [{ path: 'A/sub', error: 'listing failed' }],
  };

  it('starts a manifest when there is none', () => {
    expect(mergeSectionManifest(undefined, update, at)).toEqual({
      items: update.items,
      skippedItems: update.skippedItems,
      errors: update.errors,
      exporterScopedManifestVersion: 1,
      updatedAt: '2026-12-08T12:00:00.000Z',
      scope: ['/my-files/A'],
    });
  });

  it('keeps existing entries and fields, replaces same-uid entries and old errors in scope', () => {
    const existing = {
      takeoutField: 'kept',
      scope: ['/my-files/B'],
      items: [
        { path: 'B/b.txt', uid: 'v~5', originalName: 'b.txt' },
        { path: 'A/old-name.txt', uid: 'v~1', originalName: 'old-name.txt' },
        { path: 'no-uid.txt', originalName: 'no-uid.txt' },
      ],
      skippedItems: [{ path: 'B/Sheet', uid: 'v~8', originalName: 'Sheet', reason: 'x' }],
      errors: [
        { path: 'A/sub', error: 'old error in scope' },
        { path: 'B/sub', error: 'other error kept' },
        { scopePath: '/my-files/A', error: 'old path error' },
        { error: 'takeout error without path' },
      ],
    };
    const merged = mergeSectionManifest(existing, update, at);
    expect(merged.takeoutField).toBe('kept');
    expect(merged.scope).toEqual(['/my-files/B', '/my-files/A']);
    expect(merged.items).toEqual([
      existing.items[0],
      { path: 'A/moved.txt', uid: 'v~1', originalName: 'moved.txt' },
      existing.items[2],
      { path: 'A/new.txt', uid: 'v~2', originalName: 'new.txt' },
    ]);
    expect(merged.skippedItems).toEqual([existing.skippedItems[0], update.skippedItems[0]]);
    expect(merged.errors).toEqual([
      { path: 'B/sub', error: 'other error kept' },
      { error: 'takeout error without path' },
      { path: 'A/sub', error: 'listing failed' },
    ]);
    // Merging the same update again changes nothing but the time.
    const again = mergeSectionManifest(merged, update, at);
    expect(again).toEqual(merged);
  });

  it('refuses a file that is not a section manifest', () => {
    expect(() => mergeSectionManifest({ items: 'nope' }, update, at)).toThrow(/unexpected shape/);
    expect(() => mergeSectionManifest([], update, at)).toThrow(/unexpected shape/);
  });
});

describe('scopedDryRun', () => {
  it('walks only the given folders, --max-depth relative to each path', async () => {
    const lister = fakeList(realTree());
    const report = await scopedDryRun(['/my-files/pde-test'], ['my-files', 'trash'], {
      list: lister.list,
      resolveNode: fakeResolve(realInfo).resolveNode,
      sleep: noSleep,
      maxDepth: 0,
    });
    // Depth 0: the path itself is listed, its subfolders are counted but not listed.
    expect(lister.calls).toEqual(['/my-files/pde-test']);
    expect(report).toMatchObject({
      scope: ['/my-files/pde-test'],
      maxDepth: 0,
      notEnumerated: ['trash'],
      totals: { files: 1, folders: 8, docs: 0, sheets: 0, listCalls: 1, bytes: 210 },
    });
    expect(report.sections[0]).toMatchObject({ section: 'my-files', foldersNotListed: 7 });

    const full = await scopedDryRun(['/my-files/pde-test/office'], ['my-files'], {
      list: fakeList({ [`/my-files/pde-test/office`]: OFFICE }).list,
      resolveNode: fakeResolve(realInfo).resolveNode,
      sleep: noSleep,
    });
    expect(full.totals).toMatchObject({ files: 2, docs: 1, sheets: 1 });
    expect(full.queue.map((d) => d.relativePath)).toEqual([
      'pde-test/office/export-test',
      'pde-test/office/export-test (1)',
    ]);
    const lines = formatDryRunSummary(full, ASCII_SYMBOLS);
    expect(lines[0]).toBe('Scope: /my-files/pde-test/office');
  });

  it('counts a path that does not resolve as a problem', async () => {
    const report = await scopedDryRun(['/my-files/nope'], ['my-files'], {
      list: fakeList({}).list,
      resolveNode: fakeResolve(() => undefined).resolveNode,
      sleep: noSleep,
    });
    expect(report.sections[0]).toMatchObject({ section: 'my-files', listingErrors: 1 });
  });
});

describe('createCliNodeResolver', () => {
  it('runs filesystem info and parses the one node object (real shape)', async () => {
    const argvs: string[][] = [];
    const run: RunProtonCli = (_binary, argv) => {
      argvs.push([...argv]);
      return Promise.resolve({
        code: 0,
        signal: null,
        stdout: real('filesystem-info-pde-test.json'),
      });
    };
    const node = await createCliNodeResolver('/bin/pd', run)('/my-files/pde-test');
    expect(argvs).toEqual([['filesystem', 'info', '/my-files/pde-test']]);
    expect(node?.uid).toBe(lnk(1));
    const failing: RunProtonCli = () => Promise.resolve({ code: 1, signal: null, stdout: '' });
    expect(await createCliNodeResolver('/bin/pd', failing)('/my-files/x')).toBeNull();
  });
});
