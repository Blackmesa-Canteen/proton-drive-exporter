import path from 'node:path';

import type { ExportConfig } from '../config.js';
import type { DocKind, QueuedDocument } from '../takeout/docsQueue.js';
import type { Logger } from '../util/logger.js';
import { sleep as defaultSleep, type Sleep } from '../util/sleep.js';
import {
  BrowserLaunchError,
  openBrowserSession,
  type BrowserSession,
  type BrowserSessionOptions,
  type OpenBrowserSession,
} from './browser.js';
import {
  LoginRequiredError,
  exportDocument as defaultExportDocument,
  formatsFor,
  splitByResume,
  type DocumentExportResult,
  type ExportTuning,
  type FormatOutcome,
  type FormatSelection,
  type SkipReason,
} from './exporter.js';
import {
  ConsecutiveFailureTracker,
  MAX_ATTEMPTS,
  backoffDelay,
  randomPause,
  type Rng,
} from './pacing.js';
import { UnsafePathError } from './output.js';
import { ProfileError, type BrowserProfile } from './profile.js';
import type { ExportFormat } from './selectors.js';

export interface Phase2Exported {
  uid: string;
  kind: DocKind;
  format: ExportFormat;
  /** Relative to the output folder, `/`-separated. */
  file: string;
  bytes: number;
  sha256: string;
  /**
   * Re-export: the document changed in Proton after this earlier export (relative to the output
   * folder, `/`-separated), which is kept beside the new file.
   */
  previousFile?: string;
}

export interface Phase2Skipped {
  uid: string;
  kind: DocKind;
  format: ExportFormat | null;
  reason: SkipReason;
  file?: string;
  screenshot?: string;
}

export interface Phase2Failed {
  uid: string;
  kind: DocKind;
  format: ExportFormat | null;
  attempts: number;
  error: string;
  screenshot?: string;
}

export interface Phase2Report {
  startedAt: string;
  finishedAt: string;
  /** Documents in the queue. */
  total: number;
  exported: Phase2Exported[];
  skipped: Phase2Skipped[];
  failed: Phase2Failed[];
  /** Set when phase 2 stopped early (login needed, user abort, too many failures). */
  aborted: { reason: string } | null;
  /**
   * Documents never started because phase 2 stopped early. In a checkpoint (phase 2 still
   * running): the documents not finished yet.
   */
  notAttempted: number;
  /** Requests the origin allowlist aborted (details at debug level only). */
  blockedRequests: number;
  /** Times the browser was restarted after it closed or crashed (absent when never). */
  browserRelaunches?: number;
}

export type ExportDocumentFn = typeof defaultExportDocument;

/**
 * Relaunches allowed in a row without progress (an export attempt in which the browser stayed
 * up). The next crash after that ends phase 2.
 */
export const MAX_RELAUNCHES_WITHOUT_PROGRESS = 2;

/**
 * Playwright's wording when the browser, its context or the page went away under the export
 * ("Target page, context or browser has been closed", "Browser has been closed",
 * "browser has disconnected", "Target closed", "Page crashed"). Pure.
 */
export function looksLikeBrowserGone(message: string): boolean {
  return /target page, context or browser has been closed|browser has been closed|browser has disconnected|target closed|page crashed|context closed/i.test(
    message,
  );
}

/** Phase 2 settings from the configuration (`--editor-timeout`, `--download-timeout`). Pure. */
export function tuningFromConfig(
  config: Pick<ExportConfig, 'editorTimeoutSeconds' | 'downloadTimeoutSeconds'>,
): Pick<ExportTuning, 'readyTimeoutMs' | 'downloadTimeoutMs'> {
  return {
    readyTimeoutMs: config.editorTimeoutSeconds * 1000,
    downloadTimeoutMs: config.downloadTimeoutSeconds * 1000,
  };
}

/** Progress callback: `result` is null when document `index` starts. */
export type Phase2Progress = (
  index: number,
  total: number,
  result: DocumentExportResult | null,
) => void;

export interface DocsExportDeps {
  toolVersion: string;
  /** See `ExportDocumentOptions.onLoginRequired`. */
  onLoginRequired: () => Promise<void>;
  /** After `CONSECUTIVE_FAILURE_LIMIT` failed documents in a row: true continues, false aborts. */
  onConsecutiveFailures: (count: number) => Promise<boolean>;
  onProgress?: Phase2Progress;
  /**
   * Called after every document result is recorded, with the report so far (`finishedAt` empty,
   * `notAttempted` = documents not finished yet). For checkpoint writes of the manifest. Errors
   * are logged at debug level and do not stop the export.
   */
  onCheckpoint?: (report: Readonly<Phase2Report>) => Promise<void> | void;
  /** Short human notices (retries, failures). Never contain names, IDs or paths. */
  onNotice?: (message: string) => void;
  openSession?: OpenBrowserSession;
  sessionOptions?: BrowserSessionOptions;
  exportDocument?: ExportDocumentFn;
  tuning?: Partial<ExportTuning>;
  sleep?: Sleep;
  rng?: Rng;
  now?: () => Date;
  logger?: Logger;
}

export type RunDocsExport = (
  queue: readonly QueuedDocument[],
  config: ExportConfig,
  deps: DocsExportDeps,
) => Promise<Phase2Report>;

/** A report with nothing recorded yet: every document of the queue still to do. */
export function emptyPhase2Report(total: number, startedAt: Date): Phase2Report {
  return {
    startedAt: startedAt.toISOString(),
    finishedAt: '',
    total,
    exported: [],
    skipped: [],
    failed: [],
    aborted: null,
    notAttempted: total,
    blockedRequests: 0,
  };
}

function relativeFile(outDir: string, file: string): string {
  return path.relative(outDir, file).split(path.sep).join('/');
}

/** Resume without a browser: every requested format already exported. Null otherwise. */
async function resumeWithoutBrowser(
  outDir: string,
  doc: QueuedDocument,
  formats: FormatSelection,
): Promise<DocumentExportResult | null> {
  const kinds = doc.kind === 'unknown' ? (['doc', 'sheet'] as const) : [doc.kind];
  for (const kind of kinds) {
    const split = await splitByResume(outDir, doc, formatsFor(kind, formats));
    if (split.pending.length === 0 && split.done.length > 0) {
      return { uid: doc.uid, kind, editorUrl: null, outcomes: split.done };
    }
  }
  return null;
}

function remainingSelection(
  formats: FormatSelection,
  settled: readonly FormatOutcome[],
): FormatSelection {
  const done = new Set(settled.map((outcome) => outcome.format));
  return {
    docs: formats.docs.filter((format) => !done.has(format)),
    sheets: formats.sheets.filter((format) => !done.has(format)),
  };
}

function documentOutcome(outcomes: readonly FormatOutcome[]): 'exported' | 'skipped' | 'failed' {
  if (outcomes.some((outcome) => outcome.status === 'failed')) return 'failed';
  if (outcomes.some((outcome) => outcome.status === 'exported')) return 'exported';
  return 'skipped';
}

function record(
  report: Phase2Report,
  outDir: string,
  result: DocumentExportResult,
  attempts: number,
): void {
  for (const outcome of result.outcomes) {
    if (outcome.status === 'exported') {
      report.exported.push({
        uid: result.uid,
        kind: result.kind,
        format: outcome.format,
        file: relativeFile(outDir, outcome.file),
        bytes: outcome.bytes,
        sha256: outcome.sha256,
        ...(outcome.previousFile !== undefined
          ? { previousFile: relativeFile(outDir, outcome.previousFile) }
          : {}),
      });
    } else if (outcome.status === 'skipped') {
      report.skipped.push({
        uid: result.uid,
        kind: result.kind,
        format: outcome.format,
        reason: outcome.reason,
        ...(outcome.file !== undefined ? { file: relativeFile(outDir, outcome.file) } : {}),
        ...(result.screenshot !== undefined
          ? { screenshot: relativeFile(outDir, result.screenshot) }
          : {}),
      });
    } else {
      report.failed.push({
        uid: result.uid,
        kind: result.kind,
        format: outcome.format,
        attempts,
        error: outcome.error,
        ...(result.screenshot !== undefined
          ? { screenshot: relativeFile(outDir, result.screenshot) }
          : {}),
      });
    }
  }
}

/**
 * Phase 2 (docs/history/PLAN.md 3.2): exports the queue one document at a time in a single tab.
 *
 * - The browser opens only when a document needs it (a fully resumed queue never opens it).
 * - A random pause from `config.pace` separates documents that used the browser.
 * - Up to `MAX_ATTEMPTS` attempts per document with backoff 30 s, 2 min; a document that still
 *   fails is recorded as failed and the run cools down 5 min before the next one.
 * - After `CONSECUTIVE_FAILURE_LIMIT` failed documents in a row, `onConsecutiveFailures` decides
 *   whether to continue.
 * - A login that cannot happen (`LoginRequiredError`) or a browser that cannot start ends phase 2
 *   with `aborted` set; nothing is thrown for those.
 */
export const runDocsExport: RunDocsExport = async (queue, config, deps) => {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? defaultSleep;
  const rng = deps.rng ?? Math.random;
  const logger = deps.logger;
  const exportFn = deps.exportDocument ?? defaultExportDocument;
  const openSession = deps.openSession ?? openBrowserSession;
  const formats: FormatSelection = { docs: config.docsFormats, sheets: config.sheetsFormats };
  const tracker = new ConsecutiveFailureTracker();
  const notice = (message: string) => {
    logger?.debug(message);
    deps.onNotice?.(message);
  };
  const total = queue.length;
  const report = emptyPhase2Report(total, now());

  let session: BrowserSession | undefined;
  /** Kept from a crashed session for the relaunch (same profile, also when temporary). */
  let keptProfile: BrowserProfile | undefined;
  const page = async () => {
    if (session === undefined) {
      const reuse = keptProfile;
      keptProfile = undefined;
      session = await openSession(config, {
        ...deps.sessionOptions,
        ...(reuse !== undefined ? { reuseProfile: reuse } : {}),
        ...(logger !== undefined ? { logger } : {}),
      });
    }
    return session.page;
  };
  let relaunches = 0;
  let relaunchesInARow = 0;
  let blockedBefore = 0;
  const blockedSoFar = () => blockedBefore + (session?.blockedRequests ?? 0);
  /** Closes a crashed browser, keeping its profile for the next `page()`. */
  const dropSession = async () => {
    const gone = session;
    session = undefined;
    if (gone === undefined) return;
    blockedBefore += gone.blockedRequests;
    try {
      keptProfile = await gone.detach();
    } catch (error) {
      logger?.debug({ error: String(error) }, 'could not detach the crashed browser');
    }
  };
  const exportOptions = {
    outDir: config.outDir,
    screenshots: config.screenshots,
    toolVersion: deps.toolVersion,
    onLoginRequired: deps.onLoginRequired,
    now,
    ...(logger !== undefined ? { logger } : {}),
    tuning: { ...tuningFromConfig(config), ...deps.tuning },
  };

  let index = 0;
  let browserUsed = false;
  /** After document `index` was recorded. */
  const checkpoint = async () => {
    if (deps.onCheckpoint === undefined) return;
    report.notAttempted = total - (index + 1);
    report.blockedRequests = blockedSoFar();
    try {
      await deps.onCheckpoint(report);
    } catch (error) {
      logger?.debug({ error: String(error) }, 'phase 2 checkpoint failed; continuing');
    }
  };
  try {
    for (; index < total; index += 1) {
      const doc = queue[index] as QueuedDocument;
      deps.onProgress?.(index, total, null);
      logger?.debug({ uid: doc.uid, kind: doc.kind }, 'phase 2: next document');

      let resumed: DocumentExportResult | null;
      try {
        resumed = await resumeWithoutBrowser(config.outDir, doc, formats);
      } catch (error) {
        if (!(error instanceof UnsafePathError)) throw error;
        // A queue entry that would write outside the output folder: never opened, not retried.
        const result: DocumentExportResult = {
          uid: doc.uid,
          kind: doc.kind,
          editorUrl: null,
          outcomes: [
            {
              status: 'failed',
              format: null,
              error: `${error.name}: ${error.message}`,
              retryable: false,
            },
          ],
        };
        record(report, config.outDir, result, 0);
        await checkpoint();
        deps.onProgress?.(index, total, result);
        continue;
      }
      if (resumed !== null) {
        record(report, config.outDir, resumed, 0);
        await checkpoint();
        tracker.record('skipped');
        deps.onProgress?.(index, total, resumed);
        continue;
      }

      if (browserUsed) await randomPause(config.pace, rng, sleep);
      let current: QueuedDocument = { ...doc };
      let selection = formats;
      const settled: FormatOutcome[] = [];
      let last: DocumentExportResult | undefined;
      let attempt = 0;
      let browserAbort: string | null = null;
      for (;;) {
        attempt += 1;
        const result = await exportFn(await page(), current, selection, exportOptions);
        browserUsed = true;
        last = result;
        if (result.kind !== 'unknown') current = { ...current, kind: result.kind };
        const failed = result.outcomes.filter((outcome) => outcome.status === 'failed');
        settled.push(...result.outcomes.filter((outcome) => outcome.status !== 'failed'));
        const gone =
          session?.disconnected === true ||
          failed.some(
            (outcome) => outcome.status === 'failed' && looksLikeBrowserGone(outcome.error),
          );
        if (gone) {
          // The browser closed or crashed under this attempt: restart it with the same profile.
          await dropSession();
          if (relaunchesInARow >= MAX_RELAUNCHES_WITHOUT_PROGRESS) {
            browserAbort =
              `the browser closed or crashed ${relaunchesInARow + 1} times in a row without ` +
              'finishing an export attempt; phase 2 stopped. Check memory and disk space, close ' +
              'other browser windows of this profile, then run again with --only-docs (finished ' +
              'documents are skipped)';
            settled.push(...failed);
            break;
          }
          relaunchesInARow += 1;
          relaunches += 1;
          logger?.debug({ relaunchesInARow }, 'browser gone; relaunching');
        } else {
          relaunchesInARow = 0;
        }
        const retryable = failed.some(
          (outcome) => outcome.status === 'failed' && outcome.retryable,
        );
        if (failed.length === 0 || attempt >= MAX_ATTEMPTS || !retryable) {
          settled.push(...failed);
          break;
        }
        selection = remainingSelection(formats, settled);
        if (gone) {
          notice(
            `Document ${index + 1}/${total}: the browser closed or crashed (attempt ${attempt} ` +
              `of ${MAX_ATTEMPTS}); restarting it and trying again`,
          );
          continue;
        }
        const delay = backoffDelay(attempt);
        notice(
          `Document ${index + 1}/${total}: attempt ${attempt} of ${MAX_ATTEMPTS} failed; ` +
            `trying again in ${Math.round(delay / 1000)} s`,
        );
        await sleep(delay);
      }

      const final: DocumentExportResult = { ...last, kind: current.kind, outcomes: settled };
      record(report, config.outDir, final, attempt);
      await checkpoint();
      const outcome = documentOutcome(settled);
      tracker.record(outcome);
      deps.onProgress?.(index, total, final);

      if (browserAbort !== null) {
        notice(`Document ${index + 1}/${total}: the browser keeps closing; phase 2 stopped`);
        report.aborted = { reason: browserAbort };
        index += 1;
        break;
      }

      if (outcome === 'failed') {
        notice(`Document ${index + 1}/${total} failed after ${attempt} attempts`);
        if (tracker.limitReached) {
          const goOn = await deps.onConsecutiveFailures(tracker.count);
          if (!goOn) {
            report.aborted = {
              reason: `${tracker.count} documents in a row failed; stopped to protect the account`,
            };
            index += 1;
            break;
          }
          tracker.reset();
        } else if (index < total - 1) {
          await sleep(backoffDelay(MAX_ATTEMPTS));
        }
      }
    }
  } catch (error) {
    if (
      !(error instanceof LoginRequiredError) &&
      !(error instanceof BrowserLaunchError) &&
      !(error instanceof ProfileError)
    ) {
      throw error;
    }
    report.aborted = { reason: error.message };
  } finally {
    report.notAttempted = Math.max(total - index, 0);
    report.blockedRequests = blockedSoFar();
    if (report.blockedRequests > 0) {
      logger?.debug({ blocked: report.blockedRequests }, 'requests blocked by the allowlist');
    }
    if (relaunches > 0) report.browserRelaunches = relaunches;
    if (session !== undefined) {
      await session.close().catch((error: unknown) => {
        logger?.debug({ error: String(error) }, 'could not close the browser cleanly');
      });
    }
    // A crashed session's profile that was never reused (a temporary one is deleted here).
    await keptProfile?.dispose().catch((error: unknown) => {
      logger?.debug({ error: String(error) }, 'could not remove the browser profile');
    });
    report.finishedAt = now().toISOString();
  }
  return report;
};
