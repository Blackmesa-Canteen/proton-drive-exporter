import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import { ERRORS_DIR, SIDECAR_SUFFIX, SidecarSchema, sha256File } from '../docsExport/output.js';
import { SCOPE_SECTIONS } from '../config.js';
import {
  RunManifestSchema,
  SectionManifestSchema,
  TakeoutNodeManifestSchema,
  type SectionManifest,
} from '../protonCli/manifest.js';
import { readSectionManifests } from '../takeout/manifests.js';
import { EXPORTER_MANIFEST_FILE } from './exporterManifest.js';

/**
 * `--verify` (docs/history/PLAN.md 3.3): checks an existing export on disk. No network, no CLI, no browser.
 *
 * - Phase 2: every `<file>.manifest.json` sidecar written by this tool, and every file listed as
 *   exported in exporter-manifest.json: the file must exist with the recorded size and SHA-256.
 * - Phase 1: takeout's per-file manifests (`<file>.manifest.json`, `manifest.json` in a revisions
 *   folder) and the `items` of the section manifests: every file they name must exist. Takeout
 *   records no size or checksum (upstream `TakeoutManifestNode` at cli/v0.9.0, source-verified
 *   only), so phase 1 is checked for existence; a size is compared only if a manifest has one.
 *   Section manifests written or merged by a scoped run (`--path`, marked with
 *   `exporterScopedManifestVersion`) are checked the same way, also without a takeout run manifest.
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
  };
  problems: VerifyProblem[];
}

function relative(outDir: string, file: string): string {
  return path.relative(outDir, file).split(path.sep).join('/');
}

function insideOutDir(outDir: string, file: string): boolean {
  const rel = path.relative(outDir, file);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function sizeOf(file: string): Promise<number | null> {
  try {
    return (await stat(file)).size;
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

export interface VerifyOptions {
  now?: () => Date;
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
    phase1: { ok: 0, mismatch: 0, missing: 0, sizeChecked: 0, unknownManifests: 0 },
    problems: [],
  };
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
    const size = await sizeOf(file);
    if (size === null) {
      problem({ phase: 2, status: 'missing', file: rel, detail: 'file not found' });
    } else if (size !== bytes) {
      problem({
        phase: 2,
        status: 'mismatch',
        file: rel,
        detail: `size ${size} bytes, expected ${bytes}`,
      });
    } else if ((await sha256File(file)) !== sha256) {
      problem({ phase: 2, status: 'mismatch', file: rel, detail: 'SHA-256 differs' });
    } else {
      report.phase2.ok += 1;
    }
  };

  const checkPhase1 = async (file: string, expectedSize: number | undefined) => {
    if (checked.has(file)) return;
    checked.add(file);
    const rel = relative(outDir, file);
    if (!insideOutDir(outDir, file)) {
      problem({ phase: 1, status: 'mismatch', file: rel, detail: 'outside the output folder' });
      return;
    }
    const size = await sizeOf(file);
    if (size === null) {
      problem({ phase: 1, status: 'missing', file: rel, detail: 'file not found' });
      return;
    }
    if (expectedSize !== undefined) {
      report.phase1.sizeChecked += 1;
      if (size !== expectedSize) {
        problem({
          phase: 1,
          status: 'mismatch',
          file: rel,
          detail: `size ${size} bytes, expected ${expectedSize}`,
        });
        return;
      }
    }
    report.phase1.ok += 1;
  };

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
      const revisions = [node.data.latestRevision, ...(node.data.previousRevisions ?? [])];
      for (const revision of revisions) {
        if (revision === undefined) continue;
        const target = path.resolve(path.dirname(file), revision.path);
        await checkPhase1(target, recordedSize(revision) ?? recordedSize(node.data));
      }
      continue;
    }
    if (path.basename(file) !== 'manifest.json') {
      // `<file>.manifest.json` that is neither ours nor takeout's known shape.
      report.phase1.unknownManifests += 1;
      await checkPhase1(file.slice(0, -SIDECAR_SUFFIX.length), undefined);
    }
  }

  // Section manifests: every exported item must still be there.
  const sectionManifests: { section: string; manifest: SectionManifest }[] = [];
  const run = RunManifestSchema.safeParse(await readJson(path.join(outDir, 'manifest.json')));
  if (run.success) {
    const { sections } = await readSectionManifests(outDir, run.data).catch(() => ({
      sections: [],
    }));
    sectionManifests.push(...sections);
  }
  for (const section of SCOPE_SECTIONS) {
    if (sectionManifests.some((entry) => entry.section === section)) continue;
    const json = await readJson(path.join(outDir, section, 'manifest.json'));
    const marked =
      typeof json === 'object' && json !== null && 'exporterScopedManifestVersion' in json;
    const parsed = SectionManifestSchema.safeParse(json);
    if (marked && parsed.success) sectionManifests.push({ section, manifest: parsed.data });
  }
  for (const { section, manifest } of sectionManifests) {
    for (const item of manifest.items) {
      if (item.path === undefined || item.path.length === 0) continue;
      await checkPhase1(path.resolve(outDir, section, item.path), undefined);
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
