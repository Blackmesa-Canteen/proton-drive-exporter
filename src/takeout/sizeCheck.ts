import { stat } from 'node:fs/promises';
import path from 'node:path';

/**
 * The instant check right after a `--path` or shared-with-me download: one `stat` per downloaded
 * file, compared with the plaintext size the uploading app declared to Proton
 * (`activeRevision.claimedSize`, recorded while listing). No file is read or hashed here; the
 * byte-level check is `--verify` (or `--verify-after`), offline and on demand.
 */

export interface SizeCheckEntry {
  /** Relative to the section folder, `/`-separated. */
  path: string;
  uid: string;
  claimedSize?: number;
}

export interface SizeCheckCounts {
  /** Files with a declared size that were compared. */
  checked: number;
  mismatch: number;
  missing: number;
}

/** A phase 1 error entry, as written to the section manifest (`check: 'size'`). */
export interface SizeCheckError {
  path: string;
  uid: string;
  error: string;
  check: 'size';
}

export interface SizeCheckResult extends SizeCheckCounts {
  errors: SizeCheckError[];
}

export function emptySizeCheck(): SizeCheckCounts {
  return { checked: 0, mismatch: 0, missing: 0 };
}

/** Sum of two count sets. Pure. */
export function addSizeChecks(a: SizeCheckCounts, b: SizeCheckCounts): SizeCheckCounts {
  return {
    checked: a.checked + b.checked,
    mismatch: a.mismatch + b.mismatch,
    missing: a.missing + b.missing,
  };
}

/**
 * Compares the size on disk of every entry with a `claimedSize` below `sectionDir`. Entries
 * without a declared size (none recorded, or a Proton Doc/Sheet) are not counted. A path that
 * would leave `sectionDir` is ignored (never stat'ed).
 */
export async function checkDownloadedSizes(
  sectionDir: string,
  entries: readonly SizeCheckEntry[],
): Promise<SizeCheckResult> {
  const result: SizeCheckResult = { ...emptySizeCheck(), errors: [] };
  for (const entry of entries) {
    if (entry.claimedSize === undefined) continue;
    const file = path.resolve(sectionDir, ...entry.path.split('/'));
    const rel = path.relative(sectionDir, file);
    if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    result.checked += 1;
    let size: number | null;
    let regular = true;
    try {
      const info = await stat(file);
      size = info.size;
      regular = info.isFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      size = null;
    }
    if (size === null) {
      result.missing += 1;
      result.errors.push({
        path: entry.path,
        uid: entry.uid,
        error: 'size check: the file is not on disk after the download',
        check: 'size',
      });
    } else if (!regular || size !== entry.claimedSize) {
      result.mismatch += 1;
      result.errors.push({
        path: entry.path,
        uid: entry.uid,
        error: regular
          ? `size check: ${size} bytes on disk, the uploader declared ${entry.claimedSize}`
          : 'size check: not a regular file',
        check: 'size',
      });
    }
  }
  return result;
}
