import { mkdir } from 'node:fs/promises';
import path from 'node:path';

import type { RunProtonCli } from '../preflight/probes.js';
import {
  DOCS_SKIP_REASON,
  NodeEntitySchema,
  cliNodeName,
  splitNodeUid,
  type NodeEntity,
} from '../protonCli/manifest.js';
import {
  cliLocalSegment,
  escapeRemoteSegment,
  isCliNodeUid,
  looksGlobbed,
} from '../protonCli/paths.js';
import { runProtonCli } from '../protonCli/spawn.js';
import { writeJsonAtomic } from '../util/fs.js';
import { kindFromMediaType, type QueuedDocument } from './docsQueue.js';
import { claimedContent, nodeSize, type ListChildren, type ResolveUid } from './listing.js';
import { checkDownloadedSizes, emptySizeCheck, type SizeCheckCounts } from './sizeCheck.js';

/**
 * Shared-with-me (docs/history/PLAN.md 3.1b, `--include shared-with-me`).
 *
 * How the official CLI 0.9.0 addresses shared items (source at tag cli/v0.9.0, paths.ts):
 * - the first segment after `/shared-with-me/` is matched against each shared root's name with
 *   `getName()`, first match wins. `getName()` is the decrypted name, or the node UID when the
 *   name is empty or cannot be decrypted. A UID therefore addresses a root ONLY when its name is
 *   unreadable; a root with a readable name must be addressed by that name;
 * - every later segment that looks like a node UID is resolved with `sdk.getNode(uid)` (verified
 *   on 2026-12-08 with `filesystem list /my-files/<uid>`), so folders below a root are addressed
 *   by UID and names never appear in those paths.
 * Consequently two roots with the same name cannot both be addressed. The one the CLI resolves
 * (checked with `filesystem info`) is exported; the others are reported as "manual download
 * needed" with their UIDs, never guessed (docs/facts.md decision 5). A shared Doc or Sheet needs no
 * CLI path (phase 2 opens it by UID), so it is always queued.
 */

export const SHARED_SECTION = 'shared-with-me';
export const SHARED_REMOTE_ROOT = '/shared-with-me';
export const SHARED_MANIFEST_FILE = 'shared-with-me/manifest.json';

export type SharedRootKind = 'folder' | 'file' | 'doc' | 'sheet';
export type ManualReason = 'duplicate-name' | 'unaddressable-name';
export type SharedDownloadStatus = 'pending' | 'downloaded' | 'failed' | 'not-needed' | 'manual';

export const MANUAL_REASONS: Readonly<Record<ManualReason, string>> = {
  'duplicate-name':
    'Another item shared with you has the same name. The official CLI finds shared items by ' +
    'name, so this one cannot be downloaded automatically: download it in the Proton web app.',
  'unaddressable-name':
    'The name cannot be written as an official CLI path. Download it in the Proton web app.',
};

export interface SharedRoot {
  uid: string;
  /** Decrypted name, null when it could not be decrypted. Written to the manifest, never logged. */
  name: string | null;
  type: string;
  mediaType: string | null;
  /** `ownedBy.email` of the root. */
  owner: string | null;
  directRole: string;
  kind: SharedRootKind;
  /** Folder under `<out>/shared-with-me/` that holds this root (unique, collision suffix). */
  localName: string;
  /** How the CLI path addresses the root; null when it cannot be addressed (see `manual`). */
  addressedBy: 'name' | 'uid' | null;
  manual: ManualReason | null;
  download: { status: SharedDownloadStatus; exitCode: number | null; cliSummary?: unknown };
}

/** Item paths are relative to `<out>/shared-with-me/`, `/`-separated. */
export interface SharedItem {
  path: string;
  uid: string;
  originalName: string | null;
  owner: string | null;
  size?: number;
  /** Plaintext size declared by the uploading app (`activeRevision.claimedSize`). */
  claimedSize?: number;
  /** SHA-1 declared by the uploading app (`activeRevision.claimedDigests.sha1`). */
  claimedSha1?: string;
  /** Revision these two belong to (`activeRevision.uid`). */
  revisionUid?: string;
}

export interface SharedSkippedItem extends SharedItem {
  reason: string;
}

export interface SharedError {
  path?: string;
  uid?: string;
  error: string;
  /** `size`: the size check after the download found this (see sizeCheck.ts). */
  check?: 'size';
}

export interface SharedCounts {
  folders: number;
  files: number;
  docs: number;
  sheets: number;
  /** Entries whose name could not be decrypted (the CLI names them by UID). */
  unreadableNames: number;
  /** Entries that did not match the node schema. */
  invalidEntries: number;
  /** Listings that failed (their content is not in the manifest or the queue). */
  listingErrors: number;
  /** Folders below `--max-depth` (dry run only). */
  foldersNotListed: number;
}

export interface SharedEnumeration {
  roots: SharedRoot[];
  items: SharedItem[];
  skippedItems: SharedSkippedItem[];
  errors: SharedError[];
  /** Shared Docs and Sheets for phase 2, `sectionPath: 'shared-with-me'`. */
  queue: QueuedDocument[];
  counts: SharedCounts;
  /** Remote path per addressable root uid. Kept in memory only (holds names). */
  remotePaths: Map<string, string>;
  /** Size check after the download (`checkSharedSizes`); absent before. */
  sizeCheck?: SizeCheckCounts;
}

/** Running totals for progress lines; incremented while walking. */
export interface FoundCounter {
  files: number;
  docs: number;
  sheets: number;
  /** Sum of the file sizes found so far (`nodeSize`), for progress lines. */
  bytes?: number;
  /**
   * Folders found but not listed yet in the walk that is running (a lower bound of what is left:
   * their subfolders are not known yet).
   */
  pendingFolders?: number;
}

export interface EnumerateSharedOptions {
  /** Lister; pass a paced one (see `pacedLister`). Called strictly one at a time. */
  list: ListChildren;
  /** Confirms which root a duplicated name resolves to. Without it, duplicates are manual. */
  resolveUid?: ResolveUid;
  /** Folder depth below a root that is still listed (root = 0). Default unlimited. */
  maxDepth?: number;
  found?: FoundCounter;
  /** After each listing has been counted (or has failed): for progress lines. */
  onListed?: () => void;
}

function rootKind(node: NodeEntity): SharedRootKind {
  const kind = kindFromMediaType(node.mediaType);
  if (kind !== 'unknown') return kind;
  return node.type === 'folder' ? 'folder' : 'file';
}

/** Container folder name for a shared root called `name` (see `containerName`). Pure. */
export function containerSegment(name: string): string {
  return cliLocalSegment(name).replace(/[[\]{}]/g, '_');
}

/** Local folder name for a root: the CLI's own sanitising, plus glob characters removed. Pure. */
export function containerName(node: Pick<NodeEntity, 'uid' | 'name'>): string {
  return containerSegment(cliNodeName(node));
}

/** `name`, `name-1`, `name-2`, ... compared case-insensitively. Pure; updates `taken`. */
export function uniqueLocalName(base: string, taken: Set<string>): string {
  for (let n = 0; ; n += 1) {
    const candidate = n === 0 ? base : `${base}-${n}`;
    if (!taken.has(candidate.toLowerCase())) {
      taken.add(candidate.toLowerCase());
      return candidate;
    }
  }
}

/** All counters at zero. Pure. */
export function emptyCounts(): SharedCounts {
  return {
    folders: 0,
    files: 0,
    docs: 0,
    sheets: 0,
    unreadableNames: 0,
    invalidEntries: 0,
    listingErrors: 0,
    foldersNotListed: 0,
  };
}

function hasReadableName(node: Pick<NodeEntity, 'name'>): boolean {
  return node.name.ok && node.name.value.length > 0;
}

/**
 * Lists `/shared-with-me`, decides how each root is addressed, then walks every addressable
 * folder root with UID-addressed paths. Strictly sequential. Nothing is downloaded.
 */
export async function enumerateSharedWithMe(
  options: EnumerateSharedOptions,
): Promise<SharedEnumeration> {
  const result: SharedEnumeration = {
    roots: [],
    items: [],
    skippedItems: [],
    errors: [],
    queue: [],
    counts: emptyCounts(),
    remotePaths: new Map(),
  };
  const { counts } = result;
  const found = options.found ?? { files: 0, docs: 0, sheets: 0 };
  const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;

  let rawRoots: unknown[];
  try {
    rawRoots = await options.list(SHARED_REMOTE_ROOT);
  } catch (error) {
    counts.listingErrors += 1;
    result.errors.push({ error: `listing /shared-with-me failed: ${(error as Error).message}` });
    options.onListed?.();
    return result;
  }

  const nodes: NodeEntity[] = [];
  for (const raw of rawRoots) {
    const parsed = NodeEntitySchema.safeParse(raw);
    if (parsed.success) nodes.push(parsed.data);
    else counts.invalidEntries += 1;
  }

  // Roots the CLI would match by the same name, in listing order.
  const byCliName = new Map<string, NodeEntity[]>();
  for (const node of nodes) {
    const key = cliNodeName(node);
    byCliName.set(key, [...(byCliName.get(key) ?? []), node]);
  }

  const taken = new Set<string>();
  const nodeByUid = new Map<string, NodeEntity>();
  for (const node of nodes) {
    nodeByUid.set(node.uid, node);
    if (!hasReadableName(node)) counts.unreadableNames += 1;
    const root: SharedRoot = {
      uid: node.uid,
      name: hasReadableName(node) && node.name.ok ? node.name.value : null,
      type: node.type,
      mediaType: node.mediaType ?? null,
      owner: node.ownedBy.email ?? null,
      directRole: node.directRole,
      kind: rootKind(node),
      localName: uniqueLocalName(containerName(node), taken),
      addressedBy: null,
      manual: null,
      download: { status: 'pending', exitCode: null },
    };
    const segment = escapeRemoteSegment(cliNodeName(node));
    const group = byCliName.get(cliNodeName(node)) ?? [node];
    if (segment === null) {
      root.manual = 'unaddressable-name';
    } else if (group.length === 1) {
      root.addressedBy = hasReadableName(node) ? 'name' : 'uid';
      result.remotePaths.set(node.uid, `${SHARED_REMOTE_ROOT}/${segment}`);
    } else {
      root.manual = 'duplicate-name';
    }
    result.roots.push(root);
  }
  options.onListed?.();

  // Duplicate names: ask the CLI which root the name resolves to (one info call per name).
  for (const [cliName, group] of byCliName) {
    if (group.length < 2) continue;
    const segment = escapeRemoteSegment(cliName);
    if (segment === null || options.resolveUid === undefined) continue;
    const remotePath = `${SHARED_REMOTE_ROOT}/${segment}`;
    const resolved = await options.resolveUid(remotePath);
    const winner = result.roots.find((root) => root.uid === resolved);
    if (winner === undefined || !group.some((node) => node.uid === winner.uid)) continue;
    winner.manual = null;
    winner.addressedBy = winner.name === null ? 'uid' : 'name';
    result.remotePaths.set(winner.uid, remotePath);
  }

  for (const root of result.roots) {
    const node = nodeByUid.get(root.uid);
    if (node === undefined) continue;
    const top = `${root.localName}/${cliLocalSegment(cliNodeName(node))}`;
    const entry = { uid: root.uid, originalName: root.name, owner: root.owner };
    if (root.manual !== null && root.kind !== 'doc' && root.kind !== 'sheet') {
      result.skippedItems.push({ ...entry, path: top, reason: MANUAL_REASONS[root.manual] });
      root.download.status = 'manual';
      continue;
    }
    if (root.kind === 'doc' || root.kind === 'sheet') {
      root.download.status = 'not-needed';
      addDocument(result, node, top, root.owner, found);
      continue;
    }
    if (root.kind === 'file') {
      counts.files += 1;
      found.files += 1;
      const size = nodeSize(node);
      if (size !== undefined) found.bytes = (found.bytes ?? 0) + size;
      result.items.push({
        ...entry,
        path: top,
        ...(size !== undefined ? { size } : {}),
        ...claimedContent(node),
      });
      continue;
    }
    const remotePath = result.remotePaths.get(root.uid);
    if (remotePath === undefined) continue;
    await walkFolder(result, options.list, {
      remotePath,
      relativePath: top,
      owner: root.owner,
      maxDepth,
      found,
      ...(options.onListed !== undefined ? { onListed: options.onListed } : {}),
    });
  }
  return result;
}

/**
 * Queues a Doc or Sheet for phase 2 and records it as a skipped item with the takeout reason.
 * `section` is the queue's `sectionPath` (default shared-with-me).
 */
export function addDocument(
  result: Pick<SharedEnumeration, 'queue' | 'skippedItems' | 'counts'>,
  node: NodeEntity,
  relativePath: string,
  owner: string | null,
  found: FoundCounter,
  section: string = SHARED_SECTION,
): void {
  const kind = kindFromMediaType(node.mediaType);
  if (kind === 'unknown') return;
  let ids: { volumeId: string; linkId: string };
  try {
    ids = splitNodeUid(node.uid);
  } catch {
    result.counts.invalidEntries += 1;
    return;
  }
  const originalName = node.name.ok ? node.name.value : null;
  result.queue.push({
    uid: node.uid,
    ...ids,
    sectionPath: section,
    relativePath,
    originalName: originalName ?? '',
    kind,
    modifiedAt: node.modificationTime,
  });
  result.skippedItems.push({
    path: relativePath,
    uid: node.uid,
    originalName,
    owner,
    reason: DOCS_SKIP_REASON,
  });
  if (kind === 'doc') {
    result.counts.docs += 1;
    found.docs += 1;
  } else {
    result.counts.sheets += 1;
    found.sheets += 1;
  }
}

export interface WalkStart {
  /** Remote path of the folder to walk (depth 0). */
  remotePath: string;
  /** Its local path relative to the section folder. */
  relativePath: string;
  owner: string | null;
  maxDepth: number;
  found: FoundCounter;
  onListed?: () => void;
  /** `sectionPath` of queued Docs/Sheets. Default shared-with-me. */
  section?: string;
}

/**
 * Depth-first, one listing at a time. Local paths mirror where `filesystem download` writes.
 * Folders below the start are addressed by UID (accepted by the CLI below a section root).
 */
export async function walkFolder(
  result: Pick<SharedEnumeration, 'items' | 'skippedItems' | 'errors' | 'queue' | 'counts'>,
  list: ListChildren,
  start: WalkStart,
): Promise<void> {
  const { counts } = result;
  const stack = [{ remotePath: start.remotePath, relativePath: start.relativePath, depth: 0 }];
  while (stack.length > 0) {
    const folder = stack.pop();
    if (folder === undefined) break;
    let children: unknown[];
    try {
      children = await list(folder.remotePath);
    } catch (error) {
      counts.listingErrors += 1;
      result.errors.push({ path: folder.relativePath, error: (error as Error).message });
      start.found.pendingFolders = stack.length;
      start.onListed?.();
      continue;
    }
    const subfolders: typeof stack = [];
    for (const raw of children) {
      const parsed = NodeEntitySchema.safeParse(raw);
      if (!parsed.success) {
        counts.invalidEntries += 1;
        continue;
      }
      const node = parsed.data;
      if (!hasReadableName(node)) counts.unreadableNames += 1;
      const relativePath = `${folder.relativePath}/${cliLocalSegment(cliNodeName(node))}`;
      const originalName = node.name.ok ? node.name.value : null;
      if (kindFromMediaType(node.mediaType) !== 'unknown') {
        addDocument(result, node, relativePath, start.owner, start.found, start.section);
      } else if (node.type === 'folder') {
        counts.folders += 1;
        if (folder.depth + 1 > start.maxDepth) {
          counts.foldersNotListed += 1;
          continue;
        }
        const segment = isCliNodeUid(node.uid) ? node.uid : escapeRemoteSegment(cliNodeName(node));
        if (segment === null) {
          counts.listingErrors += 1;
          result.errors.push({
            path: relativePath,
            uid: node.uid,
            error: 'folder cannot be addressed in an official CLI path; not enumerated',
          });
          continue;
        }
        subfolders.push({
          remotePath: `${folder.remotePath}/${segment}`,
          relativePath,
          depth: folder.depth + 1,
        });
      } else {
        counts.files += 1;
        start.found.files += 1;
        const size = nodeSize(raw);
        if (size !== undefined) start.found.bytes = (start.found.bytes ?? 0) + size;
        result.items.push({
          path: relativePath,
          uid: node.uid,
          originalName,
          owner: start.owner,
          ...(size !== undefined ? { size } : {}),
          ...claimedContent(raw),
        });
      }
    }
    stack.push(...subfolders.reverse());
    start.found.pendingFolders = stack.length;
    start.onListed?.();
  }
}

export class SharedDownloadError extends Error {
  override readonly name = 'SharedDownloadError';
}

/**
 * `filesystem download -f skip -d merge <remote> <localFolder>`. 0.9.0 has no `--recursive` (a
 * folder downloads as a folder) and no `--preserve`. Existing files are skipped and existing
 * folders merged, so a re-run only fetches what is missing. The CLI writes the root into
 * `<localFolder>/<root name>/`.
 */
export function buildSharedDownloadArgv(remotePath: string, localFolder: string): string[] {
  if (!remotePath.startsWith(`${SHARED_REMOTE_ROOT}/`) || remotePath.length <= 16) {
    throw new SharedDownloadError('shared download must address an item under /shared-with-me/');
  }
  if (!path.isAbsolute(localFolder)) {
    throw new SharedDownloadError('shared download folder must be absolute');
  }
  if (looksGlobbed(localFolder)) {
    // The CLI would expand *, ?, [ or { as a glob pattern (cli localPath.ts).
    throw new SharedDownloadError(
      'the output folder path contains *, ?, [ or {, which the official CLI treats as a pattern',
    );
  }
  return ['filesystem', 'download', '-f', 'skip', '-d', 'merge', remotePath, localFolder];
}

export interface DownloadSharedOptions {
  run?: RunProtonCli;
  /** The official CLI's stderr, as it arrives. */
  onStderr?: (chunk: string) => void;
  /** Before each root's download: position among the roots to download. */
  onRoot?: (index: number, total: number) => void;
  signal?: AbortSignal;
}

/**
 * Downloads every addressable file and folder root, one at a time, into
 * `<outDir>/shared-with-me/<localName>/`. Updates each root's `download` and `errors` in place.
 */
export async function downloadSharedRoots(
  binary: string,
  outDir: string,
  enumeration: SharedEnumeration,
  options: DownloadSharedOptions = {},
): Promise<void> {
  const run = options.run ?? runProtonCli;
  const todo = enumeration.roots.filter(
    (root) => root.download.status === 'pending' && enumeration.remotePaths.has(root.uid),
  );
  for (const [index, root] of todo.entries()) {
    options.onRoot?.(index, todo.length);
    const remotePath = enumeration.remotePaths.get(root.uid) as string;
    const localFolder = path.join(outDir, SHARED_SECTION, root.localName);
    try {
      const argv = buildSharedDownloadArgv(remotePath, localFolder);
      await mkdir(localFolder, { recursive: true, mode: 0o700 });
      const result = await run(binary, argv, {
        ...(options.onStderr !== undefined ? { onStderr: options.onStderr } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      root.download = {
        status: result.code === 0 ? 'downloaded' : 'failed',
        exitCode: result.code,
        ...parseCliSummary(result.stdout),
      };
      if (result.code !== 0) {
        enumeration.errors.push({
          path: root.localName,
          uid: root.uid,
          error: `filesystem download exited with code ${String(result.code)}`,
        });
      }
    } catch (error) {
      root.download = { status: 'failed', exitCode: null };
      enumeration.errors.push({
        path: root.localName,
        uid: root.uid,
        error: `${(error as Error).name}: ${(error as Error).message}`,
      });
    }
  }
}

/**
 * After `downloadSharedRoots`: compares the size on disk of every file of a downloaded root with
 * its declared size (`checkDownloadedSizes`, one `stat` each, nothing read). Problems become
 * errors of the shared manifest (`check: 'size'`); the counts go to `enumeration.sizeCheck`.
 */
export async function checkSharedSizes(
  outDir: string,
  enumeration: SharedEnumeration,
): Promise<SizeCheckCounts> {
  const downloaded = new Set(
    enumeration.roots
      .filter((root) => root.download.status === 'downloaded')
      .map((root) => root.localName),
  );
  const entries = enumeration.items.filter((item) => downloaded.has(item.path.split('/')[0] ?? ''));
  const result =
    entries.length === 0
      ? { ...emptySizeCheck(), errors: [] }
      : await checkDownloadedSizes(path.join(outDir, SHARED_SECTION), entries);
  enumeration.errors.push(...result.errors);
  const counts = { checked: result.checked, mismatch: result.mismatch, missing: result.missing };
  enumeration.sizeCheck = counts;
  return counts;
}

/** `--json` makes download print its transfer summary on stdout (shape unverified): kept raw. */
function parseCliSummary(stdout: string): { cliSummary?: unknown } {
  const text = stdout.trim();
  if (text.length === 0) return {};
  try {
    return { cliSummary: JSON.parse(text) as unknown };
  } catch {
    return {};
  }
}

export interface SharedSummary {
  manifest: string;
  roots: number;
  downloaded: number;
  failed: number;
  /** Roots the CLI cannot address (duplicate or unusable names): download them by hand. */
  manual: number;
  files: number;
  docs: number;
  sheets: number;
  listingErrors: number;
  foldersNotListed: number;
  /** Size check after the download; absent when nothing was downloaded. */
  sizeCheck?: SizeCheckCounts;
}

/** Counts for exporter-manifest.json and the summary. Pure. */
export function summariseShared(enumeration: Readonly<SharedEnumeration>): SharedSummary {
  const status = (s: SharedDownloadStatus) =>
    enumeration.roots.filter((root) => root.download.status === s).length;
  return {
    manifest: SHARED_MANIFEST_FILE,
    roots: enumeration.roots.length,
    downloaded: status('downloaded'),
    failed: status('failed'),
    manual: status('manual'),
    files: enumeration.counts.files,
    docs: enumeration.counts.docs,
    sheets: enumeration.counts.sheets,
    listingErrors: enumeration.counts.listingErrors,
    foldersNotListed: enumeration.counts.foldersNotListed,
    ...(enumeration.sizeCheck !== undefined ? { sizeCheck: { ...enumeration.sizeCheck } } : {}),
  };
}

/** True when everything shared was enumerated and downloaded (manual roots count as problems). */
export function sharedComplete(summary: Readonly<SharedSummary>): boolean {
  const sizeProblems = (summary.sizeCheck?.mismatch ?? 0) + (summary.sizeCheck?.missing ?? 0);
  return (
    summary.failed === 0 &&
    summary.manual === 0 &&
    summary.listingErrors === 0 &&
    sizeProblems === 0
  );
}

/**
 * Writes `<out>/shared-with-me/manifest.json`: the takeout `TransferManifest` shape (`items`,
 * `skippedItems`, `errors`, paths relative to `shared-with-me/`) plus `roots` with the owner of
 * each shared root. Names are the user's own data and are written here, never logged.
 */
export async function writeSharedManifest(
  outDir: string,
  enumeration: Readonly<SharedEnumeration>,
  createdAt: Date,
): Promise<string> {
  const file = path.join(outDir, SHARED_MANIFEST_FILE);
  await writeJsonAtomic(file, {
    exporterSharedManifestVersion: 1,
    createdAt: createdAt.toISOString(),
    roots: enumeration.roots,
    items: enumeration.items,
    skippedItems: enumeration.skippedItems,
    errors: enumeration.errors,
    counts: enumeration.counts,
  });
  return file;
}
