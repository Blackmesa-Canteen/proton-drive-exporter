import type { Section } from '../config.js';
import type { RunProtonCli } from '../preflight/probes.js';
import { NodeEntitySchema, splitNodeUid } from '../protonCli/manifest.js';
import { parseStreamedJsonArray, runProtonCli } from '../protonCli/spawn.js';
import { sleep as defaultSleep, type Sleep } from '../util/sleep.js';
import { CLI_CALL_DELAY_MS, kindFromMediaType, type QueuedDocument } from './docsQueue.js';

/** Lists the direct children of a remote path. Returns the raw JSON elements. */
export type ListChildren = (remotePath: string) => Promise<unknown[]>;

export class ListError extends Error {
  override readonly name = 'ListError';
  readonly code: number | null;
  constructor(code: number | null) {
    // The remote path is not included: it can contain private folder names.
    super(`"proton-drive filesystem list" failed with exit code ${String(code)}`);
    this.code = code;
  }
}

/** Default lister: `proton-drive filesystem list <path> --json`. */
export function createCliLister(binary: string, run: RunProtonCli = runProtonCli): ListChildren {
  return async (remotePath) => {
    const result = await run(binary, ['filesystem', 'list', remotePath], {
      signal: AbortSignal.timeout(120_000),
    });
    if (result.code !== 0) throw new ListError(result.code);
    return parseStreamedJsonArray(result.stdout);
  };
}

/** Sections the dry run walks. Others are reported as not enumerated. */
export const DRY_RUN_SECTIONS = ['my-files', 'devices'] as const satisfies readonly Section[];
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
}

export interface DryRunReport {
  dryRunVersion: 1;
  sections: DryRunSectionSummary[];
  /** Selected sections the dry run does not enumerate (photos, revisions, M3 sections). */
  notEnumerated: Section[];
  totals: {
    files: number;
    folders: number;
    bytes: number;
    filesWithSize: number;
    docs: number;
    sheets: number;
    listCalls: number;
  };
  queue: QueuedDocument[];
}

/**
 * Size of a file node, if the output carries one. UNVERIFIED (the SDK NodeEntity has
 * `activeRevision.claimedSize` / `storageSize` and `totalStorageSize`; which ones the CLI prints is
 * not confirmed): the first finite non-negative number among those, then `size`, is used.
 */
export function nodeSize(raw: unknown): number | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  const revision =
    typeof record.activeRevision === 'object' && record.activeRevision !== null
      ? (record.activeRevision as Record<string, unknown>)
      : {};
  for (const value of [
    revision.claimedSize,
    revision.storageSize,
    record.totalStorageSize,
    record.size,
  ]) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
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
  /** Called after every list call with the number of calls so far. */
  onProgress?: (listCalls: number) => void;
}

function emptySummary(section: DryRunSection): DryRunSectionSummary {
  return {
    section,
    files: 0,
    folders: 0,
    bytes: 0,
    filesWithSize: 0,
    docs: 0,
    sheets: 0,
    devices: 0,
    unreadableNames: 0,
    invalidEntries: 0,
    listingErrors: 0,
    duplicateDeviceNames: 0,
  };
}

interface PendingFolder {
  remotePath: string;
  relativePath: string;
}

/**
 * Dry run (PLAN.md 3.0 and 12): walks `/my-files` and `/devices/<device>` with
 * `filesystem list --json`, counting files, folders and bytes and queueing Docs/Sheets by
 * `mediaType`. Nothing is downloaded. One traversal per run, strictly sequential (one list call
 * in flight), with `delayMs` between calls.
 */
export async function walkDrive(
  include: readonly Section[],
  list: ListChildren,
  options: WalkOptions = {},
): Promise<DryRunReport> {
  const pause = options.sleep ?? defaultSleep;
  const delayMs = options.delayMs ?? CLI_CALL_DELAY_MS;
  let listCalls = 0;
  const listPaced = async (remotePath: string): Promise<unknown[]> => {
    if (listCalls > 0) await pause(delayMs);
    listCalls += 1;
    try {
      return await list(remotePath);
    } finally {
      options.onProgress?.(listCalls);
    }
  };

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
          if (kind === 'doc') summary.docs += 1;
          else summary.sheets += 1;
          queue.push({
            uid: node.uid,
            ...ids,
            sectionPath: summary.section,
            relativePath,
            originalName: name,
            kind,
          });
        } else if (node.type.toLowerCase() === 'folder') {
          summary.folders += 1;
          subfolders.push({ remotePath: `${folder.remotePath}/${name}`, relativePath });
        } else {
          summary.files += 1;
          const size = nodeSize(raw);
          if (size !== undefined) {
            summary.bytes += size;
            summary.filesWithSize += 1;
          }
        }
      }
      // Depth-first, children in listing order.
      stack.push(...subfolders.reverse());
    }
  };

  if (include.includes('my-files')) {
    const summary = emptySummary('my-files');
    await walkFolders(summary, [{ remotePath: '/my-files', relativePath: '' }]);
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
      roots.push({ remotePath: `/devices/${name}`, relativePath: name });
    }
    summary.devices = roots.length;
    await walkFolders(summary, roots);
    sections.push(summary);
  }

  const totals = { files: 0, folders: 0, bytes: 0, filesWithSize: 0, docs: 0, sheets: 0 };
  for (const summary of sections) {
    totals.files += summary.files;
    totals.folders += summary.folders;
    totals.bytes += summary.bytes;
    totals.filesWithSize += summary.filesWithSize;
    totals.docs += summary.docs;
    totals.sheets += summary.sheets;
  }

  return {
    dryRunVersion: 1,
    sections,
    notEnumerated: include.filter(
      (section) => !(DRY_RUN_SECTIONS as readonly string[]).includes(section),
    ),
    totals: { ...totals, listCalls },
    queue,
  };
}
