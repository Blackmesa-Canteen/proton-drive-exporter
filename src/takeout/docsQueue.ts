import type { RunProtonCli } from '../preflight/probes.js';
import {
  NodeEntitySchema,
  isDocsSkippedItem,
  isProtonDoc,
  isProtonSheet,
  splitNodeUid,
  type SkippedItem,
} from '../protonCli/manifest.js';
import { runProtonCli } from '../protonCli/spawn.js';
import { sleep as defaultSleep, type Sleep } from '../util/sleep.js';
import type { SectionManifestEntry } from './manifests.js';

export type DocKind = 'doc' | 'sheet' | 'unknown';

/** A Proton Doc or Sheet waiting for phase 2 (export through the web editor). */
export interface QueuedDocument {
  uid: string;
  volumeId: string;
  linkId: string;
  /** Section the document belongs to, e.g. `my-files` or `devices`. */
  sectionPath: string;
  /** Path inside the section, including the document's own name (`/`-separated). */
  relativePath: string;
  /** Decrypted name; empty when the CLI could not decrypt it. */
  originalName: string;
  kind: DocKind;
  /**
   * The node's `modificationTime` in Proton (ISO 8601) when the queue was built: from the listing
   * (`--path`, shared-with-me, dry run) or from `filesystem info` (takeout). Absent when it could
   * not be read; such an entry is never re-exported because of a change in Proton.
   */
  modifiedAt?: string | undefined;
}

/** Pause between consecutive CLI calls made while building the queue (docs/history/PLAN.md: human pace). */
export const CLI_CALL_DELAY_MS = 200;

export function kindFromMediaType(mediaType: string | undefined): DocKind {
  if (isProtonDoc({ mediaType })) return 'doc';
  if (isProtonSheet({ mediaType })) return 'sheet';
  return 'unknown';
}

/**
 * Normalises a skipped item's `path` to a `/`-separated path relative to the section.
 *
 * Upstream (transferManifest.ts at cli/v0.9.0) documents `path` as relative to the section root
 * with POSIX separators; not yet seen in a real takeout manifest. A leading `./` or `/` is
 * stripped and Windows separators are converted, in case it differs.
 */
export function normaliseRelativePath(itemPath: string): string {
  return itemPath
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.')
    .join('/');
}

/**
 * Remote path for `filesystem info`, or null when the section has no browsable remote path.
 *
 * ASSUMPTIONS (unverified until a real takeout manifest is recorded):
 * - `my-files` items: `path` is relative to the My files root, so the remote path is
 *   `/my-files/<path>`;
 * - `devices` items: `path` starts with the device name, so the remote path is
 *   `/devices/<device>/<rest>` = `/devices/<path>`;
 * - the last segment of `path` may be the sanitised local name, so it is replaced by
 *   `originalName`; folder segments above it are assumed unchanged;
 * - other sections (photos) cannot hold Docs/Sheets and are not resolved.
 * A wrong guess only makes `filesystem info` fail or return another node; both end as `unknown`.
 */
export function remotePathFor(
  section: string,
  relativePath: string,
  originalName: string,
): string | null {
  if (section !== 'my-files' && section !== 'devices') return null;
  const segments = relativePath.split('/').filter((segment) => segment.length > 0);
  if (originalName.length > 0 && !originalName.includes('/')) {
    segments.splice(Math.max(segments.length - 1, 0), 1, originalName);
  }
  if (segments.length === 0) return null;
  if (section === 'devices' && segments.length < 2) return null;
  return `/${section}/${segments.join('/')}`;
}

export interface KindTarget {
  uid: string;
  section: string;
  remotePath: string;
}

/** What `filesystem info` told about a queued item. */
export interface ResolvedNode {
  kind: DocKind;
  /** The node's `modificationTime`, when the path resolved to the queued node. */
  modifiedAt?: string;
}

/**
 * Decides whether a queued item is a Doc or a Sheet (and when it last changed, if known).
 * Injectable so tests can stub it; a plain kind is accepted too.
 */
export type KindResolver = (target: KindTarget) => Promise<DocKind | ResolvedNode>;

/**
 * Reads `uid`, `mediaType` and `modificationTime` from `filesystem info --json` output: one node
 * object at the top level (verified for folders and for a Proton Doc with 0.9.0, see
 * test/fixtures/real/ and docs/facts.md). Throws on output that is not such a node.
 */
export function parseInfoOutput(stdout: string): {
  uid: string;
  mediaType?: string;
  modificationTime: string;
} {
  const node = NodeEntitySchema.parse(JSON.parse(stdout.trim()));
  return {
    uid: node.uid,
    ...(node.mediaType !== undefined ? { mediaType: node.mediaType } : {}),
    modificationTime: node.modificationTime,
  };
}

/**
 * Default resolver: `proton-drive filesystem info <remotePath> --json`, then `mediaType` and
 * `modificationTime`. Any failure, or a node whose uid differs from the queued one (the path
 * resolved to something else), gives `unknown` without a time; phase 2 detects the kind from the
 * editor instead.
 */
export function createInfoKindResolver(
  binary: string,
  run: RunProtonCli = runProtonCli,
): (target: KindTarget) => Promise<ResolvedNode> {
  return async (target) => {
    try {
      const result = await run(binary, ['filesystem', 'info', target.remotePath], {
        signal: AbortSignal.timeout(60_000),
      });
      if (result.code !== 0) return { kind: 'unknown' };
      const info = parseInfoOutput(result.stdout);
      if (info.uid !== target.uid) return { kind: 'unknown' };
      return { kind: kindFromMediaType(info.mediaType), modifiedAt: info.modificationTime };
    } catch {
      return { kind: 'unknown' };
    }
  };
}

export interface CollectDocsQueueOptions {
  /** Defaults to `unknown` for every item (no CLI calls). */
  resolveKind?: KindResolver;
  sleep?: Sleep;
  delayMs?: number;
}

export interface DocsQueue {
  queue: QueuedDocument[];
  /** Docs/Sheets skipped items whose uid is not `volumeId~linkId` (cannot be opened). */
  invalid: SkippedItem[];
}

/**
 * Builds the phase 2 queue: every skipped item whose reason is exactly `DOCS_SKIP_REASON`.
 * Kinds are resolved one item at a time with a pause between resolver calls; never in parallel.
 */
export async function collectDocsQueue(
  sectionManifests: readonly SectionManifestEntry[],
  options: CollectDocsQueueOptions = {},
): Promise<DocsQueue> {
  const resolveKind = options.resolveKind;
  const pause = options.sleep ?? defaultSleep;
  const delayMs = options.delayMs ?? CLI_CALL_DELAY_MS;
  const result: DocsQueue = { queue: [], invalid: [] };
  let calls = 0;

  for (const { section, manifest } of sectionManifests) {
    for (const item of manifest.skippedItems) {
      if (!isDocsSkippedItem(item)) continue;
      let ids: { volumeId: string; linkId: string };
      try {
        ids = splitNodeUid(item.uid);
      } catch {
        result.invalid.push(item);
        continue;
      }
      const relativePath = normaliseRelativePath(item.path);
      const originalName = item.originalName ?? '';
      const remotePath = remotePathFor(section, relativePath, originalName);
      let resolved: ResolvedNode = { kind: 'unknown' };
      if (resolveKind !== undefined && remotePath !== null) {
        if (calls > 0) await pause(delayMs);
        calls += 1;
        try {
          const answer = await resolveKind({ uid: item.uid, section, remotePath });
          resolved = typeof answer === 'string' ? { kind: answer } : answer;
        } catch {
          resolved = { kind: 'unknown' };
        }
      }
      result.queue.push({
        uid: item.uid,
        ...ids,
        sectionPath: section,
        relativePath,
        originalName,
        kind: resolved.kind,
        ...(resolved.modifiedAt !== undefined ? { modifiedAt: resolved.modifiedAt } : {}),
      });
    }
  }
  return result;
}
