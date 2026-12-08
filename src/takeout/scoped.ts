import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { SCOPE_SECTIONS, type ScopeSection, type Section } from '../config.js';
import { NotLoggedInError, type RunProtonCli } from '../preflight/probes.js';
import {
  NodeEntitySchema,
  SectionManifestSchema,
  cliNodeName,
  type NodeEntity,
} from '../protonCli/manifest.js';
import {
  cliLocalSegment,
  isCliNodeUid,
  joinRemotePath,
  looksGlobbed,
  splitRemotePath,
} from '../protonCli/paths.js';
import { runProtonCli } from '../protonCli/spawn.js';
import { writeJsonAtomic } from '../util/fs.js';
import { sleep as defaultSleep, type Sleep } from '../util/sleep.js';
import { CLI_CALL_DELAY_MS, kindFromMediaType, type QueuedDocument } from './docsQueue.js';
import {
  dryRunTotals,
  emptySummary,
  type DryRunReport,
  type DryRunSectionSummary,
} from './dryRun.js';
import { claimedContent, nodeSize, type ListChildren } from './listing.js';
import {
  addSizeChecks,
  checkDownloadedSizes,
  emptySizeCheck,
  type SizeCheckCounts,
} from './sizeCheck.js';
import { retryingRun, type RetryingRunOptions } from './retry.js';
import {
  addDocument,
  containerSegment,
  emptyCounts,
  walkFolder,
  type FoundCounter,
  type SharedCounts,
  type SharedError,
  type SharedItem,
  type SharedSkippedItem,
} from './sharedWithMe.js';
import type { WalkProgress } from '../tui/progress.js';

/**
 * Scoped phase 1 (`--path <remote>`, repeatable): instead of `takeout run` (which has no path
 * option), each given Drive folder or file is
 * 1. resolved with `filesystem info --json` (folder, file, or a Doc/Sheet that goes straight to
 *    the phase 2 queue);
 * 2. enumerated with `filesystem list --json`, one call at a time with a 200 ms pause, to build a
 *    takeout-style section manifest and the phase 2 queue;
 * 3. downloaded with `filesystem download -f skip -d merge <remote> <out>/<section>/<parent>/`,
 *    so it lands where a full takeout (or `--include shared-with-me`) would put it:
 *    `<out>/my-files/<path inside My files>`, `<out>/devices/<device>/<path>`,
 *    `<out>/shared-with-me/<root container>/<root>/<path>`;
 * 4. merged into `<out>/<section>/manifest.json` (items and skippedItems keyed by uid, existing
 *    entries kept), so scoped runs can be repeated or extended and `--verify` keeps working.
 *
 * Local names are predicted with `cliLocalSegment` (the CLI's own sanitising). Folder segments of
 * a given path that are node UIDs are resolved to their names with one more `filesystem info`.
 */

export const SCOPED_MANIFEST_VERSION = 1;

/** Resolves a remote path to its node (`filesystem info --json`), or null when it does not. */
export type ResolveNode = (remotePath: string) => Promise<NodeEntity | null>;

/**
 * Default resolver: `proton-drive filesystem info <path> --json` prints one node object (verified
 * with 0.9.0 for folders, see test/fixtures/real/). Any failure gives null.
 */
export function createCliNodeResolver(
  binary: string,
  run: RunProtonCli = runProtonCli,
): ResolveNode {
  return async (remotePath) => {
    try {
      const result = await run(binary, ['filesystem', 'info', remotePath], {
        signal: AbortSignal.timeout(60_000),
      });
      if (result.code !== 0) return null;
      const parsed = NodeEntitySchema.safeParse(JSON.parse(result.stdout.trim()));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  };
}

export type ScopeTargetKind = 'folder' | 'file' | 'doc' | 'sheet';

/**
 * `pending`: resolved, download not attempted yet; `queued`: a Doc or Sheet (phase 2 only);
 * `downloaded` / `failed`: result of `filesystem download`; `not-found`: `filesystem info` found
 * nothing; `refused`: the path or its local folder cannot be used with the official CLI.
 */
export type ScopeTargetStatus =
  'pending' | 'queued' | 'downloaded' | 'failed' | 'not-found' | 'refused';

/** What one target contributed: the takeout `TransferManifest` lists plus the phase 2 queue. */
export interface ScopeContent {
  items: SharedItem[];
  skippedItems: SharedSkippedItem[];
  errors: SharedError[];
  queue: QueuedDocument[];
  counts: SharedCounts;
}

export interface ScopeTarget {
  /** Normalised remote path as given with `--path`. */
  path: string;
  section: ScopeSection;
  uid: string | null;
  kind: ScopeTargetKind | null;
  /** Folder handed to `filesystem download`, relative to the output folder (`/`-separated). */
  localFolder: string | null;
  /** Where the target itself lands, relative to its section folder. */
  relativePath: string | null;
  status: ScopeTargetStatus;
  exitCode: number | null;
  /** Why the target was not (fully) exported. */
  error?: string;
  /** `filesystem download --json` summary as printed (shape unverified): kept raw. */
  cliSummary?: unknown;
  content: ScopeContent;
}

export interface ScopedEnumeration {
  targets: ScopeTarget[];
  /** Docs and Sheets of every target, each uid once. */
  queue: QueuedDocument[];
  /** `filesystem list` calls made. */
  listCalls: number;
  /** `filesystem info` calls made. */
  infoCalls: number;
  /** Size check after the download (`checkScopeSizes`); absent before. */
  sizeCheck?: SizeCheckCounts;
}

export interface EnumerateScopeOptions {
  list: ListChildren;
  resolveNode: ResolveNode;
  /** Folder depth below each path that is still listed (the path = 0). Default unlimited. */
  maxDepth?: number;
  found?: FoundCounter;
  /** After each listing has been counted (or has failed): for progress lines. */
  onListed?: (progress: WalkProgress) => void;
  sleep?: Sleep;
  /** Pause between consecutive CLI calls (list and info). Default 200 ms. */
  delayMs?: number;
}

function emptyContent(): ScopeContent {
  return { items: [], skippedItems: [], errors: [], queue: [], counts: emptyCounts() };
}

function kindOf(node: NodeEntity): ScopeTargetKind {
  const kind = kindFromMediaType(node.mediaType);
  if (kind !== 'unknown') return kind;
  return node.type === 'folder' ? 'folder' : 'file';
}

class LayoutError extends Error {
  override readonly name = 'LayoutError';
}

/**
 * Local folder segments (relative to the section folder) of the parent of a scope path, the way
 * a full export lays them out. `nameOf` resolves a UID segment (given as the remote path up to
 * and including it) to the node's CLI name, null when it cannot.
 */
async function parentSegments(
  section: ScopeSection,
  rest: readonly string[],
  nameOf: (remotePrefix: string) => Promise<string | null>,
): Promise<string[]> {
  const local = async (index: number): Promise<string> => {
    const segment = rest[index] as string;
    if (!isCliNodeUid(segment)) return cliLocalSegment(segment);
    const prefix = joinRemotePath([section, ...rest.slice(0, index + 1)]);
    const name = prefix === null ? null : await nameOf(prefix);
    if (name === null) {
      throw new LayoutError(
        'a folder in this path is given by its UID and its name could not be read, so its ' +
          'local folder is unknown; give the path by name',
      );
    }
    return cliLocalSegment(name);
  };
  const result: string[] = [];
  const last = rest.length - 1;
  let from = 0;
  if (section === 'shared-with-me') {
    // The root segment is the CLI's name for the root (the name, or the UID when unreadable).
    const root = rest[0] as string;
    result.push(containerSegment(root));
    if (last === 0) return result;
    result.push(cliLocalSegment(root));
    from = 1;
  } else if (section === 'devices') {
    // The device is addressed by its name (or by the name the CLI prints for it).
    if (last === 0) return result;
    result.push(cliLocalSegment(rest[0] as string));
    from = 1;
  }
  for (let i = from; i < last; i += 1) result.push(await local(i));
  return result;
}

/**
 * Where a scope path lands, relative to its section folder, when it can be told from the path
 * alone (no UID segments that need a name): for `--only-docs --path`, which runs no CLI. Pure.
 */
export function scopeLocalPrefix(
  remotePath: string,
): { section: ScopeSection; relativePath: string } | null {
  const segments = splitRemotePath(remotePath);
  const section = segments[0] as ScopeSection | undefined;
  if (section === undefined || !SCOPE_SECTIONS.includes(section) || segments.length < 2) {
    return null;
  }
  const rest = segments.slice(1);
  const last = rest[rest.length - 1] as string;
  const firstNamed = section === 'my-files' ? 0 : 1;
  if (rest.some((segment, i) => i >= firstNamed && isCliNodeUid(segment))) return null;
  const parent: string[] = [];
  if (section === 'shared-with-me') {
    parent.push(containerSegment(rest[0] as string));
    if (rest.length > 1) parent.push(cliLocalSegment(rest[0] as string));
  } else if (section === 'devices' && rest.length > 1) {
    parent.push(cliLocalSegment(rest[0] as string));
  }
  const start = section === 'my-files' ? 0 : 1;
  for (let i = start; i < rest.length - 1; i += 1) parent.push(cliLocalSegment(rest[i] as string));
  return { section, relativePath: [...parent, cliLocalSegment(last)].join('/') };
}

/**
 * `--only-docs --path`: the queued Docs/Sheets inside the given paths (matched by local path).
 * `unmatched` lists the paths that cannot be matched without the CLI (UID segments). Pure.
 */
export function filterQueueByScope(
  queue: readonly QueuedDocument[],
  paths: readonly string[],
): { selected: QueuedDocument[]; unmatched: string[] } {
  const prefixes: { section: string; relativePath: string }[] = [];
  const unmatched: string[] = [];
  for (const remotePath of paths) {
    const prefix = scopeLocalPrefix(remotePath);
    if (prefix === null) unmatched.push(remotePath);
    else prefixes.push(prefix);
  }
  const selected = queue.filter((doc) =>
    prefixes.some(
      (p) =>
        doc.sectionPath === p.section &&
        (doc.relativePath === p.relativePath || doc.relativePath.startsWith(`${p.relativePath}/`)),
    ),
  );
  return { selected, unmatched };
}

/**
 * Resolves and enumerates every scope path, strictly one CLI call at a time with `delayMs`
 * between calls. Nothing is downloaded. Paths must already be validated and normalised
 * (`parseScopePath`).
 */
export async function enumerateScope(
  paths: readonly string[],
  options: EnumerateScopeOptions,
): Promise<ScopedEnumeration> {
  const pause = options.sleep ?? defaultSleep;
  const delayMs = options.delayMs ?? CLI_CALL_DELAY_MS;
  const found = options.found ?? { files: 0, docs: 0, sheets: 0 };
  const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;
  const enumeration: ScopedEnumeration = { targets: [], queue: [], listCalls: 0, infoCalls: 0 };
  let calls = 0;
  const paced = async <T>(work: () => Promise<T>): Promise<T> => {
    if (calls > 0) await pause(delayMs);
    calls += 1;
    return work();
  };
  const resolve = (remotePath: string) => {
    enumeration.infoCalls += 1;
    return paced(() => options.resolveNode(remotePath));
  };
  const list: ListChildren = (remotePath) => {
    enumeration.listCalls += 1;
    return paced(() => options.list(remotePath));
  };
  const progress = () => options.onListed?.({ listCalls: enumeration.listCalls, ...found });

  for (const remotePath of paths) {
    const segments = splitRemotePath(remotePath);
    const section = segments[0] as ScopeSection;
    const target: ScopeTarget = {
      path: remotePath,
      section,
      uid: null,
      kind: null,
      localFolder: null,
      relativePath: null,
      status: 'pending',
      exitCode: null,
      content: emptyContent(),
    };
    enumeration.targets.push(target);
    const { content } = target;
    if (!SCOPE_SECTIONS.includes(section) || segments.length < 2) {
      target.status = 'refused';
      target.error = 'not a path below /my-files, /devices or /shared-with-me';
      content.errors.push({ error: `--path ${remotePath}: ${target.error}` });
      continue;
    }
    const node = await resolve(remotePath);
    if (node === null) {
      target.status = 'not-found';
      target.error = 'filesystem info found nothing at this path (check the spelling and case)';
      content.errors.push({ error: `--path ${remotePath}: ${target.error}` });
      continue;
    }
    target.uid = node.uid;
    target.kind = kindOf(node);
    let parent: string[];
    try {
      parent = await parentSegments(section, segments.slice(1), async (prefix) => {
        const named = await resolve(prefix);
        return named === null ? null : cliNodeName(named);
      });
    } catch (error) {
      if (!(error instanceof LayoutError)) throw error;
      target.status = 'refused';
      target.error = error.message;
      content.errors.push({ uid: node.uid, error: `--path ${remotePath}: ${error.message}` });
      continue;
    }
    const relativePath = [...parent, cliLocalSegment(cliNodeName(node))].join('/');
    target.localFolder = [section, ...parent].join('/');
    target.relativePath = relativePath;
    const owner = section === 'shared-with-me' ? (node.ownedBy.email ?? null) : null;

    if (target.kind === 'doc' || target.kind === 'sheet') {
      target.status = 'queued';
      addDocument(content, node, relativePath, owner, found, section);
    } else if (target.kind === 'file') {
      content.counts.files += 1;
      found.files += 1;
      const size = nodeSize(node);
      if (size !== undefined) found.bytes = (found.bytes ?? 0) + size;
      content.items.push({
        path: relativePath,
        uid: node.uid,
        originalName: node.name.ok ? node.name.value : null,
        owner,
        ...(size !== undefined ? { size } : {}),
        ...claimedContent(node),
      });
    } else {
      await walkFolder(content, list, {
        remotePath,
        relativePath,
        owner,
        maxDepth,
        found,
        onListed: progress,
        section,
      });
    }
    progress();
  }

  const seen = new Set<string>();
  for (const target of enumeration.targets) {
    for (const doc of target.content.queue) {
      if (seen.has(doc.uid)) continue;
      seen.add(doc.uid);
      enumeration.queue.push(doc);
    }
  }
  return enumeration;
}

export class ScopedDownloadError extends Error {
  override readonly name = 'ScopedDownloadError';
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * `filesystem download -f skip -d merge <remote> <localFolder>` for one scope path. 0.9.0 has no
 * `--recursive` (a folder downloads as a folder, with its subfolders) and no `--preserve`.
 * Existing files are skipped and existing folders merged, so a re-run only fetches what is
 * missing. The CLI writes the node into `<localFolder>/<sanitised name>`. Refuses anything that
 * is not an absolute path below a downloadable section, and a local folder the CLI would expand
 * as a glob pattern (`*?[{`, cli localPath.ts).
 */
export function buildScopedDownloadArgv(remotePath: string, localFolder: string): string[] {
  const segments = splitRemotePath(remotePath);
  const section = segments[0];
  if (
    !remotePath.startsWith('/') ||
    section === undefined ||
    !(SCOPE_SECTIONS as readonly string[]).includes(section) ||
    segments.length < 2 ||
    segments.some((segment) => segment === '.' || segment === '..') ||
    CONTROL_CHARS.test(remotePath)
  ) {
    throw new ScopedDownloadError(
      'scoped download must address an item below /my-files, /devices or /shared-with-me',
    );
  }
  if (!path.isAbsolute(localFolder)) {
    throw new ScopedDownloadError('scoped download folder must be absolute');
  }
  if (looksGlobbed(localFolder)) {
    throw new ScopedDownloadError(
      'its local folder path contains *, ?, [ or {, which the official CLI treats as a pattern; ' +
        'give a parent folder with --path instead, or another --out',
    );
  }
  return ['filesystem', 'download', '-f', 'skip', '-d', 'merge', remotePath, localFolder];
}

export interface DownloadScopeOptions {
  run?: RunProtonCli;
  /** The official CLI's stderr, as it arrives. */
  onStderr?: (chunk: string) => void;
  /** Before each download: position among the targets to download. */
  onTarget?: (index: number, total: number) => void;
  signal?: AbortSignal;
  /**
   * Re-run a target's download after a non-zero exit or a spawn error (`retryingRun`). A run
   * that looks not logged in throws `NotLoggedInError` and stops the remaining targets.
   */
  retry?: Omit<RetryingRunOptions, 'command' | 'target'>;
}

/** Targets `downloadScope` would download (resolved files and folders). Pure. */
export function downloadableTargets(enumeration: Readonly<ScopedEnumeration>): ScopeTarget[] {
  return enumeration.targets.filter(
    (target) =>
      target.status === 'pending' &&
      (target.kind === 'folder' || target.kind === 'file') &&
      target.localFolder !== null,
  );
}

/** Downloads every resolved file and folder, one at a time. Updates the targets in place. */
export async function downloadScope(
  binary: string,
  outDir: string,
  enumeration: ScopedEnumeration,
  options: DownloadScopeOptions = {},
): Promise<void> {
  const baseRun = options.run ?? runProtonCli;
  const todo = downloadableTargets(enumeration);
  for (const [index, target] of todo.entries()) {
    options.onTarget?.(index, todo.length);
    const localFolder = path.join(outDir, ...(target.localFolder as string).split('/'));
    let argv: string[];
    try {
      argv = buildScopedDownloadArgv(target.path, localFolder);
    } catch (error) {
      if (!(error instanceof ScopedDownloadError)) throw error;
      target.status = 'refused';
      target.error = error.message;
      target.content.errors.push({
        ...(target.relativePath !== null ? { path: target.relativePath } : {}),
        ...(target.uid !== null ? { uid: target.uid } : {}),
        error: `--path ${target.path}: ${error.message}`,
      });
      continue;
    }
    const run =
      options.retry === undefined
        ? baseRun
        : retryingRun(baseRun, {
            ...options.retry,
            command: 'filesystem download',
            target: target.path,
          });
    try {
      await mkdir(localFolder, { recursive: true, mode: 0o700 });
      const result = await run(binary, argv, {
        ...(options.onStderr !== undefined ? { onStderr: options.onStderr } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      target.exitCode = result.code;
      target.status = result.code === 0 ? 'downloaded' : 'failed';
      const summary = parseCliSummary(result.stdout);
      if (summary !== undefined) target.cliSummary = summary;
      if (result.code !== 0) {
        target.error = `filesystem download exited with code ${String(result.code)}`;
      }
    } catch (error) {
      if (error instanceof NotLoggedInError) throw error;
      target.status = 'failed';
      target.error = `${(error as Error).name}: ${(error as Error).message}`;
    }
    if (target.status === 'failed') {
      target.content.errors.push({
        ...(target.relativePath !== null ? { path: target.relativePath } : {}),
        ...(target.uid !== null ? { uid: target.uid } : {}),
        error: `--path ${target.path}: ${target.error ?? 'download failed'}`,
      });
    }
  }
}

/**
 * After `downloadScope`: compares the size on disk of every file of each downloaded target with
 * the size the uploading app declared (one `stat` per file, nothing read or hashed). A mismatch or
 * a missing file becomes a phase 1 error of that target (`check: 'size'`), so it is listed in the
 * section manifest and the summary and the phase ends "with errors". Counts go to
 * `enumeration.sizeCheck`.
 */
export async function checkScopeSizes(
  outDir: string,
  enumeration: ScopedEnumeration,
): Promise<SizeCheckCounts> {
  let total = emptySizeCheck();
  for (const target of enumeration.targets) {
    if (target.status !== 'downloaded') continue;
    const result = await checkDownloadedSizes(
      path.join(outDir, target.section),
      target.content.items,
    );
    target.content.errors.push(...result.errors);
    total = addSizeChecks(total, result);
  }
  enumeration.sizeCheck = total;
  return total;
}

/** Files and bytes of the resolved files and folders that `downloadScope` would fetch. Pure. */
export function scopeDownloadTotals(enumeration: Readonly<ScopedEnumeration>): {
  files: number;
  bytes: number;
  filesWithSize: number;
} {
  const totals = { files: 0, bytes: 0, filesWithSize: 0 };
  for (const target of downloadableTargets(enumeration)) {
    for (const item of target.content.items) {
      totals.files += 1;
      const size = item.claimedSize ?? item.size;
      if (size !== undefined) {
        totals.bytes += size;
        totals.filesWithSize += 1;
      }
    }
  }
  return totals;
}

/**
 * The local files a scoped download is expected to write (the items of every downloadable
 * target, where `checkScopeSizes` looks for them). The download progress sums only these, so
 * earlier Docs/Sheets exports and manifests in the same folders do not count. Pure.
 */
export function scopeExpectedFiles(
  outDir: string,
  enumeration: Readonly<ScopedEnumeration>,
): string[] {
  return downloadableTargets(enumeration).flatMap((target) =>
    target.content.items.map((item) => path.join(outDir, target.section, ...item.path.split('/'))),
  );
}

/** `--json` makes download print its transfer summary on stdout (shape unverified). */
function parseCliSummary(stdout: string): unknown {
  const text = stdout.trim();
  if (text.length === 0) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export class ScopedManifestError extends Error {
  override readonly name = 'ScopedManifestError';
}

/** One section's share of a scoped run, as merged into `<out>/<section>/manifest.json`. */
export interface SectionUpdate {
  /** Scope paths of this run in this section. */
  paths: string[];
  /** Local roots of those paths (relative to the section folder): their old errors are replaced. */
  roots: string[];
  items: Record<string, unknown>[];
  skippedItems: Record<string, unknown>[];
  errors: Record<string, unknown>[];
}

function uidOf(entry: unknown): string | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined;
  const uid = (entry as Record<string, unknown>).uid;
  return typeof uid === 'string' && uid.length > 0 ? uid : undefined;
}

/** Item fields that describe the content Proton holds (see `claimedContent`). */
const CLAIMED_FIELDS = [
  'claimedSize',
  'claimedSha1',
  'revisionUid',
  'claimedDigestsFetchedAt',
] as const;

/**
 * `next` replacing `previous` (same uid). The claimed size, SHA-1 and revision of `previous` are
 * kept when `next` has none of them and does not name another revision (for example an entry
 * written without a listing), so recorded digests are not lost by a merge. Pure.
 */
function keepClaimed(previous: unknown, next: Record<string, unknown>): Record<string, unknown> {
  if (typeof previous !== 'object' || previous === null) return next;
  if (CLAIMED_FIELDS.some((field) => next[field] !== undefined)) return next;
  const old = previous as Record<string, unknown>;
  const kept: Record<string, unknown> = {};
  for (const field of CLAIMED_FIELDS) if (old[field] !== undefined) kept[field] = old[field];
  return { ...next, ...kept };
}

/** `existing` with `update`'s entries replacing those of the same uid, new ones appended. */
function mergeByUid(
  existing: readonly unknown[],
  update: readonly Record<string, unknown>[],
): unknown[] {
  const replacement = new Map<string, Record<string, unknown>>();
  for (const entry of update) {
    const uid = uidOf(entry);
    if (uid !== undefined) replacement.set(uid, entry);
  }
  const used = new Set<string>();
  const result: unknown[] = existing.map((entry) => {
    const uid = uidOf(entry);
    const next = uid === undefined ? undefined : replacement.get(uid);
    if (uid === undefined || next === undefined) return entry;
    used.add(uid);
    return keepClaimed(entry, next);
  });
  for (const entry of update) {
    const uid = uidOf(entry);
    if (uid === undefined) {
      result.push(entry);
    } else if (!used.has(uid)) {
      used.add(uid);
      result.push(entry);
    }
  }
  return result;
}

function insideRoot(entryPath: unknown, roots: readonly string[]): boolean {
  if (typeof entryPath !== 'string') return false;
  return roots.some((root) => entryPath === root || entryPath.startsWith(`${root}/`));
}

/**
 * Merges a scoped run into a section manifest (`existing` undefined: none yet). Items and
 * skippedItems are keyed by uid: entries of this run replace those with the same uid, every other
 * entry is kept, so takeout's own entries and earlier scoped runs survive. Earlier errors inside
 * this run's roots (or about the same `--path`) are replaced by this run's. `scope` accumulates
 * every path ever merged. Other fields of the existing file are kept. Throws
 * `ScopedManifestError` when `existing` is not a section manifest (it is then left alone). Pure.
 */
export function mergeSectionManifest(
  existing: unknown,
  update: Readonly<SectionUpdate>,
  updatedAt: Date,
): Record<string, unknown> {
  let base: Record<string, unknown> = { items: [], skippedItems: [], errors: [] };
  if (existing !== undefined) {
    const parsed = SectionManifestSchema.safeParse(existing);
    if (!parsed.success) {
      throw new ScopedManifestError('the existing section manifest has an unexpected shape');
    }
    base = parsed.data;
  }
  const oldScope = Array.isArray(base.scope)
    ? base.scope.filter((p): p is string => typeof p === 'string')
    : [];
  const scope = [...new Set([...oldScope, ...update.paths])];
  const keptErrors = (base.errors as unknown[]).filter((entry) => {
    if (typeof entry !== 'object' || entry === null) return true;
    const record = entry as Record<string, unknown>;
    if (typeof record.scopePath === 'string' && update.paths.includes(record.scopePath)) {
      return false;
    }
    return !insideRoot(record.path, update.roots);
  });
  return {
    ...base,
    exporterScopedManifestVersion: SCOPED_MANIFEST_VERSION,
    updatedAt: updatedAt.toISOString(),
    scope,
    items: mergeByUid(base.items as unknown[], update.items),
    skippedItems: mergeByUid(base.skippedItems as unknown[], update.skippedItems),
    errors: [...keptErrors, ...update.errors],
  };
}

/** Drops `owner: null` (takeout entries have no owner; shared ones keep theirs). Pure. */
function withoutNullOwner<T extends { owner: string | null }>(entry: T): Record<string, unknown> {
  const { owner, ...rest } = entry;
  return owner === null ? rest : { ...rest, owner };
}

/**
 * Per section of the scope, what goes into its manifest. Items only of targets that were
 * downloaded (so the manifest lists what is on disk); Docs/Sheets and errors of every target. Pure.
 */
export function sectionUpdates(
  enumeration: Readonly<ScopedEnumeration>,
): Map<ScopeSection, SectionUpdate> {
  const updates = new Map<ScopeSection, SectionUpdate>();
  for (const target of enumeration.targets) {
    let update = updates.get(target.section);
    if (update === undefined) {
      update = { paths: [], roots: [], items: [], skippedItems: [], errors: [] };
      updates.set(target.section, update);
    }
    update.paths.push(target.path);
    if (target.relativePath !== null) update.roots.push(target.relativePath);
    const { content } = target;
    if (target.status === 'downloaded') update.items.push(...content.items.map(withoutNullOwner));
    update.skippedItems.push(...content.skippedItems.map(withoutNullOwner));
    update.errors.push(
      ...content.errors.map((entry) =>
        entry.path === undefined ? { ...entry, scopePath: target.path } : { ...entry },
      ),
    );
  }
  return updates;
}

export interface ScopedManifestResult {
  /** Section manifests written, relative to the output folder. */
  written: string[];
  /** Section manifests left unchanged because the existing file could not be merged. */
  failed: { manifest: string; error: string }[];
}

/** Reads, merges and atomically rewrites `<out>/<section>/manifest.json` for each section. */
export async function writeScopedManifests(
  outDir: string,
  enumeration: Readonly<ScopedEnumeration>,
  updatedAt: Date,
): Promise<ScopedManifestResult> {
  const result: ScopedManifestResult = { written: [], failed: [] };
  for (const [section, update] of sectionUpdates(enumeration)) {
    const manifest = `${section}/manifest.json`;
    const file = path.join(outDir, section, 'manifest.json');
    try {
      let existing: unknown;
      try {
        existing = JSON.parse(await readFile(file, 'utf8')) as unknown;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') {
          throw new ScopedManifestError(
            error instanceof SyntaxError ? 'the existing file is not valid JSON' : String(code),
          );
        }
      }
      await writeJsonAtomic(file, mergeSectionManifest(existing, update, updatedAt));
      result.written.push(manifest);
    } catch (error) {
      if (!(error instanceof ScopedManifestError)) throw error;
      result.failed.push({ manifest, error: `${error.message}; not changed` });
    }
  }
  return result;
}

export interface ScopedSectionCounts {
  section: ScopeSection;
  /** Files in downloaded targets. */
  items: number;
  docsAndSheets: number;
  errors: number;
}

/** Per-section counts of a scoped run, in order of first appearance. Pure. */
export function scopedSectionCounts(
  enumeration: Readonly<ScopedEnumeration>,
): ScopedSectionCounts[] {
  return [...sectionUpdates(enumeration)].map(([section, update]) => ({
    section,
    items: update.items.length,
    docsAndSheets: update.skippedItems.length,
    errors: update.errors.length,
  }));
}

/** True when every path resolved and was downloaded or queued without errors. Pure. */
export function scopeComplete(enumeration: Readonly<ScopedEnumeration>): boolean {
  return enumeration.targets.every(
    (target) =>
      (target.status === 'downloaded' || target.status === 'queued') &&
      target.content.errors.length === 0,
  );
}

/**
 * Dry run with `--path`: walks only the given folders (`maxDepth` relative to each path) and
 * reports them per section in the usual dry-run shape. Nothing is downloaded.
 */
export async function scopedDryRun(
  paths: readonly string[],
  include: readonly Section[],
  options: EnumerateScopeOptions,
): Promise<DryRunReport> {
  const enumeration = await enumerateScope(paths, options);
  const summaries = new Map<ScopeSection, DryRunSectionSummary>();
  const devices = new Set<string>();
  for (const target of enumeration.targets) {
    let summary = summaries.get(target.section);
    if (summary === undefined) {
      summary = emptySummary(target.section);
      summaries.set(target.section, summary);
    }
    const { counts, items } = target.content;
    summary.files += counts.files;
    summary.folders += counts.folders;
    summary.docs += counts.docs;
    summary.sheets += counts.sheets;
    summary.unreadableNames += counts.unreadableNames;
    summary.invalidEntries += counts.invalidEntries;
    summary.listingErrors += counts.listingErrors;
    summary.foldersNotListed += counts.foldersNotListed;
    if (target.status === 'not-found' || target.status === 'refused') summary.listingErrors += 1;
    if (target.kind === 'folder') summary.folders += 1;
    for (const item of items) {
      if (item.size !== undefined) {
        summary.bytes += item.size;
        summary.filesWithSize += 1;
      }
      if (item.claimedSha1 !== undefined) summary.filesWithSha1 += 1;
    }
    if (target.section === 'shared-with-me') summary.sharedRoots += 1;
    if (target.section === 'devices') {
      const device = splitRemotePath(target.path)[1];
      if (device !== undefined) devices.add(device);
    }
  }
  const sections = [...summaries.values()];
  const devicesSummary = summaries.get('devices');
  if (devicesSummary !== undefined) devicesSummary.devices = devices.size;
  const totals = dryRunTotals(sections);
  return {
    dryRunVersion: 1,
    scope: [...paths],
    sections,
    notEnumerated: include.filter((section) => section === 'trash'),
    maxDepth: options.maxDepth ?? null,
    totals: { ...totals, listCalls: enumeration.listCalls },
    queue: enumeration.queue,
  };
}
