import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { cliLocalSegment } from '../protonCli/paths.js';
import type { QueuedDocument } from '../takeout/docsQueue.js';
import { writeJsonAtomic } from '../util/fs.js';
import type { EditorKind, ExportFormat } from './selectors.js';
import { formatExtension } from './selectors.js';

export const SIDECAR_SUFFIX = '.manifest.json';
export const ERRORS_DIR = '_errors';
/** Highest `-<n>` suffix tried before giving up on a free name. */
export const MAX_COLLISION_SUFFIX = 999;
/** Longest file name most file systems accept (ext4, btrfs, APFS, NTFS: 255 bytes or units). */
export const MAX_NAME_BYTES = 255;
/** Name used when nothing usable is left of a document's name. */
export const FALLBACK_NAME = 'Untitled';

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
  /**
   * The document's `modificationTime` in Proton as queued for this export (ISO 8601). Absent when
   * the queue did not know it (and in sidecars written before 0.1.0). Optional, so the sidecar
   * version stays 1.
   */
  sourceModifiedAt: z.string().optional(),
  /**
   * When a later export because of a newer `modificationTime` gave byte-identical content: that
   * duplicate was discarded and `sourceModifiedAt` moved to the newer time. Optional.
   */
  confirmedUnchangedAt: z.string().optional(),
  /**
   * `contentFingerprint` of the file at export time: what a later re-export is compared with to
   * tell a real change from a new export time. Optional (absent in older sidecars; then it is
   * computed from the file).
   */
  contentFingerprint: z.string().optional(),
});
export type Sidecar = z.infer<typeof SidecarSchema>;

/**
 * `/`-separated segments of a queue path. Refuses `..` and control characters, so a manifest
 * entry can never point outside the output folder. A backslash is a character of a name, not a
 * separator (the official CLI turns it into `_`, see `cliLocalSegment`).
 */
function safeSegments(value: string, label: string): string[] {
  const segments = value.split('/').filter((segment) => segment.length > 0 && segment !== '.');
  for (const segment of segments) {
    // eslint-disable-next-line no-control-regex
    if (segment === '..' || /[\u0000-\u001f]/.test(segment)) {
      throw new UnsafePathError(`${label} contains an unsafe path segment`);
    }
  }
  return segments;
}

/** CON, PRN, AUX, NUL, COM1-9, LPT1-9, with or without an extension (case-insensitive). */
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** User-perceived characters (grapheme clusters) when `Intl.Segmenter` exists, else code points. */
function graphemes(text: string): string[] {
  if (typeof Intl.Segmenter === 'function') {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    return Array.from(segmenter.segment(text), (part) => part.segment);
  }
  return Array.from(text);
}

/** The longest prefix of `text` of at most `maxBytes` UTF-8 bytes, cut between graphemes. Pure. */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (utf8Bytes(text) <= maxBytes) return text;
  let result = '';
  let bytes = 0;
  for (const part of graphemes(text)) {
    const size = utf8Bytes(part);
    if (bytes + size > maxBytes) break;
    result += part;
    bytes += size;
  }
  return result;
}

const EDGE_SPACES_AND_DOTS = /^[\s.]+|[\s.]+$/gu;

/**
 * The base name (without the export extension) of a Doc/Sheet export, from the last segment of
 * its queue path. Pure.
 * - the official CLI's local-name rules (`cliLocalSegment`: `/`, `\`, `<>:"|?*` and control
 *   characters become `_`), and no leading or trailing spaces or dots;
 * - a name that already ends with `.<ext>` does not get it twice;
 * - Windows device names (CON, PRN, AUX, NUL, COM1-9, LPT1-9, also with an extension) get a `_`
 *   in front;
 * - capped so that `<base>-999.<ext>.manifest.json` (the longest name this tool writes for it,
 *   sidecar and collision suffix included) fits in `MAX_NAME_BYTES` bytes of UTF-8, cut between
 *   graphemes;
 * - never empty: `FALLBACK_NAME` when nothing is left.
 * Folder segments are not changed beyond `cliLocalSegment`: they must match the folders the
 * official CLI created for the downloaded files around the document.
 */
export function exportBaseName(name: string, ext: string): string {
  const trimmed = name.replace(EDGE_SPACES_AND_DOTS, '');
  // Trimmed first: `cliLocalSegment` would turn an empty name into `_`.
  let base = trimmed.length === 0 ? '' : cliLocalSegment(trimmed).replace(EDGE_SPACES_AND_DOTS, '');
  const suffix = `.${ext}`;
  if (base.toLowerCase().endsWith(suffix.toLowerCase()) && base.length > suffix.length) {
    base = base.slice(0, -suffix.length).replace(EDGE_SPACES_AND_DOTS, '');
  }
  if (base.length === 0) base = FALLBACK_NAME;
  if (WINDOWS_RESERVED.test(base)) base = `_${base}`;
  const reserved = utf8Bytes(`-${MAX_COLLISION_SUFFIX}${suffix}${SIDECAR_SUFFIX}`);
  base = truncateUtf8(base, MAX_NAME_BYTES - reserved).replace(/[\s.]+$/u, '');
  return base.length === 0 ? FALLBACK_NAME : base;
}

/**
 * `<outDir>/<sectionPath>/<folders>/<base>.<ext>` without collision handling: every folder
 * segment through `cliLocalSegment` (where the official CLI put the files around it), the last
 * one through `exportBaseName`. Refuses `..` and control characters, so a manifest entry can
 * never point outside the output folder.
 */
export function baseTargetPath(
  outDir: string,
  doc: Pick<QueuedDocument, 'sectionPath' | 'relativePath'>,
  format: ExportFormat,
): string {
  const section = safeSegments(doc.sectionPath, 'section path').map(cliLocalSegment);
  const relative = safeSegments(doc.relativePath, 'document path');
  if (section.length === 0 || relative.length === 0) {
    throw new UnsafePathError('document path is empty');
  }
  const ext = formatExtension(format);
  const folders = relative.slice(0, -1).map(cliLocalSegment);
  const name = exportBaseName(relative[relative.length - 1] as string, ext);
  return `${path.join(outDir, ...section, ...folders, name)}.${ext}`;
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
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

function foldName(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

/**
 * True when `file` exists, or a name in its folder differs from it only by case (or Unicode
 * normalisation). On a case-insensitive file system (macOS, Windows, some mounts) such a name
 * IS the same file, so it counts as taken.
 */
export async function existsAnyCase(file: string): Promise<boolean> {
  if (await exists(file)) return true;
  let names: string[];
  try {
    names = await readdir(path.dirname(file));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
  const wanted = foldName(path.basename(file));
  return names.some((name) => foldName(name) === wanted);
}

/** Candidates in order: `name.ext`, `name-1.ext`, `name-2.ext`, ... */
export function* targetCandidates(base: string): Generator<string> {
  for (let n = 0; n <= MAX_COLLISION_SUFFIX; n += 1) yield withSuffix(base, n);
}

/**
 * First candidate where neither the file nor its sidecar exists, in any letter case. Never
 * overwrites.
 */
export async function freeTargetPath(base: string): Promise<string> {
  for (const candidate of targetCandidates(base)) {
    if (!(await existsAnyCase(candidate)) && !(await existsAnyCase(sidecarPath(candidate)))) {
      return candidate;
    }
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
 * Resume rule for one intact earlier export (its file still matches the sidecar's SHA-256):
 * `skip` when the queue entry has no `modifiedAt` (nothing to compare), or when the sidecar
 * records a `sourceModifiedAt` that is not older than it; otherwise `changed` (the document
 * changed in Proton after that export, or the export did not record when it was taken), and the
 * document is exported again. An unreadable queue time counts as absent, an unreadable sidecar
 * time as missing. Pure.
 */
export function resumeDecision(
  sourceModifiedAt: string | undefined,
  queueModifiedAt: string | undefined,
): 'skip' | 'changed' {
  if (queueModifiedAt === undefined) return 'skip';
  const queued = Date.parse(queueModifiedAt);
  if (Number.isNaN(queued)) return 'skip';
  if (sourceModifiedAt === undefined) return 'changed';
  const recorded = Date.parse(sourceModifiedAt);
  if (Number.isNaN(recorded)) return 'changed';
  return recorded >= queued ? 'skip' : 'changed';
}

export interface ExportScan {
  /** An intact export that is up to date (`resumeDecision` says skip): resume skips the format. */
  current: ExistingExport | null;
  /** The last intact export that is older than the document in Proton: it is exported again. */
  outdated: ExistingExport | null;
}

/**
 * Resume: walks the candidate paths (`name.ext`, `name-1.ext`, ...) up to the first free slot and
 * looks at every sidecar that names this uid and format and whose file still has the recorded
 * size and sha256 (a sidecar whose file changed or vanished does not count). The first such
 * export that `resumeDecision` accepts is `current`; intact ones it rejects are `outdated`.
 */
export async function scanExistingExports(
  outDir: string,
  doc: Pick<QueuedDocument, 'uid' | 'sectionPath' | 'relativePath' | 'modifiedAt'>,
  format: ExportFormat,
): Promise<ExportScan> {
  const base = baseTargetPath(outDir, doc, format);
  let outdated: ExistingExport | null = null;
  for (const candidate of targetCandidates(base)) {
    const sidecarFile = sidecarPath(candidate);
    const fileExists = await exists(candidate);
    const sidecarExists = await exists(sidecarFile);
    if (!fileExists && !sidecarExists) {
      // A case variant took this slot (case-insensitive placement went on to the next suffix).
      if (!(await existsAnyCase(candidate)) && !(await existsAnyCase(sidecarFile))) break;
      continue;
    }
    if (!fileExists || !sidecarExists) continue;
    const sidecar = await readSidecar(sidecarFile);
    if (sidecar?.uid !== doc.uid || sidecar.format !== format) continue;
    try {
      if ((await stat(candidate)).size !== sidecar.bytes) continue;
      if ((await sha256File(candidate)) !== sidecar.sha256) continue;
    } catch {
      continue;
    }
    const found = { file: candidate, sidecar };
    if (resumeDecision(sidecar.sourceModifiedAt, doc.modifiedAt) === 'skip') {
      return { current: found, outdated };
    }
    outdated = found;
  }
  return { current: null, outdated };
}

/** Zip entries that only carry metadata the editor rewrites on every export (dates, app). */
export const FINGERPRINT_IGNORED_ENTRIES: ReadonlySet<string> = new Set([
  'docProps/core.xml',
  'docProps/app.xml',
  // OpenDocument's counterpart (odt, ods): creation and modification dates, generator.
  'meta.xml',
]);

const ZIP_LOCAL_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_MIN = 22;
const EOCD_MAX_COMMENT = 0xffff;

export interface ZipEntry {
  name: string;
  crc32: number;
  size: number;
}

/**
 * The entries of a zip central directory (name, CRC-32, uncompressed size), read from the end of
 * central directory record. `tail` is the end of the file (at least the EOCD with its comment);
 * `readAt(offset, length)` reads the central directory. Returns null for anything that is not a
 * plain (non-zip64) archive with a consistent directory. Nothing is decompressed.
 */
export async function readZipEntries(
  fileSize: number,
  tail: Buffer,
  readAt: (offset: number, length: number) => Promise<Buffer>,
): Promise<ZipEntry[] | null> {
  let eocd = -1;
  for (let i = tail.length - EOCD_MIN; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = tail.readUInt16LE(eocd + 10);
  const cdSize = tail.readUInt32LE(eocd + 12);
  const cdOffset = tail.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) return null;
  if (cdOffset + cdSize > fileSize) return null;
  const cd = await readAt(cdOffset, cdSize);
  if (cd.length !== cdSize) return null;
  const entries: ZipEntry[] = [];
  let at = 0;
  for (let n = 0; n < count; n += 1) {
    if (at + 46 > cd.length || cd.readUInt32LE(at) !== CENTRAL_SIGNATURE) return null;
    const crc32 = cd.readUInt32LE(at + 16);
    const size = cd.readUInt32LE(at + 24);
    const nameLength = cd.readUInt16LE(at + 28);
    const extraLength = cd.readUInt16LE(at + 30);
    const commentLength = cd.readUInt16LE(at + 32);
    if (at + 46 + nameLength > cd.length) return null;
    const name = cd.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    entries.push({ name, crc32, size });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** The fingerprint of a zip's entries, without `FINGERPRINT_IGNORED_ENTRIES`. Pure. */
export function zipEntriesFingerprint(entries: readonly ZipEntry[]): string {
  const lines = entries
    .filter((entry) => !FINGERPRINT_IGNORED_ENTRIES.has(entry.name) && !entry.name.endsWith('/'))
    .map((entry) => `${entry.name}\u0000${entry.crc32.toString(16)}\u0000${entry.size}`)
    .sort();
  return `zip-entries:${createHash('sha256').update(lines.join('\n')).digest('hex')}`;
}

/**
 * What a re-export is compared with to tell a change in the document from a new export. The
 * editor writes the export time into every export: as the timestamp of every zip entry and as
 * `dcterms:created`/`dcterms:modified` in `docProps/core.xml` (verified 2026-12-08 on real docx and
 * xlsx exports), so two exports of an unchanged document are never byte-identical. A zip
 * container (detected by the `PK\x03\x04` magic, whatever the extension: docx, xlsx, odt, ods) is
 * therefore fingerprinted by its central directory: the sorted (name, CRC-32, uncompressed size)
 * of its entries, without the metadata entries in `FINGERPRINT_IGNORED_ENTRIES`. Entry
 * timestamps are not part of it, and nothing is decompressed. Anything else (md, html, txt, csv,
 * tsv, or a zip this reader does not understand, such as zip64) is fingerprinted by the SHA-256
 * of its bytes.
 */
export async function contentFingerprint(file: string): Promise<string> {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const readAt = async (offset: number, length: number) => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      return buffer.subarray(0, bytesRead);
    };
    if (size >= ZIP_LOCAL_MAGIC.length + EOCD_MIN) {
      const head = await readAt(0, ZIP_LOCAL_MAGIC.length);
      if (head.equals(ZIP_LOCAL_MAGIC)) {
        const tailLength = Math.min(size, EOCD_MIN + EOCD_MAX_COMMENT);
        const entries = await readZipEntries(
          size,
          await readAt(size - tailLength, tailLength),
          readAt,
        );
        if (entries !== null) return zipEntriesFingerprint(entries);
      }
    }
  } finally {
    await handle.close();
  }
  return `sha256:${await sha256File(file)}`;
}

/**
 * After a re-export caused by a newer `modificationTime`: `duplicate` when the new file has the
 * same `contentFingerprint` as the earlier export (the content did not change, only Proton's time,
 * which opening a Doc in the editor may move, and the export time inside the file), `changed`
 * otherwise. Pure.
 */
export function reexportResult(
  previousFingerprint: string,
  currentFingerprint: string,
): 'duplicate' | 'changed' {
  return previousFingerprint === currentFingerprint ? 'duplicate' : 'changed';
}

/**
 * Cleanup after a `duplicate` re-export: removes `newFile`, the file this run has just placed
 * (with a collision suffix, before its sidecar was written; never any other path), and rewrites
 * the earlier export's sidecar with `sourceModifiedAt` = the newer time and
 * `confirmedUnchangedAt` = `now`, so the next run skips it. Refuses to remove the earlier file
 * itself.
 */
export async function discardDuplicateExport(
  newFile: string,
  previous: Readonly<ExistingExport>,
  sourceModifiedAt: string | undefined,
  now: Date,
  fingerprint?: string,
): Promise<string> {
  if (path.resolve(newFile) === path.resolve(previous.file)) {
    throw new UnsafePathError('the duplicate export and the earlier export are the same file');
  }
  await rm(newFile, { force: true });
  const sidecar: Sidecar = {
    ...previous.sidecar,
    ...(sourceModifiedAt !== undefined ? { sourceModifiedAt } : {}),
    confirmedUnchangedAt: now.toISOString(),
    ...(fingerprint !== undefined ? { contentFingerprint: fingerprint } : {}),
  };
  return writeSidecar(previous.file, sidecar);
}

/** The up-to-date earlier export of this format (`scanExistingExports`), or null. */
export async function findExistingExport(
  outDir: string,
  doc: Pick<QueuedDocument, 'uid' | 'sectionPath' | 'relativePath' | 'modifiedAt'>,
  format: ExportFormat,
): Promise<ExistingExport | null> {
  return (await scanExistingExports(outDir, doc, format)).current;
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
        if (await existsAnyCase(target)) continue;
        await rename(temp, target);
        return target;
      }
      throw error;
    }
  }
  throw new UnsafePathError('could not find a free file name');
}

export interface SidecarInput {
  doc: Pick<
    QueuedDocument,
    'uid' | 'volumeId' | 'linkId' | 'sectionPath' | 'relativePath' | 'modifiedAt'
  >;
  kind: EditorKind;
  format: ExportFormat;
  bytes: number;
  sha256: string;
  exportedAt: Date;
  editorUrl: string;
  toolVersion: string;
  /** `contentFingerprint` of the exported file, if computed. */
  contentFingerprint?: string;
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
    ...(input.doc.modifiedAt !== undefined ? { sourceModifiedAt: input.doc.modifiedAt } : {}),
    ...(input.contentFingerprint !== undefined
      ? { contentFingerprint: input.contentFingerprint }
      : {}),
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
