import type { RunProtonCli } from '../preflight/probes.js';
import {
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
  originalName: string;
  kind: DocKind;
}

/** Pause between consecutive CLI calls made while building the queue (PLAN.md: human pace). */
export const CLI_CALL_DELAY_MS = 200;

export function kindFromMediaType(mediaType: string | undefined): DocKind {
  if (isProtonDoc({ mediaType })) return 'doc';
  if (isProtonSheet({ mediaType })) return 'sheet';
  return 'unknown';
}

/**
 * Normalises a skipped item's `path` to a `/`-separated path relative to the section.
 *
 * UNVERIFIED (HANDOFF.md section 3): upstream writes `path` relative to the section folder; a
 * leading `./` or `/` is stripped and Windows separators are converted, in case it is not.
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

/** Decides whether a queued item is a Doc or a Sheet. Injectable so tests can stub it. */
export type KindResolver = (target: KindTarget) => Promise<DocKind>;

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Reads `uid` and `mediaType` from `filesystem info --json` output. UNVERIFIED shape: the node
 * fields are looked for at the top level and under `node`; an array's first element is used.
 */
export function parseInfoOutput(stdout: string): { uid?: string; mediaType?: string } {
  const parsed: unknown = JSON.parse(stdout.trim());
  const top = recordOf(Array.isArray(parsed) ? parsed[0] : parsed) ?? {};
  const node = recordOf(top.node) ?? {};
  const pick = (key: string): string | undefined => {
    const value = top[key] ?? node[key];
    return typeof value === 'string' ? value : undefined;
  };
  const uid = pick('uid');
  const mediaType = pick('mediaType');
  return {
    ...(uid !== undefined ? { uid } : {}),
    ...(mediaType !== undefined ? { mediaType } : {}),
  };
}

/**
 * Default resolver: `proton-drive filesystem info <remotePath> --json`, then `mediaType`.
 * Any failure, or a node whose uid differs from the queued one (the path resolved to something
 * else), gives `unknown`; phase 2 detects the kind from the editor instead.
 */
export function createInfoKindResolver(
  binary: string,
  run: RunProtonCli = runProtonCli,
): KindResolver {
  return async (target) => {
    try {
      const result = await run(binary, ['filesystem', 'info', target.remotePath], {
        signal: AbortSignal.timeout(60_000),
      });
      if (result.code !== 0) return 'unknown';
      const info = parseInfoOutput(result.stdout);
      if (info.uid !== undefined && info.uid !== target.uid) return 'unknown';
      return kindFromMediaType(info.mediaType);
    } catch {
      return 'unknown';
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
      const remotePath = remotePathFor(section, relativePath, item.originalName);
      let kind: DocKind = 'unknown';
      if (resolveKind !== undefined && remotePath !== null) {
        if (calls > 0) await pause(delayMs);
        calls += 1;
        try {
          kind = await resolveKind({ uid: item.uid, section, remotePath });
        } catch {
          kind = 'unknown';
        }
      }
      result.queue.push({
        uid: item.uid,
        ...ids,
        sectionPath: section,
        relativePath,
        originalName: item.originalName,
        kind,
      });
    }
  }
  return result;
}
