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
import { ProfileError } from './profile.js';
import type { ExportFormat } from './selectors.js';

export interface Phase2Exported {
  uid: string;
  kind: DocKind;
  format: ExportFormat;
  /** Relative to the output folder, `/`-separated. */
  file: string;
  bytes: number;
  sha256: string;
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
}

export type ExportDocumentFn = typeof defaultExportDocument;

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
  const page = async () => {
    session ??= await openSession(config, {
      ...deps.sessionOptions,
      ...(logger !== undefined ? { logger } : {}),
    });
    return session.page;
  };
  const exportOptions = {
    outDir: config.outDir,
    screenshots: config.screenshots,
    toolVersion: deps.toolVersion,
    onLoginRequired: deps.onLoginRequired,
    now,
    ...(logger !== undefined ? { logger } : {}),
    ...(deps.tuning !== undefined ? { tuning: deps.tuning } : {}),
  };

  let index = 0;
  let browserUsed = false;
  /** After document `index` was recorded. */
  const checkpoint = async () => {
    if (deps.onCheckpoint === undefined) return;
    report.notAttempted = total - (index + 1);
    report.blockedRequests = session?.blockedRequests ?? 0;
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
      for (;;) {
        attempt += 1;
        const result = await exportFn(await page(), current, selection, exportOptions);
        browserUsed = true;
        last = result;
        if (result.kind !== 'unknown') current = { ...current, kind: result.kind };
        const failed = result.outcomes.filter((outcome) => outcome.status === 'failed');
        settled.push(...result.outcomes.filter((outcome) => outcome.status !== 'failed'));
        const retryable = failed.some(
          (outcome) => outcome.status === 'failed' && outcome.retryable,
        );
        if (failed.length === 0 || attempt >= MAX_ATTEMPTS || !retryable) {
          settled.push(...failed);
          break;
        }
        const delay = backoffDelay(attempt);
        notice(
          `Document ${index + 1}/${total}: attempt ${attempt} of ${MAX_ATTEMPTS} failed; ` +
            `trying again in ${Math.round(delay / 1000)} s`,
        );
        selection = remainingSelection(formats, settled);
        await sleep(delay);
      }

      const final: DocumentExportResult = { ...last, kind: current.kind, outcomes: settled };
      record(report, config.outDir, final, attempt);
      await checkpoint();
      const outcome = documentOutcome(settled);
      tracker.record(outcome);
      deps.onProgress?.(index, total, final);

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
    if (session !== undefined) {
      report.blockedRequests = session.blockedRequests;
      if (report.blockedRequests > 0) {
        logger?.debug({ blocked: report.blockedRequests }, 'requests blocked by the allowlist');
      }
      await session.close().catch((error: unknown) => {
        logger?.debug({ error: String(error) }, 'could not close the browser cleanly');
      });
    }
    report.finishedAt = now().toISOString();
  }
  return report;
};
