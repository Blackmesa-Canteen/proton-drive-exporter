import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import { ERRORS_DIR, SIDECAR_SUFFIX, SidecarSchema, sha256File } from '../docsExport/output.js';
import { SCOPE_SECTIONS } from '../config.js';
import {
  RunManifestSchema,
  SectionManifestSchema,
  TakeoutNodeManifestSchema,
  type SectionManifest,
  type TakeoutItem,
} from '../protonCli/manifest.js';
import { byteCount, normaliseSha1 } from '../takeout/listing.js';
import { readSectionManifests } from '../takeout/manifests.js';
import { EXPORTER_MANIFEST_FILE } from './exporterManifest.js';
import { sha1File, type VerifyPlan } from './integrity.js';

/**
 * `--verify` (docs/history/PLAN.md 3.3, docs/usage.md "Integrity"): checks an existing export on
 * disk. No network, no CLI, no browser (`--fetch-digests` runs before this, see fetchDigests.ts).
 *
 * - Phase 2: every `<file>.manifest.json` sidecar written by this tool, and every file listed as
 *   exported in exporter-manifest.json: the file must exist with the recorded size and SHA-256
 *   (recorded at download time; nothing in Proton can be compared, the editor converts).
 * - Phase 1: every file named by takeout's per-file manifests (`<file>.manifest.json`,
 *   `manifest.json` in a revisions folder) and by the `items` of the section manifests must exist.
 *   Where an item records `claimedSize` / `claimedSha1` (the size and SHA-1 the uploading app
 *   declared to Proton: written by `--path` and shared-with-me runs from their listing, or by
 *   `--fetch-digests` for takeout), the size is compared and the SHA-1 is computed (streamed) and
 *   compared. Takeout itself records neither (upstream `TakeoutManifestNode` and
 *   `TransferManifestItem` at cli/v0.9.0), so takeout files without fetched digests are checked
 *   for existence only. A digest of another revision than the one takeout wrote (the file changed
 *   in Proton after the export) is not compared.
 */

export type VerifyStatus = 'ok' | 'mismatch' | 'missing';

export interface VerifyProblem {
  phase: 1 | 2;
  status: Exclude<VerifyStatus, 'ok'>;
  /** Relative to the output folder, `/`-separated. */
  file: string;
  detail: string;
}

export interface VerifyCounts {
  ok: number;
  mismatch: number;
  missing: number;
}

export interface VerifyReport {
  verifyVersion: 1;
  startedAt: string;
  finishedAt: string;
  phase2: VerifyCounts;
  phase1: VerifyCounts & {
    /** Files whose size could be compared (takeout's manifests normally record none). */
    sizeChecked: number;
    /** `*.manifest.json` files of unknown shape: only the file next to them was checked. */
    unknownManifests: number;
    /** Files with a declared SHA-1: compared (ok / mismatch) or not found (missing). */
    digest: VerifyCounts;
    /** Present files checked for existence only (no declared size or SHA-1 recorded). */
    existenceOnly: number;
    /** Takeout files whose digest belongs to a newer revision in Proton: not compared. */
    revisionChanged: number;
    /**
     * Takeout files without a recorded digest that `--fetch-digests` has not asked about yet
     * (my-files, devices, photos items with a uid).
     */
    digestsFetchable: number;
  };
  problems: VerifyProblem[];
}

/** What the section manifests record about one file's content in Proton. */
export interface Expectation {
  claimedSize?: number;
  claimedSha1?: string;
  revisionUid?: string;
}

/** Sections whose takeout items `--fetch-digests` can complete. */
export const FETCHABLE_SECTIONS: readonly string[] = ['my-files', 'devices', 'photos'];

function relative(outDir: string, file: string): string {
  return path.relative(outDir, file).split(path.sep).join('/');
}

function insideOutDir(outDir: string, file: string): boolean {
  const rel = path.relative(outDir, file);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function statOf(file: string): Promise<{ size: number; isFile: boolean } | null> {
  try {
    const info = await stat(file);
    return { size: info.size, isFile: info.isFile() };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

/** Every manifest-like JSON file below `outDir`, skipping `_errors/` and temporary files. */
async function manifestFiles(outDir: string): Promise<string[]> {
  const entries = await readdir(outDir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => {
      const rel = relative(outDir, file);
      if (rel.split('/')[0] === ERRORS_DIR) return false;
      const base = path.basename(file);
      return base === 'manifest.json' || base.endsWith(SIDECAR_SUFFIX);
    })
    .sort();
}

/** A size recorded in a manifest object, if any (none in takeout 0.9.0's shape). */
function recordedSize(record: unknown): number | undefined {
  if (typeof record !== 'object' || record === null) return undefined;
  for (const key of ['size', 'bytes', 'claimedSize']) {
    const value = (record as Record<string, unknown>)[key];
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  }
  return undefined;
}

/** The validated claimed values of a section manifest item. Pure. */
export function expectationOf(item: Readonly<TakeoutItem>): Expectation {
  const claimedSize = byteCount(item.claimedSize);
  const claimedSha1 = normaliseSha1(item.claimedSha1);
  const revisionUid =
    typeof item.revisionUid === 'string' && item.revisionUid.length > 0
      ? item.revisionUid
      : undefined;
  return {
    ...(claimedSize !== undefined ? { claimedSize } : {}),
    ...(claimedSha1 !== undefined ? { claimedSha1 } : {}),
    ...(revisionUid !== undefined ? { revisionUid } : {}),
  };
}

/**
 * True for a takeout item that `--fetch-digests` should ask about: in a fetchable section, with a
 * uid, never listed by this tool (no `revisionUid`) and not asked about before. Pure.
 */
export function needsDigestFetch(section: string, item: Readonly<TakeoutItem>): boolean {
  if (!FETCHABLE_SECTIONS.includes(section)) return false;
  if (typeof item.uid !== 'string' || item.uid.length === 0) return false;
  if (typeof item.path !== 'string' || item.path.length === 0) return false;
  if (item.claimedDigestsFetchedAt !== undefined) return false;
  const expectation = expectationOf(item);
  return expectation.claimedSha1 === undefined && expectation.revisionUid === undefined;
}

export interface VerifiableSection {
  section: string;
  manifest: SectionManifest;
  /** Local folders of shared roots that were not downloaded: their items are not on disk. */
  notDownloaded: ReadonlySet<string>;
}

function notDownloadedRoots(json: unknown): Set<string> {
  const roots = (json as { roots?: unknown } | undefined)?.roots;
  const result = new Set<string>();
  if (!Array.isArray(roots)) return result;
  for (const root of roots as unknown[]) {
    const r = root as { localName?: unknown; download?: { status?: unknown } } | null;
    if (typeof r?.localName !== 'string') continue;
    if (r.download?.status !== 'downloaded') result.add(r.localName);
  }
  return result;
}

/**
 * The section manifests `--verify` checks: those named by takeout's run manifest, plus the ones a
 * `--path` run (`exporterScopedManifestVersion`) or a shared-with-me run
 * (`exporterSharedManifestVersion`) wrote or merged.
 */
export async function readVerifiableSections(outDir: string): Promise<VerifiableSection[]> {
  const result: VerifiableSection[] = [];
  const run = RunManifestSchema.safeParse(await readJson(path.join(outDir, 'manifest.json')));
  if (run.success) {
    const { sections } = await readSectionManifests(outDir, run.data).catch(() => ({
      sections: [],
    }));
    for (const entry of sections) {
      result.push({ section: entry.section, manifest: entry.manifest, notDownloaded: new Set() });
    }
  }
  for (const section of SCOPE_SECTIONS) {
    if (result.some((entry) => entry.section === section)) continue;
    const json = await readJson(path.join(outDir, section, 'manifest.json'));
    const marked =
      typeof json === 'object' &&
      json !== null &&
      ('exporterScopedManifestVersion' in json || 'exporterSharedManifestVersion' in json);
    const parsed = SectionManifestSchema.safeParse(json);
    if (marked && parsed.success) {
      result.push({ section, manifest: parsed.data, notDownloaded: notDownloadedRoots(json) });
    }
  }
  return result;
}

function itemOnDisk(
  entry: VerifiableSection,
  item: Readonly<TakeoutItem>,
): item is TakeoutItem & {
  path: string;
} {
  if (item.path === undefined || item.path.length === 0) return false;
  return !entry.notDownloaded.has(item.path.split('/')[0] ?? '');
}

/**
 * What a verification would hash: phase 1 files with a declared SHA-1 that are on disk, and the
 * phase 2 exports with a sidecar. Sizes from `stat`; nothing is read.
 */
export async function planVerification(outDir: string): Promise<VerifyPlan> {
  const plan: VerifyPlan = { files: 0, bytes: 0 };
  const seen = new Set<string>();
  const add = async (file: string) => {
    if (seen.has(file) || !insideOutDir(outDir, file)) return;
    seen.add(file);
    const info = await statOf(file);
    if (info === null || !info.isFile) return;
    plan.files += 1;
    plan.bytes += info.size;
  };
  for (const entry of await readVerifiableSections(outDir)) {
    for (const item of entry.manifest.items) {
      if (!itemOnDisk(entry, item)) continue;
      if (expectationOf(item).claimedSha1 === undefined) continue;
      await add(path.resolve(outDir, entry.section, item.path));
    }
  }
  for (const file of await manifestFiles(outDir)) {
    if (!file.endsWith(SIDECAR_SUFFIX)) continue;
    if (SidecarSchema.safeParse(await readJson(file)).success) {
      await add(file.slice(0, -SIDECAR_SUFFIX.length));
    }
  }
  return plan;
}

export interface VerifyProgress {
  /** Files checked so far (phase 1 and 2). */
  files: number;
  /** Bytes hashed so far. */
  bytesHashed: number;
}

export interface VerifyOptions {
  now?: () => Date;
  /** After each checked file. */
  onProgress?: (progress: Readonly<VerifyProgress>) => void;
}

export async function verifyExport(
  outDir: string,
  options: VerifyOptions = {},
): Promise<VerifyReport> {
  const now = options.now ?? (() => new Date());
  const report: VerifyReport = {
    verifyVersion: 1,
    startedAt: now().toISOString(),
    finishedAt: '',
    phase2: { ok: 0, mismatch: 0, missing: 0 },
    phase1: {
      ok: 0,
      mismatch: 0,
      missing: 0,
      sizeChecked: 0,
      unknownManifests: 0,
      digest: { ok: 0, mismatch: 0, missing: 0 },
      existenceOnly: 0,
      revisionChanged: 0,
      digestsFetchable: 0,
    },
    problems: [],
  };
  const progress: VerifyProgress = { files: 0, bytesHashed: 0 };
  const tick = () => options.onProgress?.(progress);
  const checked = new Set<string>();
  const problem = (entry: VerifyProblem) => {
    report.problems.push(entry);
    const counts = entry.phase === 2 ? report.phase2 : report.phase1;
    counts[entry.status] += 1;
  };

  const checkPhase2 = async (file: string, bytes: number, sha256: string) => {
    if (checked.has(file)) return;
    checked.add(file);
    const rel = relative(outDir, file);
    if (!insideOutDir(outDir, file)) {
      problem({ phase: 2, status: 'mismatch', file: rel, detail: 'outside the output folder' });
      return;
    }
    const info = await statOf(file);
    if (info === null) {
      problem({ phase: 2, status: 'missing', file: rel, detail: 'file not found' });
    } else if (info.size !== bytes) {
      problem({
        phase: 2,
        status: 'mismatch',
        file: rel,
        detail: `size ${info.size} bytes, expected ${bytes}`,
      });
    } else {
      const actual = await sha256File(file);
      progress.bytesHashed += info.size;
      if (actual !== sha256) {
        problem({ phase: 2, status: 'mismatch', file: rel, detail: 'SHA-256 differs' });
      } else {
        report.phase2.ok += 1;
      }
    }
    progress.files += 1;
    tick();
  };

  /** `expected.claimedSha1` is compared only for a regular file of the right size. */
  const checkPhase1 = async (file: string, expected: Expectation) => {
    if (checked.has(file)) return;
    checked.add(file);
    const rel = relative(outDir, file);
    if (!insideOutDir(outDir, file)) {
      problem({ phase: 1, status: 'mismatch', file: rel, detail: 'outside the output folder' });
      return;
    }
    const digest = expected.claimedSha1;
    const info = await statOf(file);
    progress.files += 1;
    if (info === null) {
      if (digest !== undefined) report.phase1.digest.missing += 1;
      problem({ phase: 1, status: 'missing', file: rel, detail: 'file not found' });
      tick();
      return;
    }
    if (!info.isFile) {
      // A revisions folder (takeout with `revisions`): its files have their own manifest.
      report.phase1.ok += 1;
      report.phase1.existenceOnly += 1;
      tick();
      return;
    }
    if (expected.claimedSize !== undefined) {
      report.phase1.sizeChecked += 1;
      if (info.size !== expected.claimedSize) {
        if (digest !== undefined) report.phase1.digest.mismatch += 1;
        problem({
          phase: 1,
          status: 'mismatch',
          file: rel,
          detail: `size ${info.size} bytes, the uploader declared ${expected.claimedSize}`,
        });
        tick();
        return;
      }
    }
    if (digest !== undefined) {
      const actual = await sha1File(file);
      progress.bytesHashed += info.size;
      if (actual !== digest) {
        report.phase1.digest.mismatch += 1;
        problem({
          phase: 1,
          status: 'mismatch',
          file: rel,
          detail: 'SHA-1 differs from the one the uploader declared to Proton',
        });
        tick();
        return;
      }
      report.phase1.digest.ok += 1;
    } else if (expected.claimedSize === undefined) {
      report.phase1.existenceOnly += 1;
    }
    report.phase1.ok += 1;
    tick();
  };

  // What the section manifests record, by node uid (for takeout's per-file manifests).
  const sections = await readVerifiableSections(outDir);
  const byUid = new Map<string, Expectation>();
  for (const entry of sections) {
    for (const item of entry.manifest.items) {
      if (needsDigestFetch(entry.section, item)) report.phase1.digestsFetchable += 1;
      if (typeof item.uid === 'string' && item.uid.length > 0) {
        byUid.set(item.uid, expectationOf(item));
      }
    }
  }

  for (const file of await manifestFiles(outDir)) {
    const json = await readJson(file);
    const sidecar = SidecarSchema.safeParse(json);
    if (sidecar.success) {
      await checkPhase2(
        file.slice(0, -SIDECAR_SUFFIX.length),
        sidecar.data.bytes,
        sidecar.data.sha256,
      );
      continue;
    }
    const node = TakeoutNodeManifestSchema.safeParse(json);
    if (node.success) {
      const recorded = byUid.get(node.data.uid) ?? {};
      const latest = node.data.latestRevision;
      if (latest !== undefined) {
        const changed =
          recorded.revisionUid !== undefined &&
          latest.uid !== undefined &&
          recorded.revisionUid !== latest.uid;
        if (changed) report.phase1.revisionChanged += 1;
        const size = recordedSize(latest) ?? recordedSize(node.data);
        const expected: Expectation = changed
          ? size !== undefined
            ? { claimedSize: size }
            : {}
          : {
              ...recorded,
              ...(recorded.claimedSize === undefined && size !== undefined
                ? { claimedSize: size }
                : {}),
            };
        await checkPhase1(path.resolve(path.dirname(file), latest.path), expected);
      }
      for (const revision of node.data.previousRevisions ?? []) {
        const size = recordedSize(revision);
        await checkPhase1(
          path.resolve(path.dirname(file), revision.path),
          size !== undefined ? { claimedSize: size } : {},
        );
      }
      continue;
    }
    if (path.basename(file) !== 'manifest.json') {
      // `<file>.manifest.json` that is neither ours nor takeout's known shape.
      report.phase1.unknownManifests += 1;
      await checkPhase1(file.slice(0, -SIDECAR_SUFFIX.length), {});
    }
  }

  // Section manifests: every exported item must still be there (and match what is recorded).
  for (const entry of sections) {
    for (const item of entry.manifest.items) {
      if (!itemOnDisk(entry, item)) continue;
      await checkPhase1(path.resolve(outDir, entry.section, item.path), expectationOf(item));
    }
  }

  // Exports listed in exporter-manifest.json whose sidecar may be gone as well.
  const exporter = await readJson(path.join(outDir, EXPORTER_MANIFEST_FILE));
  const exported = (exporter as { phase2?: { report?: { exported?: unknown } } } | undefined)
    ?.phase2?.report?.exported;
  if (Array.isArray(exported)) {
    for (const entry of exported as unknown[]) {
      const e = entry as { file?: unknown; bytes?: unknown; sha256?: unknown };
      if (typeof e.file !== 'string' || typeof e.bytes !== 'number') continue;
      if (typeof e.sha256 !== 'string') continue;
      await checkPhase2(path.resolve(outDir, e.file), e.bytes, e.sha256);
    }
  }

  report.finishedAt = now().toISOString();
  return report;
}

/** Files checked in both phases (ok, mismatch or missing). Pure. */
export function verifiedCount(report: Readonly<VerifyReport>): number {
  const sum = (c: VerifyCounts) => c.ok + c.mismatch + c.missing;
  return sum(report.phase1) + sum(report.phase2);
}

/** No problems, and at least one file was checked (an empty folder is not a valid export). */
export function verifyPassed(report: Readonly<VerifyReport>): boolean {
  return report.problems.length === 0 && verifiedCount(report) > 0;
}
