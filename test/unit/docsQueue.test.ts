import { readFileSync } from 'node:fs';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RunProtonCli } from '../../src/preflight/probes.js';
import { DOCS_SKIP_REASON, RunManifestSchema } from '../../src/protonCli/manifest.js';
import {
  SectionManifestError,
  collectDocsQueue,
  createInfoKindResolver,
  normaliseRelativePath,
  readSectionManifests,
  remotePathFor,
  type KindResolver,
  type SectionManifestEntry,
} from '../../src/takeout/index.js';

const FIXTURE_OUT = fileURLToPath(new URL('../fixtures/takeout', import.meta.url));
const RUN_MANIFEST = RunManifestSchema.parse(
  JSON.parse(readFileSync(path.join(FIXTURE_OUT, 'manifest.json'), 'utf8')),
);

const temps: string[] = [];
async function tempCopy(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pde-manifests-'));
  temps.push(dir);
  await cp(FIXTURE_OUT, dir, { recursive: true });
  return dir;
}
afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('readSectionManifests', () => {
  it('reads and validates every section of the run manifest', async () => {
    const result = await readSectionManifests(FIXTURE_OUT, RUN_MANIFEST);
    expect(result.missing).toEqual([]);
    expect(result.sections.map((s) => [s.section, s.manifestPath])).toEqual([
      ['my-files', 'my-files/manifest.json'],
      ['devices', 'devices/manifest.json'],
      ['photos', 'photos/manifest.json'],
    ]);
    expect(result.sections[0]?.manifest.skippedItems).toHaveLength(3);
  });

  it('reports missing section manifests and skips revisions', async () => {
    const dir = await tempCopy();
    await rm(path.join(dir, 'photos'), { recursive: true });
    const result = await readSectionManifests(dir, {
      included: ['my-files', 'photos', 'revisions'],
      sections: {},
    });
    expect(result.sections.map((s) => s.section)).toEqual(['my-files']);
    expect(result.missing).toEqual(['photos']);
  });

  it('throws on invalid JSON, a wrong shape, or a section name that is not a plain folder', async () => {
    const dir = await tempCopy();
    await writeFile(path.join(dir, 'photos', 'manifest.json'), '{not json');
    await expect(
      readSectionManifests(dir, { included: ['photos'], sections: {} }),
    ).rejects.toBeInstanceOf(SectionManifestError);
    await writeFile(path.join(dir, 'photos', 'manifest.json'), '{"items":[]}');
    await expect(readSectionManifests(dir, { included: ['photos'], sections: {} })).rejects.toThrow(
      /does not match/,
    );
    await expect(readSectionManifests(dir, { included: ['../etc'], sections: {} })).rejects.toThrow(
      /invalid section/,
    );
  });
});

describe('remote paths', () => {
  it('normalises relative paths', () => {
    expect(normaliseRelativePath('./Notes//Meeting notes')).toBe('Notes/Meeting notes');
    expect(normaliseRelativePath('/Notes\\Sub\\x')).toBe('Notes/Sub/x');
  });

  it('builds /my-files and /devices/<device> paths with the original name', () => {
    expect(remotePathFor('my-files', 'Notes/Meeting notes', 'Meeting notes')).toBe(
      '/my-files/Notes/Meeting notes',
    );
    expect(remotePathFor('my-files', 'Notes/Meeting_notes', 'Meeting:notes')).toBe(
      '/my-files/Notes/Meeting:notes',
    );
    expect(remotePathFor('devices', 'Laptop/Projects/Roadmap', 'Roadmap')).toBe(
      '/devices/Laptop/Projects/Roadmap',
    );
    expect(remotePathFor('devices', 'Roadmap', 'Roadmap')).toBeNull();
    expect(remotePathFor('photos', 'x', 'x')).toBeNull();
  });
});

describe('collectDocsQueue', () => {
  async function fixtureSections(): Promise<SectionManifestEntry[]> {
    return (await readSectionManifests(FIXTURE_OUT, RUN_MANIFEST)).sections;
  }

  it('queues every Docs/Sheets skipped item, resolving kinds one at a time', async () => {
    const kinds: Record<string, 'doc' | 'sheet' | { kind: 'sheet'; modifiedAt: string }> = {
      '/my-files/Notes/Meeting notes': 'doc',
      '/my-files/Budget 2026': { kind: 'sheet', modifiedAt: '2026-12-01T08:00:00.000Z' },
    };
    const resolveKind = vi.fn<KindResolver>((target) =>
      target.remotePath in kinds
        ? Promise.resolve(kinds[target.remotePath] ?? 'unknown')
        : Promise.reject(new Error('not found')),
    );
    const sleep = vi.fn(() => Promise.resolve());

    const { queue, invalid } = await collectDocsQueue(await fixtureSections(), {
      resolveKind,
      sleep,
    });

    expect(invalid).toEqual([]);
    expect(queue).toEqual([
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
        uid: 'fakeVolume0001==~fakeLink0004==',
        volumeId: 'fakeVolume0001==',
        linkId: 'fakeLink0004==',
        sectionPath: 'my-files',
        relativePath: 'Budget 2026',
        originalName: 'Budget 2026',
        kind: 'sheet',
        modifiedAt: '2026-12-01T08:00:00.000Z',
      },
      {
        uid: 'fakeVolume0002==~fakeLink0101==',
        volumeId: 'fakeVolume0002==',
        linkId: 'fakeLink0101==',
        sectionPath: 'devices',
        relativePath: 'Laptop/Projects/Roadmap',
        originalName: 'Roadmap',
        kind: 'unknown',
      },
    ]);
    expect(resolveKind.mock.calls.map(([target]) => target.remotePath)).toEqual([
      '/my-files/Notes/Meeting notes',
      '/my-files/Budget 2026',
      '/devices/Laptop/Projects/Roadmap',
    ]);
    expect(sleep.mock.calls).toEqual([[200], [200]]);
  });

  it('defaults every kind to unknown without a resolver and keeps invalid uids aside', async () => {
    const sections: SectionManifestEntry[] = [
      {
        section: 'my-files',
        manifestPath: 'my-files/manifest.json',
        manifest: {
          items: [],
          errors: [],
          skippedItems: [
            { path: 'a', uid: 'not-a-uid', originalName: 'a', reason: DOCS_SKIP_REASON },
            { path: 'b', uid: 'v~l', originalName: 'b', reason: DOCS_SKIP_REASON },
            { path: 'c', uid: 'v~m', originalName: 'c', reason: 'Something else.' },
          ],
        },
      },
    ];
    const { queue, invalid } = await collectDocsQueue(sections);
    expect(queue.map((doc) => [doc.uid, doc.kind])).toEqual([['v~l', 'unknown']]);
    expect(invalid.map((item) => item.uid)).toEqual(['not-a-uid']);
  });
});

describe('createInfoKindResolver', () => {
  function stubInfo(code: number, stdout: string): RunProtonCli & { argv: string[][] } {
    const argv: string[][] = [];
    const run: RunProtonCli = (_binary, args) => {
      argv.push([...args]);
      return Promise.resolve({ code, signal: null, stdout });
    };
    return Object.assign(run, { argv });
  }
  const target = { uid: 'v~l', section: 'my-files', remotePath: '/my-files/Budget 2026' };
  /** The real `filesystem info --json` shape (redacted fixture), as a file node. */
  const REAL_INFO = JSON.parse(
    readFileSync(
      new URL('../fixtures/real/filesystem-info-my-files.json', import.meta.url),
      'utf8',
    ),
  ) as Record<string, unknown>;
  const info = (fields: Record<string, unknown>) =>
    JSON.stringify({ ...REAL_INFO, type: 'file', folder: undefined, ...fields }, null, 2);

  it('runs filesystem info and maps mediaType and modificationTime (real-shape output)', async () => {
    const run = stubInfo(
      0,
      info({
        uid: 'v~l',
        mediaType: 'application/vnd.proton.sheet',
        modificationTime: '2026-12-08T02:02:01.000Z',
      }),
    );
    await expect(createInfoKindResolver('/bin/pd', run)(target)).resolves.toEqual({
      kind: 'sheet',
      modifiedAt: '2026-12-08T02:02:01.000Z',
    });
    expect(run.argv).toEqual([['filesystem', 'info', '/my-files/Budget 2026']]);
    const doc = stubInfo(0, info({ uid: 'v~l', mediaType: 'application/vnd.proton.doc' }));
    await expect(createInfoKindResolver('/bin/pd', doc)(target)).resolves.toEqual({
      kind: 'doc',
      modifiedAt: REAL_INFO.modificationTime,
    });
  });

  it.each([
    ['a failed call', 1, ''],
    ['non-JSON output', 0, 'oops'],
    [
      'another node at that path',
      0,
      info({ uid: 'v~other', mediaType: 'application/vnd.proton.doc' }),
    ],
    ['a regular file', 0, info({ uid: 'v~l', mediaType: 'text/plain' })],
    ['a folder (no mediaType)', 0, info({ uid: 'v~l', type: 'folder' })],
    [
      'output that is not the verified node shape',
      0,
      '{"node":{"uid":"v~l","mediaType":"application/vnd.proton.doc"}}',
    ],
  ])('gives unknown for %s', async (_label, code, stdout) => {
    await expect(
      createInfoKindResolver('/bin/pd', stubInfo(code, stdout))(target),
    ).resolves.toMatchObject({ kind: 'unknown' });
  });

  it('gives no time when the path resolved to another node', async () => {
    const other = stubInfo(0, info({ uid: 'v~other', mediaType: 'application/vnd.proton.doc' }));
    await expect(createInfoKindResolver('/bin/pd', other)(target)).resolves.toEqual({
      kind: 'unknown',
    });
  });
});
