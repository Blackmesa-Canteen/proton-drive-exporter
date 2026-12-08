import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

/**
 * `contentFingerprint`: what a re-export is compared with to tell a change in a Doc or Sheet from
 * a new export of the same content. Verified on real exports (2026-12-08, docs/facts.md):
 * - every zip entry of a docx or xlsx carries the export time as its timestamp, and
 *   `docProps/core.xml` holds `dcterms:created`/`dcterms:modified` = the export time;
 * - Proton's Docs exporter also draws new random relationship ids (`rIdpwxm3...`, used as `r:id`
 *   in `word/document.xml` and as `Id` in `word/_rels/document.xml.rels`) and new random media
 *   names (`word/media/<random>.png`, same bytes) on every export. Sheets exports differ only in
 *   `docProps/core.xml`.
 * So two exports of an unchanged document are never byte-identical. The fingerprint of a zip
 * container (detected by its `PK\x03\x04` magic, whatever the extension) is built from its
 * entries after normalising those per-export values; anything else is the SHA-256 of its bytes.
 * The value starts with its algorithm (`ooxml1:`, `zipcrc1:`, `sha256:`), so a later change of the
 * algorithm makes the caller recompute instead of reporting a false change.
 */

/** Zip entries that only carry metadata the editor rewrites on every export (dates, app). */
export const FINGERPRINT_IGNORED_ENTRIES: ReadonlySet<string> = new Set([
  'docProps/core.xml',
  'docProps/app.xml',
  // OpenDocument's counterpart (odt, ods): creation and modification dates, generator.
  'meta.xml',
]);

/** The normalised zip fingerprint (version 1). */
export const OOXML_FINGERPRINT = 'ooxml1';
/** Fallback for a zip whose entries cannot be read: names, CRC-32 and sizes from the directory. */
export const ZIP_CRC_FINGERPRINT = 'zipcrc1';
export const SHA256_FINGERPRINT = 'sha256';

/** Above this file size a zip is not read whole; the CRC fingerprint is used instead. */
export const MAX_NORMALISED_ZIP_BYTES = 512 * 1024 * 1024;

const ZIP_LOCAL_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_MIN = 22;
const EOCD_MAX_COMMENT = 0xffff;

export interface ZipEntry {
  name: string;
  crc32: number;
  /** Uncompressed size. */
  size: number;
  method: number;
  compressedSize: number;
  localOffset: number;
}

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** The algorithm part of a fingerprint (`ooxml1`, `zipcrc1`, `sha256`). Pure. */
export function fingerprintAlgorithm(fingerprint: string): string {
  const colon = fingerprint.indexOf(':');
  return colon < 0 ? '' : fingerprint.slice(0, colon);
}

/**
 * The entries of a zip central directory, read from the end of central directory record. `tail`
 * is the end of the file (at least the EOCD with its comment); `readAt(offset, length)` reads the
 * central directory. Null for anything that is not a plain (non-zip64) archive with a consistent
 * directory. Nothing is decompressed.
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
    const nameLength = cd.readUInt16LE(at + 28);
    const extraLength = cd.readUInt16LE(at + 30);
    const commentLength = cd.readUInt16LE(at + 32);
    if (at + 46 + nameLength > cd.length) return null;
    entries.push({
      name: cd.subarray(at + 46, at + 46 + nameLength).toString('utf8'),
      method: cd.readUInt16LE(at + 10),
      crc32: cd.readUInt32LE(at + 16),
      compressedSize: cd.readUInt32LE(at + 20),
      size: cd.readUInt32LE(at + 24),
      localOffset: cd.readUInt32LE(at + 42),
    });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function counted(entry: Pick<ZipEntry, 'name'>): boolean {
  return !FINGERPRINT_IGNORED_ENTRIES.has(entry.name) && !entry.name.endsWith('/');
}

/** Fallback: the sorted (name, CRC-32, size) of the counted entries. Pure. */
export function zipEntriesFingerprint(entries: readonly ZipEntry[]): string {
  const lines = entries
    .filter(counted)
    .map((entry) => `${entry.name}\u0000${entry.crc32.toString(16)}\u0000${entry.size}`)
    .sort();
  return `${ZIP_CRC_FINGERPRINT}:${sha256(lines.join('\n'))}`;
}

/**
 * The uncompressed bytes of one entry of the archive `zip` (stored or deflated). Throws for any
 * other method, a bad local header or a size that differs from the directory.
 */
export function zipEntryData(zip: Buffer, entry: Readonly<ZipEntry>): Buffer {
  const at = entry.localOffset;
  if (at + 30 > zip.length || zip.readUInt32LE(at) !== LOCAL_SIGNATURE) {
    throw new Error('bad local header');
  }
  const start = at + 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28);
  const raw = zip.subarray(start, start + entry.compressedSize);
  if (raw.length !== entry.compressedSize) throw new Error('truncated entry');
  let data: Buffer;
  if (entry.method === 0) data = raw;
  else if (entry.method === 8) data = inflateRawSync(raw, { maxOutputLength: entry.size + 1 });
  else throw new Error(`compression method ${entry.method}`);
  if (data.length !== entry.size) throw new Error('size differs from the directory');
  return data;
}

const XML_LIKE = /\.(?:xml|rels)$/i;
const RELATIONSHIP = /<(?:[\w.-]+:)?Relationship\b([^>]*?)\/?>/g;
const ATTRIBUTE = /([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const QUOTED_VALUE = /(=\s*)(["'])([^"']*)\2/g;

function attributes(text: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const match of text.matchAll(ATTRIBUTE)) {
    result.set(match[1] as string, match[2] ?? match[3] ?? '');
  }
  return result;
}

/** `word/_rels/document.xml.rels` → the part it belongs to (`word/document.xml`), and its folder. */
function relsSource(relsName: string): { part: string; folder: string } {
  const relsDir = path.posix.dirname(relsName);
  const base = path.posix.basename(relsName).replace(/\.rels$/i, '');
  const folder = path.posix.dirname(relsDir);
  return folder === '.' ? { part: base, folder: '' } : { part: `${folder}/${base}`, folder };
}

/**
 * The normalised fingerprint of a zip's entries (`ooxml1`). Pure.
 * - Entries that are not `.xml`/`.rels` (images and other media) count as
 *   `<folder>/<SHA-256 of their bytes>` with their size, not by their (random) name.
 * - A `.rels` file maps each relationship `Id` to a canonical id: `rel:` + SHA-256 of
 *   `Type|Target`, where a target inside the archive is resolved against the source part's folder
 *   and replaced by the media hash when it is a media entry; external targets stay as written.
 *   The `.rels` file counts as the sorted list of canonical ids with their `TargetMode`.
 * - An XML part has every quoted attribute value that is an `Id` of its own `.rels` file
 *   (`r:id`, `r:embed`, `r:link`, ...) replaced by the canonical id before it is hashed.
 * - `FINGERPRINT_IGNORED_ENTRIES` and folders do not count.
 */
export function normalisedZipFingerprint(
  entries: readonly ZipEntry[],
  data: ReadonlyMap<string, Buffer>,
): string {
  const kept = entries.filter(counted);
  const bytesOf = (entry: ZipEntry): Buffer => {
    const value = data.get(entry.name);
    if (value === undefined) throw new Error(`no data for ${entry.name}`);
    return value;
  };
  const media = new Map<string, string>();
  for (const entry of kept) {
    if (!XML_LIKE.test(entry.name)) media.set(entry.name, sha256(bytesOf(entry)));
  }
  const relsOfPart = new Map<string, Map<string, string>>();
  const relsLines = new Map<string, string[]>();
  for (const entry of kept) {
    if (!/\.rels$/i.test(entry.name)) continue;
    const { part, folder } = relsSource(entry.name);
    const ids = new Map<string, string>();
    const lines: string[] = [];
    for (const match of bytesOf(entry).toString('utf8').matchAll(RELATIONSHIP)) {
      const attrs = attributes(match[1] ?? '');
      const id = attrs.get('Id');
      const type = attrs.get('Type') ?? '';
      const target = attrs.get('Target') ?? '';
      const mode = attrs.get('TargetMode') ?? '';
      let resolved = target;
      if (mode.toLowerCase() !== 'external') {
        resolved = target.startsWith('/')
          ? path.posix.normalize(target.slice(1))
          : path.posix.normalize(path.posix.join(folder, target));
        const hash = media.get(resolved);
        if (hash !== undefined) resolved = `media:${hash}`;
      }
      const canonical = `rel:${sha256(`${type}|${resolved}`).slice(0, 32)}`;
      if (id !== undefined) ids.set(id, canonical);
      lines.push(`${canonical}|${mode}`);
    }
    relsOfPart.set(part, ids);
    relsLines.set(entry.name, lines.sort());
  }
  const lines: string[] = [];
  for (const entry of kept) {
    const hash = media.get(entry.name);
    if (hash !== undefined) {
      lines.push(`${path.posix.dirname(entry.name)}/${hash}\u0000${entry.size}`);
      continue;
    }
    const rels = relsLines.get(entry.name);
    if (rels !== undefined) {
      lines.push(`${entry.name}\u0000${sha256(rels.join('\n'))}\u0000${rels.length}`);
      continue;
    }
    let text = bytesOf(entry).toString('utf8');
    const ids = relsOfPart.get(entry.name);
    if (ids !== undefined && ids.size > 0) {
      text = text.replace(QUOTED_VALUE, (whole, eq: string, quote: string, value: string) => {
        const canonical = ids.get(value);
        return canonical === undefined ? whole : `${eq}${quote}${canonical}${quote}`;
      });
    }
    lines.push(`${entry.name}\u0000${sha256(text)}\u0000${Buffer.byteLength(text)}`);
  }
  lines.sort();
  return `${OOXML_FINGERPRINT}:${sha256(lines.join('\n'))}`;
}

async function sha256Stream(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/**
 * The fingerprint of `file`: `ooxml1:` for a zip container whose entries can be read (stored or
 * deflated, at most `MAX_NORMALISED_ZIP_BYTES`), `zipcrc1:` for another readable zip directory,
 * `sha256:` (of the bytes) for everything else.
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
        if (entries !== null) {
          if (size <= MAX_NORMALISED_ZIP_BYTES) {
            try {
              const zip = await readAt(0, size);
              const data = new Map<string, Buffer>();
              for (const entry of entries.filter(counted)) {
                data.set(entry.name, zipEntryData(zip, entry));
              }
              return normalisedZipFingerprint(entries, data);
            } catch {
              // An entry this reader cannot unpack: the directory still tells a lot.
            }
          }
          return zipEntriesFingerprint(entries);
        }
      }
    }
  } finally {
    await handle.close();
  }
  return `${SHA256_FINGERPRINT}:${await sha256Stream(file)}`;
}
