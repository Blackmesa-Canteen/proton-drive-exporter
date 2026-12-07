import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { formatDryRunSummary } from '../../src/report/summary.js';
import {
  createCliLister,
  deviceName,
  nodeSize,
  walkDrive,
  type ListChildren,
} from '../../src/takeout/dryRun.js';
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
      },
      {
        uid: 'fakeVolume0001==~fakeLink0003==',
        volumeId: 'fakeVolume0001==',
        linkId: 'fakeLink0003==',
        sectionPath: 'my-files',
        relativePath: 'Notes/Meeting notes',
        originalName: 'Meeting notes',
        kind: 'doc',
      },
      {
        uid: 'fakeVolume0002==~fakeLink0101==',
        volumeId: 'fakeVolume0002==',
        linkId: 'fakeLink0101==',
        sectionPath: 'devices',
        relativePath: 'Laptop/Projects/Roadmap',
        originalName: 'Roadmap',
        kind: 'doc',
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
});
