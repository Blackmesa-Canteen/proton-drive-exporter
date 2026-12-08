import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import { TakeoutItemSchema } from '../protonCli/manifest.js';
import { escapeRemoteSegment, isCliNodeUid } from '../protonCli/paths.js';
import { needsDigestFetch, readVerifiableSections } from '../report/verify.js';
import { writeJsonAtomic } from '../util/fs.js';
import { sleep as defaultSleep, type Sleep } from '../util/sleep.js';
import { CLI_CALL_DELAY_MS } from './docsQueue.js';
import { claimedContent } from './listing.js';
import type { ResolveNode } from './scoped.js';

/**
 * `--verify --fetch-digests`: takeout's manifests record no size and no digest (upstream
 * `TakeoutManifestNode` / `TransferManifestItem` at cli/v0.9.0), so before hashing, this asks the
 * official CLI for each takeout file that is on disk and has no recorded digest:
 * `filesystem info <path> --json` (read-only, one call at a time, 200 ms apart, through the CLI's
 * shell session when available). The active revision's `claimedSize`, `claimedDigests.sha1` and
 * `uid` are cached on the item in `<out>/<section>/manifest.json` together with
 * `claimedDigestsFetchedAt`, so a later `--verify` needs no CLI for them.
 *
 * Remote paths address the node by UID below its section (official CLI 0.9.0 paths.ts
 * `getNodeByPath`: a UID segment resolves with `sdk.getNode(uid)`):
 * - my-files: `/my-files/<uid>` (verified on 2026-12-08 with a real file in /my-files/pde-test);
 * - devices: `/devices/<device folder name>/<uid>` (source-read only; the device must resolve by
 *   that name, which is takeout's local folder name and normally the device name);
 * - photos: `/photos/<uid>` (`getPhotoNodeByPath` → `photosSdk.getNode`; source-read only).
 * The answer is used only when its `uid` equals the item's uid.
 */

/** Rough time per lookup through the CLI shell, pause included (for the estimate only). */
export const FETCH_SECONDS_PER_FILE = 0.7;

/** Lookups in a row that must all fail before the fetch stops (likely not logged in). */
const FIRST_FAILURES_STOP = 3;

/** Manifest is rewritten after this many lookups, so an interrupted fetch keeps its work. */
const CHECKPOINT_EVERY = 100;

/** CLI path for a takeout item's node, or null when it cannot be addressed. Pure. */
export function digestRemotePath(section: string, itemPath: string, uid: string): string | null {
  if (!isCliNodeUid(uid)) return null;
  if (section === 'my-files') return `/my-files/${uid}`;
  if (section === 'photos') return `/photos/${uid}`;
  if (section === 'devices') {
    const device = itemPath.split('/')[0];
    if (device === undefined || device.length === 0) return null;
    const segment = escapeRemoteSegment(device);
    return segment === null ? null : `/devices/${segment}/${uid}`;
  }
  return null;
}

export interface DigestCandidate {
  section: string;
  /** Index in the section manifest's `items`. */
  index: number;
  uid: string;
  remotePath: string;
}

export interface FetchDigestsPlan {
  candidates: DigestCandidate[];
  /** Items that need a digest but cannot be addressed in a CLI path. */
  unaddressable: number;
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

/** Takeout files on disk without a digest, and the CLI path to ask for each. Reads only. */
export async function planDigestFetch(outDir: string): Promise<FetchDigestsPlan> {
  const plan: FetchDigestsPlan = { candidates: [], unaddressable: 0 };
  for (const entry of await readVerifiableSections(outDir)) {
    for (const [index, item] of entry.manifest.items.entries()) {
      if (!needsDigestFetch(entry.section, item)) continue;
      const uid = item.uid as string;
      const itemPath = item.path as string;
      const file = path.resolve(outDir, entry.section, ...itemPath.split('/'));
      const rel = path.relative(path.join(outDir, entry.section), file);
      if (rel.startsWith('..') || path.isAbsolute(rel) || !(await isFile(file))) continue;
      const remotePath = digestRemotePath(entry.section, itemPath, uid);
      if (remotePath === null) {
        plan.unaddressable += 1;
        continue;
      }
      plan.candidates.push({ section: entry.section, index, uid, remotePath });
    }
  }
  return plan;
}

export interface FetchDigestsOptions {
  resolveNode: ResolveNode;
  now?: () => Date;
  sleep?: Sleep;
  delayMs?: number;
  /** After each lookup: lookups done, lookups planned. */
  onProgress?: (done: number, total: number) => void;
}

export interface FetchDigestsResult {
  /** Lookups planned (takeout files on disk without a digest). */
  planned: number;
  /** Lookups that returned the node: digest cached (or the node has none, see `withoutDigest`). */
  fetched: number;
  /** Found, but Proton holds no SHA-1 for it (old upload, or a client that declared none). */
  withoutDigest: number;
  /** Not found, or answered with another node: nothing cached, asked again next time. */
  failed: number;
  unaddressable: number;
  /** Set when the fetch stopped before the end, with the reason. */
  stopped: string | null;
  /** Section manifests rewritten, relative to the output folder. */
  written: string[];
}

/**
 * Fetches the claimed digests for `plan` (see `planDigestFetch`) and caches them in the section
 * manifests. Strictly one lookup at a time with `delayMs` between them.
 */
export async function fetchDigests(
  outDir: string,
  plan: Readonly<FetchDigestsPlan>,
  options: FetchDigestsOptions,
): Promise<FetchDigestsResult> {
  const now = options.now ?? (() => new Date());
  const pause = options.sleep ?? defaultSleep;
  const delayMs = options.delayMs ?? CLI_CALL_DELAY_MS;
  const result: FetchDigestsResult = {
    planned: plan.candidates.length,
    fetched: 0,
    withoutDigest: 0,
    failed: 0,
    unaddressable: plan.unaddressable,
    stopped: null,
    written: [],
  };
  const bySection = new Map<string, DigestCandidate[]>();
  for (const candidate of plan.candidates) {
    bySection.set(candidate.section, [...(bySection.get(candidate.section) ?? []), candidate]);
  }
  let calls = 0;
  for (const [section, candidates] of bySection) {
    const file = path.join(outDir, section, 'manifest.json');
    const json = JSON.parse(await readFile(file, 'utf8')) as { items?: unknown };
    if (!Array.isArray(json.items)) continue;
    const items = json.items as unknown[];
    let dirty = 0;
    const save = async () => {
      if (dirty === 0) return;
      await writeJsonAtomic(file, json);
      dirty = 0;
      const rel = `${section}/manifest.json`;
      if (!result.written.includes(rel)) result.written.push(rel);
    };
    for (const candidate of candidates) {
      if (calls > 0) await pause(delayMs);
      calls += 1;
      const node = await options.resolveNode(candidate.remotePath);
      const raw = items[candidate.index];
      const item = TakeoutItemSchema.safeParse(raw);
      if (node === null || node.uid !== candidate.uid || !item.success) {
        result.failed += 1;
      } else {
        const content = claimedContent(node);
        items[candidate.index] = {
          ...(raw as Record<string, unknown>),
          ...content,
          claimedDigestsFetchedAt: now().toISOString(),
        };
        dirty += 1;
        result.fetched += 1;
        if (content.claimedSha1 === undefined) result.withoutDigest += 1;
      }
      options.onProgress?.(calls, plan.candidates.length);
      if (calls === FIRST_FAILURES_STOP && result.failed === calls) {
        result.stopped =
          `the first ${calls} lookups failed; is the official CLI logged in ` +
          '(proton-drive auth login)?';
        break;
      }
      if (dirty >= CHECKPOINT_EVERY) await save();
    }
    await save();
    if (result.stopped !== null) break;
  }
  return result;
}
