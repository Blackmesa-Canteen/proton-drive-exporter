import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';

import { RateWindow } from '../tui/progress.js';

/** Above this many files a walk stops: the progress line then relays the CLI's own text. */
export const DISK_WALK_MAX_FILES = 50_000;

export interface TreeSize {
  bytes: number;
  files: number;
  /** The walk stopped at `maxFiles`; `bytes` is then incomplete and must not be shown. */
  capped: boolean;
}

/**
 * Sum of the sizes of the regular files below `roots` (symbolic links are not followed; missing
 * roots and folders that vanish meanwhile count as empty). Stops after `maxFiles` files.
 */
export async function measureTree(
  roots: readonly string[],
  maxFiles: number = DISK_WALK_MAX_FILES,
): Promise<TreeSize> {
  const result: TreeSize = { bytes: 0, files: 0, capped: false };
  const stack = [...roots];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    let info;
    try {
      info = await lstat(current);
    } catch {
      continue;
    }
    if (info.isFile()) {
      result.files += 1;
      result.bytes += info.size;
      if (result.files > maxFiles) return { ...result, capped: true };
      continue;
    }
    if (!info.isDirectory()) continue;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        stack.push(path.join(current, entry.name));
      } else if (entry.isFile()) {
        try {
          const file = await lstat(path.join(current, entry.name));
          result.files += 1;
          result.bytes += file.size;
        } catch {
          // Gone meanwhile (a temporary file).
        }
        if (result.files > maxFiles) return { ...result, capped: true };
      }
    }
  }
  return result;
}

/**
 * Sum of the sizes of exactly these files (missing ones count as empty, nothing else in their
 * folders counts: earlier Docs/Sheets exports and manifests are not part of a download). Stops
 * (capped) when there are more than `maxFiles`.
 */
export async function measureFiles(
  files: readonly string[],
  maxFiles: number = DISK_WALK_MAX_FILES,
): Promise<TreeSize> {
  if (files.length > maxFiles) return { bytes: 0, files: 0, capped: true };
  const result: TreeSize = { bytes: 0, files: 0, capped: false };
  for (const file of files) {
    try {
      const info = await lstat(file);
      if (!info.isFile()) continue;
      result.files += 1;
      result.bytes += info.size;
    } catch {
      // Not downloaded yet.
    }
  }
  return result;
}

export interface DiskSample {
  bytes: number;
  bytesPerSecond: number | undefined;
}

export interface DownloadMeterOptions {
  clock?: () => number;
  maxFiles?: number;
  measure?: typeof measureTree;
  windowMs?: number;
  /**
   * The files the download is expected to write: only these are summed (`measureFiles`), so files
   * already in the folders that the download does not write never count. Default: everything
   * below the roots.
   */
  files?: readonly string[];
}

/**
 * Samples the bytes below some folders while the official CLI downloads into them, for a progress
 * line with throughput. After one capped walk (too many files) it gives up for good and `sample`
 * returns null, so the caller falls back to the CLI's own progress text. One sample at a time.
 */
export class DownloadMeter {
  readonly #roots: readonly string[];
  readonly #clock: () => number;
  readonly #maxFiles: number;
  readonly #measure: typeof measureTree;
  readonly #rates: RateWindow;
  #disabled = false;
  #busy = false;
  #last: DiskSample | null = null;

  constructor(roots: readonly string[], options: DownloadMeterOptions = {}) {
    this.#roots = roots;
    this.#clock = options.clock ?? Date.now;
    this.#maxFiles = options.maxFiles ?? DISK_WALK_MAX_FILES;
    const files = options.files;
    this.#measure =
      options.measure ??
      (files !== undefined ? (_roots, maxFiles) => measureFiles(files, maxFiles) : measureTree);
    this.#rates = new RateWindow(options.windowMs);
  }

  get disabled(): boolean {
    return this.#disabled;
  }

  /** The latest sample, without measuring again. */
  get last(): DiskSample | null {
    return this.#disabled ? null : this.#last;
  }

  async sample(): Promise<DiskSample | null> {
    if (this.#disabled) return null;
    if (this.#busy) return this.#last;
    this.#busy = true;
    try {
      const size = await this.#measure(this.#roots, this.#maxFiles);
      if (size.capped) {
        this.#disabled = true;
        return null;
      }
      this.#rates.add(this.#clock(), size.bytes);
      this.#last = { bytes: size.bytes, bytesPerSecond: this.#rates.bytesPerSecond() };
      return this.#last;
    } finally {
      this.#busy = false;
    }
  }
}
