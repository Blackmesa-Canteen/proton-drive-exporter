import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { parseStreamedJsonArray } from '../../src/protonCli/spawn.js';
import { formatTrashSummary } from '../../src/report/summary.js';
import { inventoryTrash, summariseTrash, trashEntryOf } from '../../src/takeout/trash.js';
import { ASCII_SYMBOLS } from '../../src/tui/symbols.js';

const REAL_FOLDER = parseStreamedJsonArray(
  readFileSync(
    new URL('../fixtures/real/filesystem-list-folder-by-uid.stdout.txt', import.meta.url),
    'utf8',
  ),
)[0] as Record<string, unknown>;
const REAL_EMPTY = readFileSync(
  new URL('../fixtures/real/filesystem-list-empty.stdout.txt', import.meta.url),
  'utf8',
);

const trashedFile = {
  ...REAL_FOLDER,
  uid: 'RealShapeVol0000000001~TrashedLink00000000001',
  name: { ok: true, value: 'old report.pdf' },
  type: 'file',
  mediaType: 'application/pdf',
  folder: undefined,
  trashTime: '2026-11-01T10:00:00.000Z',
  activeRevision: { claimedSize: 2048, storageSize: 2100 },
};

const temps: string[] = [];
afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('trashEntryOf', () => {
  it('keeps uid, type, mediaType, sizes and trash time when present, and the name', () => {
    expect(trashEntryOf(trashedFile)).toEqual({
      matchesSchema: true,
      item: {
        uid: 'RealShapeVol0000000001~TrashedLink00000000001',
        name: 'old report.pdf',
        type: 'file',
        owner: '<redacted>',
        mediaType: 'application/pdf',
        trashTime: '2026-11-01T10:00:00.000Z',
        claimedSize: 2048,
        storageSize: 2100,
        creationTime: REAL_FOLDER.creationTime,
        modificationTime: REAL_FOLDER.modificationTime,
      },
    });
  });

  it('a real-shape folder has no mediaType or sizes; an unreadable name is null', () => {
    const entry = trashEntryOf({ ...REAL_FOLDER, name: { ok: false, error: 'x' } });
    expect(entry?.item.name).toBeNull();
    expect(entry?.item).not.toHaveProperty('mediaType');
    expect(entry?.item).not.toHaveProperty('claimedSize');
  });

  it('is lenient: keeps an unexpected shape with a uid, drops elements without one', () => {
    expect(trashEntryOf({ uid: 'a~b', type: 'file' })).toEqual({
      matchesSchema: false,
      item: { uid: 'a~b', name: null, type: 'file', owner: null },
    });
    expect(trashEntryOf({ name: 'x' })).toBeNull();
    expect(trashEntryOf('x')).toBeNull();
  });
});

describe('inventoryTrash', () => {
  it('lists /trash then /photos-trash and writes both inventories (nothing downloaded)', async () => {
    const out = await mkdtemp(path.join(os.tmpdir(), 'pde-trash-'));
    temps.push(out);
    const calls: string[] = [];
    const inventories = await inventoryTrash(
      (remotePath) => {
        calls.push(remotePath);
        return Promise.resolve(
          remotePath === '/trash'
            ? [trashedFile, { uid: 'odd~shape' }, 42]
            : parseStreamedJsonArray(REAL_EMPTY),
        );
      },
      out,
      new Date('2026-12-08T10:00:00Z'),
    );
    expect(calls).toEqual(['/trash', '/photos-trash']);
    const trash = JSON.parse(
      await readFile(path.join(out, 'trash', 'inventory.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(trash).toMatchObject({
      exporterTrashInventoryVersion: 1,
      remotePath: '/trash',
      listingError: null,
      invalidEntries: 1,
      droppedEntries: 1,
    });
    expect((trash.items as { name: string | null }[]).map((i) => i.name)).toEqual([
      'old report.pdf',
      null,
    ]);
    expect(String(trash.note)).toContain('nothing was downloaded or restored');
    expect((await stat(path.join(out, 'photos-trash', 'inventory.json'))).mode & 0o777).toBe(0o600);
    expect(summariseTrash(inventories)).toEqual({
      sections: [
        { remotePath: '/trash', file: 'trash/inventory.json', items: 2, listingError: false },
        {
          remotePath: '/photos-trash',
          file: 'photos-trash/inventory.json',
          items: 0,
          listingError: false,
        },
      ],
      items: 2,
    });
  });

  it('records a failed listing in the inventory instead of throwing', async () => {
    const out = await mkdtemp(path.join(os.tmpdir(), 'pde-trash-'));
    temps.push(out);
    const inventories = await inventoryTrash(
      (remotePath) =>
        remotePath === '/photos-trash'
          ? Promise.reject(new Error('exit code 1'))
          : Promise.resolve([]),
      out,
      new Date(),
    );
    expect(inventories[1]?.listingError).toBe('exit code 1');
    const summary = summariseTrash(inventories);
    const lines = formatTrashSummary(summary, ASCII_SYMBOLS);
    expect(lines).toContain('/photos-trash: [x] could not be listed (photos-trash/inventory.json)');
    expect(lines).toContain('The trash is empty.');
  });

  it('summary tells the user to restore in the web app, and never prints names', () => {
    const lines = formatTrashSummary(
      {
        sections: [
          { remotePath: '/trash', file: 'trash/inventory.json', items: 3, listingError: false },
        ],
        items: 3,
      },
      ASCII_SYMBOLS,
    );
    expect(lines).toEqual([
      '/trash: 3 items (trash/inventory.json)',
      '',
      'Inventory only: nothing in the trash was downloaded or restored.',
      'If anything there matters, restore it in the Proton web app and run this tool again.',
    ]);
  });
});
