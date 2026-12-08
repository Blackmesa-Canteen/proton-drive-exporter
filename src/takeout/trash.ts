import path from 'node:path';

import { NodeEntitySchema } from '../protonCli/manifest.js';
import { writeJsonAtomic } from '../util/fs.js';
import type { ListChildren } from './listing.js';

/**
 * Trash inventory (docs/history/PLAN.md 3.1b, `--include trash`): `filesystem list /trash` and
 * `/photos-trash` (top level only; the CLI cannot browse trashed folders). Nothing is downloaded
 * or restored: restoring is a write, and downloading would need our own SDK session.
 */

export const TRASH_SECTIONS = [
  { remotePath: '/trash', folder: 'trash' },
  { remotePath: '/photos-trash', folder: 'photos-trash' },
] as const;

export interface TrashItem {
  uid: string;
  /** The user's own data: written to the inventory file, never logged. Null when unreadable. */
  name: string | null;
  type: string;
  owner: string | null;
  /** Optional fields: present only when the CLI prints them (UNVERIFIED: no trashed node seen). */
  mediaType?: string;
  trashTime?: string;
  claimedSize?: number;
  storageSize?: number;
  totalStorageSize?: number;
  creationTime?: string;
  modificationTime?: string;
}

export interface TrashInventory {
  remotePath: string;
  /** Inventory file relative to the output folder. */
  file: string;
  items: TrashItem[];
  /** Entries that did not match the node schema (still listed when they have a uid). */
  invalidEntries: number;
  /** Elements without a uid (not listed). */
  droppedEntries: number;
  /** Set when the listing failed; `items` is then empty. */
  listingError: string | null;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export interface TrashEntry {
  item: TrashItem;
  /** False when the element did not match the verified node schema (fields may be missing). */
  matchesSchema: boolean;
}

/**
 * One inventory entry from a raw `filesystem list` element. Lenient on purpose: the inventory is
 * the user's record of what is in the trash, so an element that does not match the node schema is
 * still kept as long as it has a uid. Null only for elements without a uid. Pure.
 */
export function trashEntryOf(raw: unknown): TrashEntry | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const uid = stringField(record, 'uid');
  if (uid === undefined) return null;
  const name =
    typeof record.name === 'object' && record.name !== null
      ? (record.name as Record<string, unknown>)
      : {};
  const owner =
    typeof record.ownedBy === 'object' && record.ownedBy !== null
      ? (record.ownedBy as Record<string, unknown>)
      : {};
  const revision =
    typeof record.activeRevision === 'object' && record.activeRevision !== null
      ? (record.activeRevision as Record<string, unknown>)
      : {};
  const optional = {
    mediaType: stringField(record, 'mediaType'),
    trashTime: stringField(record, 'trashTime'),
    claimedSize: finiteNumber(revision.claimedSize),
    storageSize: finiteNumber(revision.storageSize),
    totalStorageSize: finiteNumber(record.totalStorageSize),
    creationTime: stringField(record, 'creationTime'),
    modificationTime: stringField(record, 'modificationTime'),
  };
  const item: TrashItem = {
    uid,
    name: name.ok === true && typeof name.value === 'string' ? name.value : null,
    type: stringField(record, 'type') ?? 'unknown',
    owner: stringField(owner, 'email') ?? null,
    ...(Object.fromEntries(
      Object.entries(optional).filter(([, value]) => value !== undefined),
    ) as Partial<TrashItem>),
  };
  return { item, matchesSchema: NodeEntitySchema.safeParse(raw).success };
}

/**
 * Lists both trash sections, one call at a time, and writes `<out>/trash/inventory.json` and
 * `<out>/photos-trash/inventory.json`. A failed listing is recorded in its inventory.
 */
export async function inventoryTrash(
  list: ListChildren,
  outDir: string,
  createdAt: Date,
): Promise<TrashInventory[]> {
  const inventories: TrashInventory[] = [];
  for (const section of TRASH_SECTIONS) {
    const inventory: TrashInventory = {
      remotePath: section.remotePath,
      file: `${section.folder}/inventory.json`,
      items: [],
      invalidEntries: 0,
      droppedEntries: 0,
      listingError: null,
    };
    try {
      for (const raw of await list(section.remotePath)) {
        const entry = trashEntryOf(raw);
        if (entry === null) {
          inventory.droppedEntries += 1;
          continue;
        }
        if (!entry.matchesSchema) inventory.invalidEntries += 1;
        inventory.items.push(entry.item);
      }
    } catch (error) {
      inventory.listingError = (error as Error).message;
    }
    await writeJsonAtomic(path.join(outDir, section.folder, 'inventory.json'), {
      exporterTrashInventoryVersion: 1,
      createdAt: createdAt.toISOString(),
      remotePath: inventory.remotePath,
      note:
        'Inventory only: nothing was downloaded or restored. To keep an item, restore it in the ' +
        'Proton web app and run proton-drive-exporter again.',
      listingError: inventory.listingError,
      invalidEntries: inventory.invalidEntries,
      droppedEntries: inventory.droppedEntries,
      items: inventory.items,
    });
    inventories.push(inventory);
  }
  return inventories;
}

export interface TrashSummary {
  sections: { remotePath: string; file: string; items: number; listingError: boolean }[];
  items: number;
}

/** Counts only, for exporter-manifest.json and the summary. Pure. */
export function summariseTrash(inventories: readonly TrashInventory[]): TrashSummary {
  return {
    sections: inventories.map((inventory) => ({
      remotePath: inventory.remotePath,
      file: inventory.file,
      items: inventory.items.length,
      listingError: inventory.listingError !== null,
    })),
    items: inventories.reduce((sum, inventory) => sum + inventory.items.length, 0),
  };
}
