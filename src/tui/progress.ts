/**
 * Progress lines for long-running stages. Pure helpers: they never include names, IDs or paths,
 * because progress is shown on screen and often ends up in terminal logs.
 */

/** Non-interactive progress lines are printed at most this often (plus once on completion). */
export const PROGRESS_INTERVAL_MS = 5_000;

/** Columns of a spinner line besides its message: frame and two spaces, up to three dots. */
const SPINNER_CHROME = 6;

/**
 * Shortens a spinner message so the whole line fits on one terminal row, dropping whole
 * `, `-separated parts from the end where it can. @clack/prompts 1.9.0 counts the rows of the
 * message alone when it redraws, so a line that wraps only because of the frame and the dots
 * leaves a stale row behind at every redraw. Unknown width: unchanged. Pure.
 */
export function fitSpinnerMessage(message: string, columns: number | undefined): string {
  if (columns === undefined || columns <= 0) return message;
  const room = Math.max(1, columns - SPINNER_CHROME - 1);
  if (message.length <= room) return message;
  const cut = message.lastIndexOf(', ', room);
  return cut > 0 ? message.slice(0, cut) : message.slice(0, room).trimEnd();
}

/** `65_000` → `1 min 05 s`. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours} h ${String(minutes).padStart(2, '0')} min`;
  if (minutes > 0) return `${minutes} min ${String(seconds).padStart(2, '0')} s`;
  return `${seconds} s`;
}

/**
 * Rate limit for progress output: `due()` is true for the first call and then at most once per
 * `intervalMs`. Each true answer starts a new interval.
 */
export class Throttle {
  #last: number | null = null;

  constructor(
    readonly intervalMs: number = PROGRESS_INTERVAL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  due(): boolean {
    const t = this.now();
    if (this.#last !== null && t - this.#last < this.intervalMs) return false;
    this.#last = t;
    return true;
  }
}

/** `1536` → `1.5 KiB` (binary units). */
export function formatBytes(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${value} ${units[0]}` : `${value.toFixed(1)} ${units[unit]}`;
}

/** `1.5 MiB/s`. */
export function formatRate(bytesPerSecond: number): string {
  return `${formatBytes(Math.round(bytesPerSecond))}/s`;
}

/** Counters reported while the dry run or the shared-with-me enumeration walks folders. */
export interface WalkProgress {
  /** `filesystem list` calls made so far (one per folder). */
  listCalls: number;
  files: number;
  docs: number;
  sheets: number;
  /** Sum of the file sizes seen so far. */
  bytes?: number;
  /** Folders found but not listed yet: a lower bound while the walk goes on. */
  pendingFolders?: number;
}

/**
 * Remaining listing time: pending folders × the average time per folder listed so far. Undefined
 * before two folders were listed or when nothing is pending. It is a LOWER bound: the pending
 * folders' own subfolders are not known yet. Pure.
 */
export function remainingWalkMs(
  listCalls: number,
  pendingFolders: number | undefined,
  elapsedMs: number,
): number | undefined {
  if (pendingFolders === undefined || pendingFolders <= 0 || listCalls < 2 || elapsedMs <= 0) {
    return undefined;
  }
  return (elapsedMs / listCalls) * pendingFolders;
}

/**
 * `Listing your Drive: 12 folders listed, at least 5 more to list, 230 files (1.2 GiB), 5
 * Docs/Sheets found, 1 min 12 s elapsed, at least 30 s left`. Counts only, never names. Pure.
 */
export function formatWalkProgress(progress: Readonly<WalkProgress>, elapsedMs: number): string {
  const found = progress.docs + progress.sheets;
  const parts = [
    `Listing your Drive: ${progress.listCalls} folder${progress.listCalls === 1 ? '' : 's'} listed`,
  ];
  const pending = progress.pendingFolders;
  if (pending !== undefined && pending > 0) parts.push(`at least ${pending} more to list`);
  if (progress.files > 0) {
    const size = progress.bytes !== undefined ? ` (${formatBytes(progress.bytes)})` : '';
    parts.push(`${progress.files} file${progress.files === 1 ? '' : 's'}${size}`);
  }
  parts.push(`${found} Docs/Sheets found`, `${formatElapsed(elapsedMs)} elapsed`);
  const left = remainingWalkMs(progress.listCalls, pending, elapsedMs);
  if (left !== undefined) parts.push(`at least ${formatElapsed(left)} left`);
  return parts.join(', ');
}

/**
 * Throughput over a sliding window (default 30 s) from samples of a growing byte count. Pure apart
 * from its own state; times come from the caller.
 */
export class RateWindow {
  #samples: { at: number; bytes: number }[] = [];

  constructor(readonly windowMs: number = 30_000) {}

  add(at: number, bytes: number): void {
    this.#samples.push({ at, bytes });
    // Keep one sample at or before the window start, so the window is always fully covered.
    while (this.#samples.length > 2 && (this.#samples[1]?.at ?? at) <= at - this.windowMs) {
      this.#samples.shift();
    }
  }

  /** Bytes per second over the window; undefined until two samples at least 1 s apart. */
  bytesPerSecond(): number | undefined {
    const first = this.#samples[0];
    const last = this.#samples.at(-1);
    if (first === undefined || last === undefined || last.at - first.at < 1_000) return undefined;
    return Math.max(0, last.bytes - first.bytes) / ((last.at - first.at) / 1_000);
  }
}

/** Time to transfer `remainingBytes` at `bytesPerSecond`; undefined when unknown or stalled. Pure. */
export function etaMs(
  remainingBytes: number,
  bytesPerSecond: number | undefined,
): number | undefined {
  if (bytesPerSecond === undefined || bytesPerSecond <= 0 || remainingBytes <= 0) return undefined;
  return (remainingBytes / bytesPerSecond) * 1_000;
}

export interface DownloadProgress {
  /** Bytes in the measured folders now (files that were already there count as well). */
  bytes: number;
  /** Expected total, when known (from the listing of a `--path` run); unknown for takeout. */
  totalBytes?: number;
  bytesPerSecond?: number;
}

/**
 * `1.2 GiB of 3.4 GiB on disk (35 %), 12.3 MiB/s, about 3 min 10 s left`, or without a known
 * total `1.2 GiB on disk so far, 12.3 MiB/s`. Counts only. Pure.
 */
export function formatDownloadProgress(progress: Readonly<DownloadProgress>): string {
  const { bytes, totalBytes, bytesPerSecond } = progress;
  const parts: string[] = [];
  if (totalBytes !== undefined && totalBytes > 0) {
    // Never more than the total (files that changed size since the listing, rounding).
    const shown = Math.min(bytes, totalBytes);
    const percent = Math.min(100, Math.floor((shown / totalBytes) * 100));
    parts.push(`${formatBytes(shown)} of ${formatBytes(totalBytes)} on disk (${percent} %)`);
  } else {
    parts.push(`${formatBytes(bytes)} on disk so far`);
  }
  if (bytesPerSecond !== undefined) parts.push(formatRate(bytesPerSecond));
  if (totalBytes !== undefined) {
    const left = etaMs(totalBytes - bytes, bytesPerSecond);
    if (left !== undefined) parts.push(`about ${formatElapsed(left)} left`);
  }
  return parts.join(', ');
}

/** Shown before the dry run: why it is slow. */
export const DRY_RUN_PACE_NOTE =
  'The dry run lists one folder per proton-drive call, one at a time. It keeps one official ' +
  'CLI process open, so after a start of about 5 s each folder takes about 1 s (about 5 s ' +
  "if the CLI's shell mode is unavailable). Nothing is downloaded. " +
  'Use --max-depth <n> to stop at a given folder depth.';

export interface Phase2Counts {
  /** Documents finished so far. */
  done: number;
  total: number;
  exported: number;
  skipped: number;
  failed: number;
}

/**
 * Average time per finished document × documents left; undefined before `minDone` documents
 * (default 2) are finished, or when none are left. Pure.
 */
export function averageEtaMs(
  done: number,
  total: number,
  elapsedMs: number,
  minDone = 2,
): number | undefined {
  if (done < minDone || done >= total || elapsedMs <= 0) return undefined;
  return (elapsedMs / done) * (total - done);
}

export function formatPhase2Progress(counts: Readonly<Phase2Counts>, elapsedMs: number): string {
  const left = averageEtaMs(counts.done, counts.total, elapsedMs);
  return (
    `Phase 2: ${counts.done}/${counts.total} documents (${counts.exported} exported, ` +
    `${counts.skipped} skipped, ${counts.failed} failed), ${formatElapsed(elapsedMs)} elapsed` +
    (left !== undefined ? `, about ${formatElapsed(left)} left` : '')
  );
}

/**
 * `Verifying: 120 files checked, 1.2 GiB of 3.4 GiB hashed (35 %)`; without a known total only
 * the bytes hashed so far. Counts only. Pure.
 */
export function formatVerifyProgress(
  files: number,
  bytesHashed: number,
  totalBytes?: number,
): string {
  const hashed =
    totalBytes !== undefined && totalBytes > 0
      ? `${formatBytes(bytesHashed)} of ${formatBytes(totalBytes)} hashed ` +
        `(${Math.min(100, Math.floor((bytesHashed / totalBytes) * 100))} %)`
      : `${formatBytes(bytesHashed)} hashed`;
  return `Verifying: ${files} file${files === 1 ? '' : 's'} checked, ${hashed}`;
}
