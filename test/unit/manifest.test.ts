import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  DOCS_SKIP_REASON,
  InvalidNodeUidError,
  NodeEntitySchema,
  RunManifestSchema,
  SectionManifestSchema,
  isDocsSkippedItem,
  isProtonDoc,
  isProtonSheet,
  splitNodeUid,
} from '../../src/protonCli/manifest.js';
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
