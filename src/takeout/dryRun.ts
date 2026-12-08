import type { Section } from '../config.js';
import { NodeEntitySchema, splitNodeUid } from '../protonCli/manifest.js';
import type { WalkProgress } from '../tui/progress.js';
import type { Sleep } from '../util/sleep.js';
import { kindFromMediaType, type QueuedDocument } from './docsQueue.js';
import {
  claimedContent,
  nodeSize,
  pacedLister,
  type ListChildren,
  type ResolveUid,
} from './listing.js';
import { enumerateSharedWithMe, type FoundCounter } from './sharedWithMe.js';

/** Sections the dry run walks. Others are reported as not enumerated. */
export const DRY_RUN_SECTIONS = [
  'my-files',
  'devices',
  'shared-with-me',
] as const satisfies readonly Section[];
export type DryRunSection = (typeof DRY_RUN_SECTIONS)[number];

export interface DryRunSectionSummary {
  section: DryRunSection;
  /** Regular files (Docs and Sheets are counted separately). */
  files: number;
  folders: number;
  /** Sum of the sizes that were available, see `nodeSize`. */
  bytes: number;
  /** Files whose size was available. `bytes` is a lower bound when this is below `files`. */
  filesWithSize: number;
  /** Files for which Proton holds the SHA-1 the uploading app declared (`--verify` compares it). */
  filesWithSha1: number;
  docs: number;
  sheets: number;
  /** Devices walked (devices section only). */
  devices: number;
  /** Entries skipped because their name could not be decrypted or used in a path. */
  unreadableNames: number;
  /** Entries that did not match the NodeEntity schema, or Docs/Sheets with an invalid uid. */
  invalidEntries: number;
  /** Folders whose listing failed; their content is not counted. */
  listingErrors: number;
  /** Devices with the same name as an earlier one (the CLI resolves names, first match wins). */
  duplicateDeviceNames: number;
  /** Folders deeper than `--max-depth`: counted, not listed (their content is not counted). */
  foldersNotListed: number;
  /** Shared roots (shared-with-me only). */
  sharedRoots: number;
  /** Shared roots the CLI cannot address: manual download needed (shared-with-me only). */
  manualRoots: number;
}

export interface DryRunReport {
  dryRunVersion: 1;
  /** `--path`: only these Drive folders were walked (absent for a whole-account dry run). */
  scope?: string[];
  sections: DryRunSectionSummary[];
  /** Selected sections the dry run does not enumerate (photos, revisions, trash). */
  notEnumerated: Section[];
  /** `--max-depth`, or null when unlimited. */
  maxDepth: number | null;
  totals: {
    files: number;
    folders: number;
    bytes: number;
    filesWithSize: number;
    filesWithSha1: number;
    docs: number;
    sheets: number;
    listCalls: number;
  };
  queue: QueuedDocument[];
}

/** A name usable as one path segment for `filesystem list`. */
function usableName(name: string): boolean {
  // eslint-disable-next-line no-control-regex
  return name.length > 0 && name !== '.' && name !== '..' && !/[/\u0000-\u001f\u007f]/.test(name);
}

/** Device name from a `filesystem list /devices` element (UNVERIFIED shape: Result or string). */
export function deviceName(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const name = (raw as Record<string, unknown>).name;
  if (typeof name === 'string') return name;
  if (typeof name === 'object' && name !== null) {
    const result = name as Record<string, unknown>;
    if (result.ok === true && typeof result.value === 'string') return result.value;
  }
  return undefined;
}

export interface WalkOptions {
  sleep?: Sleep;
  /** Pause between consecutive list calls. Default 200 ms. */
  delayMs?: number;
  /** Called after every list call with the running totals. */
  onProgress?: (progress: WalkProgress) => void;
  /** Folder depth still listed below a section root (root = 0). Default unlimited. */
  maxDepth?: number;
  /** Used for shared roots with duplicate names (`filesystem info`). Optional. */
  resolveUid?: ResolveUid;
}

/** All counters at zero. Pure. */
export function emptySummary(section: DryRunSection): DryRunSectionSummary {
  return {
    section,
    files: 0,
    folders: 0,
    bytes: 0,
    filesWithSize: 0,
    filesWithSha1: 0,
    docs: 0,
    sheets: 0,
    devices: 0,
    unreadableNames: 0,
    invalidEntries: 0,
    listingErrors: 0,
    duplicateDeviceNames: 0,
    foldersNotListed: 0,
    sharedRoots: 0,
    manualRoots: 0,
  };
}

interface PendingFolder {
  remotePath: string;
  relativePath: string;
  depth: number;
}

/**
 * Dry run (docs/history/PLAN.md 3.0 and 12): walks `/my-files`, `/devices/<device>` and (when selected)
 * `/shared-with-me` with `filesystem list --json`, counting files, folders and bytes and queueing
 * Docs/Sheets by `mediaType`. Nothing is downloaded. One traversal per run, strictly sequential
 * (one list call in flight), with `delayMs` between calls. `maxDepth` stops descending below
 * that folder depth (a section root or device root is depth 0).
 */
export async function walkDrive(
  include: readonly Section[],
  list: ListChildren,
  options: WalkOptions = {},
): Promise<DryRunReport> {
  const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;
  const found: FoundCounter = { files: 0, docs: 0, sheets: 0 };
  const lister = pacedLister(list, {
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
    ...(options.delayMs !== undefined ? { delayMs: options.delayMs } : {}),
  });
  /** After each listing has been counted (or has failed). */
  const report = () => options.onProgress?.({ listCalls: lister.calls, ...found });
  const listPaced = lister.list;

  const queue: QueuedDocument[] = [];
  const sections: DryRunSectionSummary[] = [];

  const walkFolders = async (
    summary: DryRunSectionSummary,
    roots: PendingFolder[],
  ): Promise<void> => {
    const stack = [...roots].reverse();
    while (stack.length > 0) {
      const folder = stack.pop();
      if (folder === undefined) break;
      let children: unknown[];
      try {
        children = await listPaced(folder.remotePath);
      } catch {
        summary.listingErrors += 1;
        found.pendingFolders = stack.length;
        report();
        continue;
      }
      const subfolders: PendingFolder[] = [];
      for (const raw of children) {
        const parsed = NodeEntitySchema.safeParse(raw);
        if (!parsed.success) {
          summary.invalidEntries += 1;
          continue;
        }
        const node = parsed.data;
        if (!node.name.ok || !usableName(node.name.value)) {
          summary.unreadableNames += 1;
          continue;
        }
        const name = node.name.value;
        const relativePath = folder.relativePath ? `${folder.relativePath}/${name}` : name;
        const kind = kindFromMediaType(node.mediaType);
        if (kind !== 'unknown') {
          let ids: { volumeId: string; linkId: string };
          try {
            ids = splitNodeUid(node.uid);
          } catch {
            summary.invalidEntries += 1;
            continue;
          }
          if (kind === 'doc') {
            summary.docs += 1;
            found.docs += 1;
          } else {
            summary.sheets += 1;
            found.sheets += 1;
          }
          queue.push({
            uid: node.uid,
            ...ids,
            sectionPath: summary.section,
            relativePath,
            originalName: name,
            kind,
            modifiedAt: node.modificationTime,
          });
        } else if (node.type.toLowerCase() === 'folder') {
          summary.folders += 1;
          if (folder.depth + 1 > maxDepth) {
            summary.foldersNotListed += 1;
            continue;
          }
          subfolders.push({
            remotePath: `${folder.remotePath}/${name}`,
            relativePath,
            depth: folder.depth + 1,
          });
        } else {
          summary.files += 1;
          found.files += 1;
          const size = nodeSize(raw);
          if (size !== undefined) {
            summary.bytes += size;
            summary.filesWithSize += 1;
            found.bytes = (found.bytes ?? 0) + size;
          }
          if (claimedContent(raw).claimedSha1 !== undefined) summary.filesWithSha1 += 1;
        }
      }
      // Depth-first, children in listing order.
      stack.push(...subfolders.reverse());
      found.pendingFolders = stack.length;
      report();
    }
  };

  if (include.includes('my-files')) {
    const summary = emptySummary('my-files');
    await walkFolders(summary, [{ remotePath: '/my-files', relativePath: '', depth: 0 }]);
    sections.push(summary);
  }

  if (include.includes('devices')) {
    const summary = emptySummary('devices');
    let devices: unknown[] = [];
    try {
      devices = await listPaced('/devices');
    } catch {
      summary.listingErrors += 1;
    }
    report();
    const seen = new Set<string>();
    const roots: PendingFolder[] = [];
    for (const device of devices) {
      const name = deviceName(device);
      if (name === undefined || !usableName(name)) {
        summary.unreadableNames += 1;
        continue;
      }
      if (seen.has(name)) {
        summary.duplicateDeviceNames += 1;
        continue;
      }
      seen.add(name);
      roots.push({ remotePath: `/devices/${name}`, relativePath: name, depth: 0 });
    }
    summary.devices = roots.length;
    await walkFolders(summary, roots);
    sections.push(summary);
  }

  if (include.includes('shared-with-me')) {
    const summary = emptySummary('shared-with-me');
    const shared = await enumerateSharedWithMe({
      list: listPaced,
      found,
      onListed: report,
      ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
      ...(options.resolveUid !== undefined ? { resolveUid: options.resolveUid } : {}),
    });
    const { counts } = shared;
    summary.files = counts.files;
    summary.folders = counts.folders;
    summary.docs = counts.docs;
    summary.sheets = counts.sheets;
    summary.unreadableNames = counts.unreadableNames;
    summary.invalidEntries = counts.invalidEntries;
    summary.listingErrors = counts.listingErrors;
    summary.foldersNotListed = counts.foldersNotListed;
    summary.sharedRoots = shared.roots.length;
    summary.manualRoots = shared.roots.filter((root) => root.download.status === 'manual').length;
    for (const item of shared.items) {
      if (item.size !== undefined) {
        summary.bytes += item.size;
        summary.filesWithSize += 1;
      }
      if (item.claimedSha1 !== undefined) summary.filesWithSha1 += 1;
    }
    queue.push(...shared.queue);
    sections.push(summary);
  }

  const totals = dryRunTotals(sections);

  return {
    dryRunVersion: 1,
    sections,
    notEnumerated: include.filter(
      (section) => !(DRY_RUN_SECTIONS as readonly string[]).includes(section),
    ),
    maxDepth: options.maxDepth ?? null,
    totals: { ...totals, listCalls: lister.calls },
    queue,
  };
}

/** Sums of the per-section counts (without `listCalls`). Pure. */
export function dryRunTotals(
  sections: readonly DryRunSectionSummary[],
): Omit<DryRunReport['totals'], 'listCalls'> {
  const totals = {
    files: 0,
    folders: 0,
    bytes: 0,
    filesWithSize: 0,
    filesWithSha1: 0,
    docs: 0,
    sheets: 0,
  };
  for (const summary of sections) {
    totals.files += summary.files;
    totals.folders += summary.folders;
    totals.bytes += summary.bytes;
    totals.filesWithSize += summary.filesWithSize;
    totals.filesWithSha1 += summary.filesWithSha1;
    totals.docs += summary.docs;
    totals.sheets += summary.sheets;
  }
  return totals;
}
