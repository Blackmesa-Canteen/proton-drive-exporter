import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, link, lstat, mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import type { QueuedDocument } from '../takeout/docsQueue.js';
import { writeJsonAtomic } from '../util/fs.js';
import type { EditorKind, ExportFormat } from './selectors.js';
import { formatExtension } from './selectors.js';

export const SIDECAR_SUFFIX = '.manifest.json';
export const ERRORS_DIR = '_errors';
/** Highest `-<n>` suffix tried before giving up on a free name. */
export const MAX_COLLISION_SUFFIX = 999;

export class UnsafePathError extends Error {
  override readonly name = 'UnsafePathError';
}

/** Per-file sidecar `<target>.manifest.json` (docs/history/PLAN.md 3.2 step 5). */
export const SidecarSchema = z.object({
  exporterSidecarVersion: z.literal(1),
  uid: z.string(),
  volumeId: z.string(),
  linkId: z.string(),
  kind: z.enum(['doc', 'sheet']),
  format: z.string(),
  sectionPath: z.string(),
  relativePath: z.string(),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  exportedAt: z.string(),
  /** Holds node IDs only, nothing secret. */
  editorUrl: z.string(),
  toolVersion: z.string(),
});
export type Sidecar = z.infer<typeof SidecarSchema>;

function safeSegments(value: string, label: string): string[] {
  const segments = value
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.');
  for (const segment of segments) {
    // eslint-disable-next-line no-control-regex
    if (segment === '..' || /[\u0000-\u001f]/.test(segment)) {
      throw new UnsafePathError(`${label} contains an unsafe path segment`);
    }
  }
  return segments;
}

/**
 * `<outDir>/<sectionPath>/<relativePath>.<ext>` without collision handling. Refuses `..` and
 * control characters, so a manifest entry can never point outside the output folder.
 */
export function baseTargetPath(
  outDir: string,
  doc: Pick<QueuedDocument, 'sectionPath' | 'relativePath'>,
  format: ExportFormat,
): string {
  const section = safeSegments(doc.sectionPath, 'section path');
  const relative = safeSegments(doc.relativePath, 'document path');
  if (section.length === 0 || relative.length === 0) {
    throw new UnsafePathError('document path is empty');
  }
  const target = path.join(outDir, ...section, ...relative);
  return `${target}.${formatExtension(format)}`;
}

/** `name.docx` → `name-<n>.docx`; n = 0 returns the path unchanged. */
export function withSuffix(target: string, n: number): string {
  if (n === 0) return target;
  const ext = path.extname(target);
  return `${target.slice(0, target.length - ext.length)}-${n}${ext}`;
}

export function sidecarPath(target: string): string {
  return `${target}${SIDECAR_SUFFIX}`;
}

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Candidates in order: `name.ext`, `name-1.ext`, `name-2.ext`, ... */
export function* targetCandidates(base: string): Generator<string> {
  for (let n = 0; n <= MAX_COLLISION_SUFFIX; n += 1) yield withSuffix(base, n);
}

/** First candidate where neither the file nor its sidecar exists. Never overwrites. */
export async function freeTargetPath(base: string): Promise<string> {
  for (const candidate of targetCandidates(base)) {
    if (!(await exists(candidate)) && !(await exists(sidecarPath(candidate)))) return candidate;
  }
  throw new UnsafePathError(`no free file name after ${MAX_COLLISION_SUFFIX} attempts`);
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

async function readSidecar(file: string): Promise<Sidecar | null> {
  try {
    const parsed = SidecarSchema.safeParse(JSON.parse(await readFile(file, 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export interface ExistingExport {
  file: string;
  sidecar: Sidecar;
}

/**
 * Resume: the first candidate path whose sidecar names this uid and format and whose file still
 * has the recorded sha256. A sidecar whose file changed or vanished does not count.
 */
export async function findExistingExport(
  outDir: string,
  doc: Pick<QueuedDocument, 'uid' | 'sectionPath' | 'relativePath'>,
  format: ExportFormat,
): Promise<ExistingExport | null> {
  const base = baseTargetPath(outDir, doc, format);
  for (const candidate of targetCandidates(base)) {
    const sidecarFile = sidecarPath(candidate);
    const fileExists = await exists(candidate);
    const sidecarExists = await exists(sidecarFile);
    if (!fileExists && !sidecarExists) return null;
    if (!fileExists || !sidecarExists) continue;
    const sidecar = await readSidecar(sidecarFile);
    if (sidecar?.uid !== doc.uid || sidecar.format !== format) continue;
    try {
      if ((await stat(candidate)).size !== sidecar.bytes) continue;
      if ((await sha256File(candidate)) === sidecar.sha256) return { file: candidate, sidecar };
    } catch {
      continue;
    }
  }
  return null;
}

/** Temporary download location in the target's folder, so the final rename stays atomic. */
export function tempPathFor(target: string): string {
  return path.join(path.dirname(target), `.pde-${randomBytes(6).toString('hex')}.part`);
}

export async function ensureParentDir(target: string): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
}

/**
 * Moves `temp` to `target` without ever replacing an existing file: a hard link fails with
 * EEXIST if the target appeared meanwhile. Filesystems without hard links fall back to
 * check-then-rename. Returns the path actually used (a collision moves to the next suffix).
 */
export async function placeFile(temp: string, base: string): Promise<string> {
  await chmod(temp, 0o600);
  for (let tries = 0; tries < 5; tries += 1) {
    const target = await freeTargetPath(base);
    try {
      await link(temp, target);
      await rm(temp, { force: true });
      return target;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') continue;
      if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'ENOSYS') {
        if (await exists(target)) continue;
        await rename(temp, target);
        return target;
      }
      throw error;
    }
  }
  throw new UnsafePathError('could not find a free file name');
}

export interface SidecarInput {
  doc: Pick<QueuedDocument, 'uid' | 'volumeId' | 'linkId' | 'sectionPath' | 'relativePath'>;
  kind: EditorKind;
  format: ExportFormat;
  bytes: number;
  sha256: string;
  exportedAt: Date;
  editorUrl: string;
  toolVersion: string;
}

/** Pure: the sidecar object. */
export function buildSidecar(input: SidecarInput): Sidecar {
  return {
    exporterSidecarVersion: 1,
    uid: input.doc.uid,
    volumeId: input.doc.volumeId,
    linkId: input.doc.linkId,
    kind: input.kind,
    format: input.format,
    sectionPath: input.doc.sectionPath,
    relativePath: input.doc.relativePath,
    bytes: input.bytes,
    sha256: input.sha256,
    exportedAt: input.exportedAt.toISOString(),
    editorUrl: input.editorUrl,
    toolVersion: input.toolVersion,
  };
}

export async function writeSidecar(target: string, sidecar: Sidecar): Promise<string> {
  const file = sidecarPath(target);
  await writeJsonAtomic(file, sidecar);
  return file;
}

/** `volume==~link==` → `volume___link__`: safe as a file name on every platform. */
export function uidSafe(uid: string): string {
  return uid.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 200) || 'document';
}

export function errorScreenshotPath(outDir: string, uid: string): string {
  return path.join(outDir, ERRORS_DIR, `${uidSafe(uid)}.png`);
}
