import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  DOCS_SKIP_REASON,
  InvalidNodeUidError,
  NodeEntitySchema,
  RunManifestSchema,
  SectionManifestSchema,
  TakeoutNodeManifestSchema,
  cliNodeName,
  isDocsSkippedItem,
  isProtonDoc,
  isProtonSheet,
  splitNodeUid,
} from '../../src/protonCli/manifest.js';
import {
  cliLocalSegment,
  escapeRemoteSegment,
  isCliNodeUid,
  looksGlobbed,
} from '../../src/protonCli/paths.js';
import { parseStreamedJsonArray } from '../../src/protonCli/spawn.js';

function readFixture(relative: string): unknown {
  return JSON.parse(readFileSync(new URL(`../fixtures/${relative}`, import.meta.url), 'utf8'));
}

describe('DOCS_SKIP_REASON', () => {
  it('matches the official CLI message exactly', () => {
    expect(DOCS_SKIP_REASON).toBe('Docs or Sheets are not supported in takeout.');
  });
});

describe('splitNodeUid', () => {
  it('splits volumeId~linkId', () => {
    expect(splitNodeUid('fakeVolume0001==~fakeLink0003==')).toEqual({
      volumeId: 'fakeVolume0001==',
      linkId: 'fakeLink0003==',
    });
  });

  it.each(['', 'noSeparator', 'a~b~c', '~link', 'volume~', '~'])('rejects %j', (uid) => {
    expect(() => splitNodeUid(uid)).toThrow(InvalidNodeUidError);
  });

  it('does not echo the UID in the error message', () => {
    let message = '';
    try {
      splitNodeUid('secretVolume~secretLink~x');
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('Invalid node UID');
    expect(message).not.toContain('secret');
  });
});

describe('run manifest', () => {
  it('parses the fixture', () => {
    const manifest = RunManifestSchema.parse(readFixture('takeout/manifest.json'));
    expect(manifest.version).toBe(1);
    expect(manifest.cliVersion).toBe('0.9.0');
    expect(manifest.included).toEqual(['my-files', 'devices', 'photos']);
  });

  it('rejects an unknown manifest version', () => {
    const manifest = readFixture('takeout/manifest.json') as Record<string, unknown>;
    expect(RunManifestSchema.safeParse({ ...manifest, version: 2 }).success).toBe(false);
  });
});

describe('section manifest', () => {
  const manifest = SectionManifestSchema.parse(readFixture('takeout/my-files/manifest.json'));

  it('parses items, skipped items and errors', () => {
    expect(manifest.items).toHaveLength(2);
    expect(manifest.skippedItems).toHaveLength(3);
    expect(manifest.errors).toHaveLength(1);
  });

  it('finds the Docs and Sheets skipped by takeout', () => {
    const docs = manifest.skippedItems.filter(isDocsSkippedItem);
    expect(docs.map((item) => item.originalName)).toEqual(['Meeting notes', 'Budget 2026']);
  });

  it('keeps skipped items with other reasons out of the Docs queue', () => {
    const other = manifest.skippedItems.filter((item) => !isDocsSkippedItem(item));
    expect(other).toHaveLength(1);
    expect(other[0]?.error).toEqual({ message: 'Failed to decrypt node name' });
  });

  it('rejects a skipped item without a uid', () => {
    const broken = {
      items: [],
      skippedItems: [{ path: 'x', originalName: 'x', reason: DOCS_SKIP_REASON }],
      errors: [],
    };
    expect(SectionManifestSchema.safeParse(broken).success).toBe(false);
  });
});

describe('NodeEntity', () => {
  const stdout = readFileSync(
    new URL('../fixtures/filesystem-list.stdout.txt', import.meta.url),
    'utf8',
  );
  const nodes = parseStreamedJsonArray(stdout).map((node) => NodeEntitySchema.parse(node));

  it('parses nodes from filesystem list output, including undecryptable names', () => {
    expect(nodes).toHaveLength(3);
    expect(nodes[0]?.name).toEqual({ ok: true, value: 'Meeting notes' });
    expect(nodes[2]?.name.ok).toBe(false);
    expect(nodes[0]?.ownedBy?.email).toBe('owner@example.com');
  });

  it('classifies Docs and Sheets by media type', () => {
    expect(nodes.map((node) => [isProtonDoc(node), isProtonSheet(node)])).toEqual([
      [true, false],
      [false, true],
      [false, false],
    ]);
  });

  it('rejects a node without a uid', () => {
    expect(
      NodeEntitySchema.safeParse({ name: { ok: true, value: 'x' }, type: 'file' }).success,
    ).toBe(false);
  });
});

describe('real-shape fixtures (proton-drive 0.9.0, redacted)', () => {
  const real = (file: string) =>
    readFileSync(new URL(`../fixtures/real/${file}`, import.meta.url), 'utf8');

  it('parses filesystem info of the My files root: one object, no parentUid, no mediaType', () => {
    const node = NodeEntitySchema.parse(JSON.parse(real('filesystem-info-my-files.json')));
    expect(node.type).toBe('folder');
    expect(node.parentUid).toBeUndefined();
    expect(node.mediaType).toBeUndefined();
    expect(node.folder).toEqual({ isImported: false });
    expect(node.directRole).toBe('admin');
    // Extra fields pass through (loose schema).
    expect(node).toHaveProperty('deprecatedShareId', '<redacted>');
  });

  it('parses every streamed listing element, including folder.claimedModificationTime', () => {
    for (const file of [
      'filesystem-list-my-files.stdout.txt',
      'filesystem-list-folder-by-uid.stdout.txt',
    ]) {
      const nodes = parseStreamedJsonArray(real(file)).map((n) => NodeEntitySchema.parse(n));
      expect(nodes.length).toBeGreaterThan(0);
      for (const node of nodes) {
        expect(node.type).toBe('folder');
        expect(node.parentUid).toBeDefined();
        expect(() => splitNodeUid(node.uid)).not.toThrow();
        expect(isCliNodeUid(node.uid)).toBe(true);
      }
    }
    expect(parseStreamedJsonArray(real('filesystem-list-empty.stdout.txt'))).toEqual([]);
  });

  it('contains no names, e-mail addresses or real IDs', () => {
    const all = [
      'filesystem-info-my-files.json',
      'filesystem-list-my-files.stdout.txt',
      'filesystem-list-folder-by-uid.stdout.txt',
    ]
      .map(real)
      .join('\n');
    expect(all).not.toMatch(/@/);
    const values = [...all.matchAll(/"(?:value|email|deprecatedShareId)":\s*"([^"]*)"/g)].map(
      (m) => m[1],
    );
    expect(values.length).toBeGreaterThan(10);
    expect(new Set(values)).toEqual(new Set(['<redacted>']));
    const uids = [...all.matchAll(/"(?:uid|parentUid)":\s*"([^"]+)"/g)].map((m) => m[1]);
    expect(uids.length).toBeGreaterThan(5);
    expect(uids.every((u) => /^RealShapeVol\d+~RealShapeLnk\d+$/.test(u ?? ''))).toBe(true);
  });

  it('rejects uppercase types and missing verified fields', () => {
    const node = JSON.parse(real('filesystem-info-my-files.json')) as Record<string, unknown>;
    expect(NodeEntitySchema.safeParse({ ...node, type: 'Folder' }).success).toBe(false);
    expect(NodeEntitySchema.safeParse({ ...node, isShared: undefined }).success).toBe(false);
    expect(NodeEntitySchema.safeParse({ ...node, creationTime: 'yesterday' }).success).toBe(false);
    expect(
      NodeEntitySchema.safeParse({ ...node, keyAuthor: { ok: true, value: null } }).success,
    ).toBe(true);
  });
});

describe('takeout manifest shapes (upstream cli/v0.9.0)', () => {
  it('accepts a skipped item whose name could not be decrypted (originalName null)', () => {
    const parsed = SectionManifestSchema.parse({
      items: [{ originalName: null, error: 'Error: x', path: 'a', uid: 'v~l' }],
      skippedItems: [{ originalName: null, path: 'b', uid: 'v~m', reason: DOCS_SKIP_REASON }],
      errors: [{ error: 'section-level error' }],
    });
    expect(parsed.skippedItems[0]?.originalName).toBeNull();
  });

  it('parses a per-file manifest (no size recorded)', () => {
    const parsed = TakeoutNodeManifestSchema.parse({
      originalName: 'a.pdf',
      uid: 'v~l',
      keyAuthor: { email: null, verified: true },
      nameAuthor: { email: 'a@example.com', verified: false, error: 'x' },
      latestRevision: { uid: 'v~r', creationTime: '2026-01-01T00:00:00.000Z', path: './a.pdf' },
    });
    expect(parsed.latestRevision?.path).toBe('./a.pdf');
  });
});

describe('CLI path rules', () => {
  it('names a node like the CLI: the name, or the uid when unreadable or empty', () => {
    expect(cliNodeName({ uid: 'v~l', name: { ok: true, value: 'Doc' } })).toBe('Doc');
    expect(cliNodeName({ uid: 'v~l', name: { ok: true, value: '' } })).toBe('v~l');
    expect(cliNodeName({ uid: 'v~l', name: { ok: false, error: 'x' } })).toBe('v~l');
  });

  it('recognises CLI node UIDs', () => {
    expect(isCliNodeUid(`${'a'.repeat(22)}~${'b'.repeat(22)}`)).toBe(true);
    expect(isCliNodeUid(`${'a'.repeat(88)}~${'b'.repeat(22)}`)).toBe(true);
    expect(isCliNodeUid('fakeVolume0001==~fakeLink0003==')).toBe(false);
    expect(isCliNodeUid('Documents')).toBe(false);
  });

  it('escapes "/" in remote segments and refuses unparseable ones', () => {
    expect(escapeRemoteSegment('a/b')).toBe('a\\/b');
    expect(escapeRemoteSegment('a\\b')).toBe('a\\b');
    expect(escapeRemoteSegment('trailing\\')).toBeNull();
    expect(escapeRemoteSegment('line\nbreak')).toBeNull();
    expect(escapeRemoteSegment('')).toBeNull();
  });

  it('predicts local names like filesystem download, and spots glob characters', () => {
    expect(cliLocalSegment('a:b<c>|d?*e"f\\g/h')).toBe('a_b_c__d__e_f_g_h');
    expect(cliLocalSegment('.')).toBe('_');
    expect(cliLocalSegment('..')).toBe('__');
    expect(cliLocalSegment('')).toBe('_');
    expect(looksGlobbed('/home/u/out[1]')).toBe(true);
    expect(looksGlobbed('/home/u/out')).toBe(false);
  });
});
