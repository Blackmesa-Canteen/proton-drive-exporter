/**
 * Progress lines for long-running stages. Pure helpers: they never include names, IDs or paths,
 * because progress is shown on screen and often ends up in terminal logs.
 */

/** Non-interactive progress lines are printed at most this often (plus once on completion). */
export const PROGRESS_INTERVAL_MS = 5_000;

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

/** Counters reported while the dry run or the shared-with-me enumeration walks folders. */
export interface WalkProgress {
  /** `filesystem list` calls made so far (one per folder). */
  listCalls: number;
  files: number;
  docs: number;
  sheets: number;
}

export function formatWalkProgress(progress: Readonly<WalkProgress>, elapsedMs: number): string {
  const found = progress.docs + progress.sheets;
  return (
    `Listing your Drive: ${progress.listCalls} folder${progress.listCalls === 1 ? '' : 's'} ` +
    `listed, ${found} Docs/Sheets found, ${formatElapsed(elapsedMs)} elapsed`
  );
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

export function formatPhase2Progress(counts: Readonly<Phase2Counts>, elapsedMs: number): string {
  return (
    `Phase 2: ${counts.done}/${counts.total} documents (${counts.exported} exported, ` +
    `${counts.skipped} skipped, ${counts.failed} failed), ${formatElapsed(elapsedMs)} elapsed`
  );
}
