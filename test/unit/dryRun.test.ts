import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { formatDryRunSummary } from '../../src/report/summary.js';
import { deviceName, walkDrive } from '../../src/takeout/dryRun.js';
import {
  createCliLister,
  createCliUidResolver,
  nodeSize,
  pacedLister,
  type ListChildren,
} from '../../src/takeout/listing.js';
import type { RunProtonCli } from '../../src/preflight/probes.js';
import { ASCII_SYMBOLS } from '../../src/tui/symbols.js';

const TREE = JSON.parse(
  readFileSync(new URL('../fixtures/dry-run/tree.json', import.meta.url), 'utf8'),
) as Record<string, unknown[]>;

/** Stub lister over the fixture tree; records call order and the maximum concurrency. */
function fixtureLister(failing: readonly string[] = []) {
  const calls: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const list: ListChildren = async (remotePath) => {
    calls.push(remotePath);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setImmediate(resolve));
    inFlight -= 1;
    if (failing.includes(remotePath)) throw new Error('list failed');
    const children = TREE[remotePath];
    if (children === undefined) throw new Error(`no fixture for ${remotePath}`);
    return children;
  };
  return { list, calls, maxInFlight: () => maxInFlight };
}

describe('walkDrive', () => {
  it('walks my-files and each device sequentially with a 200 ms pause between list calls', async () => {
    const lister = fixtureLister();
    const sleep = vi.fn(() => Promise.resolve());

    const report = await walkDrive(['my-files', 'devices', 'photos', 'trash'], lister.list, {
      sleep,
    });

    expect(lister.calls).toEqual([
      '/my-files',
      '/my-files/Notes',
      '/my-files/Notes/Empty',
      '/devices',
      '/devices/Laptop',
      '/devices/Laptop/Projects',
    ]);
    expect(lister.maxInFlight()).toBe(1);
    expect(sleep.mock.calls).toEqual(Array.from({ length: 5 }, () => [200]));
    expect(report.totals).toEqual({
      files: 3,
      folders: 3,
      bytes: 1203344 + 120,
      filesWithSize: 2,
      filesWithSha1: 1,
      docs: 2,
      sheets: 1,
      listCalls: 6,
    });
    expect(report.notEnumerated).toEqual(['photos', 'trash']);
    expect(report.sections.map((s) => [s.section, s.unreadableNames, s.devices])).toEqual([
      ['my-files', 1, 0],
      ['devices', 0, 1],
    ]);
    expect(report.queue).toEqual([
      {
        uid: 'fakeVolume0001==~fakeLink0004==',
        volumeId: 'fakeVolume0001==',
        linkId: 'fakeLink0004==',
        sectionPath: 'my-files',
        relativePath: 'Budget 2026',
        originalName: 'Budget 2026',
        kind: 'sheet',
        modifiedAt: '2026-12-07T02:19:00.000Z',
      },
      {
        uid: 'fakeVolume0001==~fakeLink0003==',
        volumeId: 'fakeVolume0001==',
        linkId: 'fakeLink0003==',
        sectionPath: 'my-files',
        relativePath: 'Notes/Meeting notes',
        originalName: 'Meeting notes',
        kind: 'doc',
        modifiedAt: '2026-12-07T02:19:00.000Z',
      },
      {
        uid: 'fakeVolume0002==~fakeLink0101==',
        volumeId: 'fakeVolume0002==',
        linkId: 'fakeLink0101==',
        sectionPath: 'devices',
        relativePath: 'Laptop/Projects/Roadmap',
        originalName: 'Roadmap',
        kind: 'doc',
        modifiedAt: '2026-12-07T02:19:00.000Z',
      },
    ]);
  });

  it('walks only the selected sections', async () => {
    const lister = fixtureLister();
    const report = await walkDrive(['devices'], lister.list, { sleep: () => Promise.resolve() });
    expect(lister.calls[0]).toBe('/devices');
    expect(report.sections.map((s) => s.section)).toEqual(['devices']);
  });

  it('counts a failed folder listing and keeps going', async () => {
    const lister = fixtureLister(['/my-files/Notes']);
    const report = await walkDrive(['my-files'], lister.list, { sleep: () => Promise.resolve() });
    expect(report.sections[0]?.listingErrors).toBe(1);
    expect(report.queue.map((doc) => doc.originalName)).toEqual(['Budget 2026']);
  });

  it('--max-depth stops descending and counts the folders it did not list', async () => {
    const lister = fixtureLister();
    const report = await walkDrive(['my-files', 'devices'], lister.list, {
      sleep: () => Promise.resolve(),
      maxDepth: 0,
    });
    // Only the section root and the device root are listed.
    expect(lister.calls).toEqual(['/my-files', '/devices', '/devices/Laptop']);
    expect(report.maxDepth).toBe(0);
    expect(report.sections.map((s) => [s.section, s.foldersNotListed])).toEqual([
      ['my-files', 1],
      ['devices', 1],
    ]);
    const lines = formatDryRunSummary(report, ASCII_SYMBOLS);
    expect(lines).toContain(
      '  [!] 1 folders below --max-depth not listed (their content is not counted)',
    );

    const deeper = fixtureLister();
    await walkDrive(['my-files'], deeper.list, { sleep: () => Promise.resolve(), maxDepth: 1 });
    expect(deeper.calls).toEqual(['/my-files', '/my-files/Notes']);
  });

  it('reports progress after every list call: folders listed and pending, files, bytes', async () => {
    const seen: unknown[] = [];
    await walkDrive(['my-files'], fixtureLister().list, {
      sleep: () => Promise.resolve(),
      onProgress: (progress) => seen.push({ ...progress }),
    });
    // pendingFolders: found but not listed yet (a lower bound while the walk goes on).
    expect(seen).toEqual([
      { listCalls: 1, files: 1, docs: 0, sheets: 1, bytes: 1203344, pendingFolders: 1 },
      { listCalls: 2, files: 2, docs: 1, sheets: 1, bytes: 1203464, pendingFolders: 1 },
      { listCalls: 3, files: 2, docs: 1, sheets: 1, bytes: 1203464, pendingFolders: 0 },
    ]);
  });

  it('enumerates shared-with-me when selected, sequentially and by UID below the root', async () => {
    const tree: Record<string, unknown[]> = {
      ...TREE,
      '/shared-with-me': SHARED_ROOTS,
      '/shared-with-me/Team': [SHARED_DOC],
    };
    const calls: string[] = [];
    const report = await walkDrive(
      ['shared-with-me'],
      (remotePath) => {
        calls.push(remotePath);
        return Promise.resolve(tree[remotePath] ?? []);
      },
      { sleep: () => Promise.resolve() },
    );
    expect(calls).toEqual(['/shared-with-me', '/shared-with-me/Team']);
    expect(report.sections[0]).toMatchObject({
      section: 'shared-with-me',
      sharedRoots: 1,
      docs: 1,
      manualRoots: 0,
    });
    expect(report.queue[0]).toMatchObject({
      sectionPath: 'shared-with-me',
      relativePath: 'Team/Team/Plan',
      kind: 'doc',
    });
    expect(report.notEnumerated).toEqual([]);
  });

  it('prints counts, and paths only with --verbose', async () => {
    const report = await walkDrive(['my-files', 'devices'], fixtureLister().list, {
      sleep: () => Promise.resolve(),
    });
    const quiet = formatDryRunSummary(report, ASCII_SYMBOLS);
    expect(quiet).toContain('Docs: 2');
    expect(quiet).toContain('Sheets: 1');
    expect(quiet).toContain('  [!] 1 entries with unreadable names skipped');
    expect(quiet.join('\n')).not.toContain('Meeting notes');
    const verbose = formatDryRunSummary(report, ASCII_SYMBOLS, true);
    expect(verbose).toContain('  - [doc] my-files/Notes/Meeting notes');
  });
});

const node = (uid: string, name: string, extra: Record<string, unknown> = {}) => ({
  uid,
  name: { ok: true, value: name },
  keyAuthor: { ok: true, value: 'alice@example.com' },
  nameAuthor: { ok: true, value: 'alice@example.com' },
  directRole: 'viewer',
  ownedBy: { email: 'alice@example.com' },
  type: 'folder',
  isShared: true,
  isSharedByUrl: false,
  creationTime: '2026-06-16T11:27:35.000Z',
  modificationTime: '2026-06-16T11:27:35.000Z',
  ...extra,
});
const SHARED_ROOTS = [node('aliceVolume00000000001~aliceLink0000000000001', 'Team')];
const SHARED_DOC = node('aliceVolume00000000001~aliceLink0000000000002', 'Plan', {
  type: 'file',
  mediaType: 'application/vnd.proton.doc',
});

describe('helpers', () => {
  it('reads sizes and device names defensively', () => {
    expect(nodeSize({ activeRevision: { claimedSize: 5 }, totalStorageSize: 9 })).toBe(5);
    expect(nodeSize({ totalStorageSize: 9 })).toBe(9);
    expect(nodeSize({ size: -1 })).toBeUndefined();
    expect(deviceName({ name: 'Desk' })).toBe('Desk');
    expect(deviceName({ name: { ok: false, error: 'x' } })).toBeUndefined();
  });

  it('lists through filesystem list and fails on a non-zero exit without echoing the path', async () => {
    const argv: string[][] = [];
    const run: RunProtonCli = (_binary, args) => {
      argv.push([...args]);
      return Promise.resolve(
        args[2] === '/my-files/Secret'
          ? { code: 1, signal: null, stdout: '' }
          : { code: 0, signal: null, stdout: '[\n{"a":1}\n]\n' },
      );
    };
    const list = createCliLister('/bin/pd', run);
    await expect(list('/my-files')).resolves.toEqual([{ a: 1 }]);
    await expect(list('/my-files/Secret')).rejects.toThrow(/exit code 1/);
    await expect(list('/my-files/Secret')).rejects.not.toThrow(/Secret/);
    expect(argv[0]).toEqual(['filesystem', 'list', '/my-files']);
  });

  it('paces list calls: a pause before every call but the first, and counts calls', async () => {
    const sleep = vi.fn(() => Promise.resolve());
    const counts: number[] = [];
    const lister = pacedLister(() => Promise.resolve([]), {
      sleep,
      delayMs: 50,
      onCall: (n) => counts.push(n),
    });
    await lister.list('/a');
    await lister.list('/b');
    await expect(
      pacedLister(() => Promise.reject(new Error('x')), { onCall: (n) => counts.push(n) }).list(
        '/c',
      ),
    ).rejects.toThrow('x');
    expect(sleep.mock.calls).toEqual([[50]]);
    expect(lister.calls).toBe(2);
    expect(counts).toEqual([1, 2, 1]);
  });

  it('resolves a path to a uid with filesystem info (real-shape output), null on failure', async () => {
    const info = readFileSync(
      new URL('../fixtures/real/filesystem-info-my-files.json', import.meta.url),
      'utf8',
    );
    const argv: string[][] = [];
    const ok: RunProtonCli = (_binary, args) => {
      argv.push([...args]);
      return Promise.resolve({ code: 0, signal: null, stdout: info });
    };
    await expect(createCliUidResolver('/bin/pd', ok)('/my-files')).resolves.toBe(
      'RealShapeVol0000000001~RealShapeLnk0000000001',
    );
    expect(argv).toEqual([['filesystem', 'info', '/my-files']]);
    const failing: RunProtonCli = () => Promise.resolve({ code: 1, signal: null, stdout: '' });
    await expect(createCliUidResolver('/bin/pd', failing)('/x')).resolves.toBeNull();
    const garbage: RunProtonCli = () => Promise.resolve({ code: 0, signal: null, stdout: '{}' });
    await expect(createCliUidResolver('/bin/pd', garbage)('/x')).resolves.toBeNull();
  });
});
