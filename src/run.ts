import { mkdir } from 'node:fs/promises';
import path from 'node:path';

import { cancel, confirm, isCancel, log, multiselect, note, outro, spinner } from '@clack/prompts';

import { ignoredIncludes, type ExportConfig } from './config.js';
import {
  LoginRequiredError,
  defaultProfileDir,
  openBrowserSession,
  removeProfileDir,
  runDocsExport as defaultRunDocsExport,
  type BrowserSession,
  type Phase2Report,
  type RunDocsExport,
} from './docsExport/index.js';
import {
  NotLoggedInError,
  locateCli,
  recheckLogin,
  runPreflight,
  verifyCliChecksum,
  type PreflightReport,
  type RunProtonCli,
} from './preflight/index.js';
import { ProtonCliSession, createSessionRunner, type OpenCliShell } from './protonCli/session.js';
import { runProtonCli } from './protonCli/spawn.js';
import {
  DRY_RUN_FILE,
  EXPORTER_MANIFEST_FILE,
  ExporterManifestReadError,
  buildExporterManifest,
  phase2StatusOf,
  readExporterManifest,
  readQueueSource,
  withMoreQueued,
  withPhase1Attempts,
  withPhase2,
  withScopedPhase1,
  writeExporterManifest,
  type ExporterManifest,
} from './report/exporterManifest.js';
import { startPhase2Checkpoints } from './report/phase2Checkpoints.js';
import { formatPreviousRun, previousRunLine, readPreviousRun } from './report/previousRun.js';
import { writeReceipt } from './report/receipt.js';
import {
  formatDryRunSummary,
  formatPhase1Summary,
  formatPhase2Summary,
  formatScopeTargets,
  formatSharedSummary,
  formatTrashSummary,
  formatVerifySummary,
  formatFetchDigestsSummary,
  fetchDigestsEstimate,
  exportedAnything,
  queuedLine,
  unencryptedDownloadsLine,
  unencryptedFilesLine,
} from './report/summary.js';
import {
  VERIFY_EXPLANATION,
  verifyOfferDecision,
  verifyOfferQuestion,
} from './report/integrity.js';
import {
  planVerification,
  verifyExport,
  verifyPassed,
  type VerifyReport,
} from './report/verify.js';
import {
  collectDocsQueue,
  createCliLister,
  createCliNodeResolver,
  createCliUidResolver,
  createInfoKindResolver,
  downloadScope,
  downloadSharedRoots,
  downloadableTargets,
  enumerateScope,
  enumerateSharedWithMe,
  filterQueueByScope,
  formatRetryNotice,
  inventoryTrash,
  pacedLister,
  planDigestFetch,
  fetchDigests,
  checkScopeSizes,
  checkSharedSizes,
  scopeDownloadTotals,
  readSectionManifests,
  runTakeout,
  scopeComplete,
  scopeExpectedFiles,
  scopedDryRun,
  scopedSectionCounts,
  sharedComplete,
  summariseShared,
  summariseTrash,
  takeoutSectionsOf,
  walkDrive,
  writeScopedManifests,
  writeSharedManifest,
  type DryRunReport,
  type Phase1Attempt,
  type QueuedDocument,
  type RetryInfo,
} from './takeout/index.js';
import { equivalentCommand } from './tui/command.js';
import { isInteractive } from './tui/interactive.js';
import {
  initialPickerSelection,
  pickerListing,
  pickerOptions,
  selectionToConfig,
  shouldOfferPicker,
  type PickerOption,
  type PickerValue,
} from './tui/picker.js';
import {
  LOGIN_NEEDS_HEADED_MESSAGE,
  loginPrompt,
  phase2BrowserNotes,
  Phase2Tally,
  formatDocumentProgress,
} from './tui/phase2.js';
import { formatPreflight, renderPreflight } from './tui/preflight.js';
import {
  DRY_RUN_PACE_NOTE,
  PROGRESS_INTERVAL_MS,
  Throttle,
  fitSpinnerMessage,
  formatBytes,
  formatElapsed,
  formatDownloadProgress,
  formatPhase2Progress,
  formatVerifyProgress,
  formatWalkProgress,
  type WalkProgress,
} from './tui/progress.js';
import { getSymbols } from './tui/symbols.js';
import { withViewerFlag } from './tui/viewerFlag.js';
import { renderWelcome } from './tui/welcome.js';
import { DownloadMeter } from './util/diskUsage.js';
import { writeJsonAtomic } from './util/fs.js';
import { createLogger, type Logger } from './util/logger.js';
import type { Sleep } from './util/sleep.js';
import { TOOL_VERSION } from './version.js';

export { DRY_RUN_FILE };

/** Thrown to end the run with exit code 1 after the problem was already explained. */
export class RunAbortedError extends Error {
  override readonly name = 'RunAbortedError';
}

/**
 * Output channel. Interactive: @clack/prompts. Non-interactive: human text on stderr, JSON on
 * stdout, never a prompt.
 */
interface Ui {
  interactive: boolean;
  welcome(): void;
  preflight(report: Readonly<PreflightReport>): void;
  info(message: string): void;
  warn(message: string): void;
  /**
   * Runs `work` behind a status line. `update` replaces the line; non-interactive output prints it
   * at most every 5 s, plus the last one when the work ends.
   */
  task<T>(label: string, work: (update: (message: string) => void) => Promise<T>): Promise<T>;
  /** A long-running status line that can be paused while the user is asked something. */
  progress(label: string): Progress;
  summary(title: string, lines: readonly string[]): void;
  /** Non-interactive only: the machine-readable result on stdout. */
  json(data: unknown): void;
  /** `initial`: the preselected answer (default yes). Non-interactive: always true. */
  confirm(message: string, yes?: string, no?: string, initial?: boolean): Promise<boolean>;
  /**
   * Multi-select (at least one item). Undefined when cancelled. Non-interactive: `initial`, never
   * a prompt.
   */
  pick(
    message: string,
    options: readonly PickerOption[],
    initial: readonly PickerValue[],
  ): Promise<PickerValue[] | undefined>;
  done(message: string): void;
  fail(message: string): void;
}

interface Progress {
  /** Replaces the status line (throttled in non-interactive output). */
  update(message: string): void;
  /** A short message that must be seen (retries, failures): never throttled. */
  notice(message: string): void;
  pause(): void;
  resume(): void;
  stop(message: string, ok: boolean): void;
}

/** Last readable line of a CLI progress chunk, for the spinner. */
export function progressLine(chunk: string): string | undefined {
  const lines = chunk
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const last = lines.at(-1);
  if (last === undefined) return undefined;
  return last.length > 100 ? `${last.slice(0, 97)}...` : last;
}

/** A spinner message cut to the current terminal width (see `fitSpinnerMessage`). */
function fit(message: string): string {
  return fitSpinnerMessage(message, process.stdout.columns);
}

const interactiveUi: Ui = {
  interactive: true,
  welcome: renderWelcome,
  preflight: renderPreflight,
  info: (message) => log.info(message),
  warn: (message) => log.warn(message),
  async task(label, work) {
    const s = spinner();
    s.start(fit(label));
    let last = label;
    try {
      const result = await work((message) => {
        last = message;
        s.message(fit(message));
      });
      s.stop(last);
      return result;
    } catch (error) {
      s.error(label);
      throw error;
    }
  },
  progress(label) {
    let s = spinner();
    let active = true;
    let last = label;
    s.start(fit(label));
    const update = (message: string) => {
      last = message;
      if (active) s.message(fit(message));
    };
    return {
      update,
      notice: update,
      pause() {
        if (!active) return;
        s.stop(last);
        active = false;
      },
      resume() {
        if (active) return;
        s = spinner();
        s.start(fit(last));
        active = true;
      },
      stop(message, ok) {
        if (!active) return;
        if (ok) s.stop(message);
        else s.error(message);
        active = false;
      },
    };
  },
  summary: (title, lines) => note(lines.join('\n'), title),
  json: () => undefined,
  async confirm(message, yes, no, initial) {
    const answer = await confirm({
      message,
      ...(yes !== undefined ? { active: yes } : {}),
      ...(no !== undefined ? { inactive: no } : {}),
      ...(initial !== undefined ? { initialValue: initial } : {}),
    });
    return !isCancel(answer) && answer;
  },
  async pick(message, options, initial) {
    const answer = await multiselect<PickerValue>({
      message,
      options: options.map((option) => ({ ...option })),
      initialValues: [...initial],
      required: true,
      maxItems: 15,
    });
    return isCancel(answer) ? undefined : answer;
  },
  done: (message) => outro(message),
  fail: (message) => cancel(message),
};

function writeErr(text: string): void {
  process.stderr.write(text.endsWith('\n') ? text : `${text}\n`);
}

/** Status line for non-interactive output: printed at most every interval, last one on finish. */
function throttledLine(clock: () => number) {
  const throttle = new Throttle(PROGRESS_INTERVAL_MS, clock);
  let pending: string | undefined;
  return {
    update(message: string) {
      if (throttle.due()) {
        writeErr(message);
        pending = undefined;
      } else {
        pending = message;
      }
    },
    flush() {
      if (pending !== undefined) writeErr(pending);
      pending = undefined;
    },
  };
}

function nonInteractiveUi(clock: () => number): Ui {
  const symbols = getSymbols();
  return {
    interactive: false,
    welcome: () => undefined,
    preflight: (report) => writeErr(formatPreflight(report, symbols).join('\n')),
    info: (message) => writeErr(message),
    warn: (message) => writeErr(`${symbols.warn} ${message}`),
    async task(label, work) {
      writeErr(`${label}...`);
      const line = throttledLine(clock);
      try {
        return await work((message) => line.update(message));
      } finally {
        line.flush();
      }
    },
    progress(label) {
      writeErr(`${label}...`);
      const line = throttledLine(clock);
      return {
        update: (message) => line.update(message),
        notice: (message) => writeErr(message),
        pause: () => undefined,
        resume: () => undefined,
        stop: (message) => {
          line.flush();
          writeErr(message);
        },
      };
    },
    summary: (title, lines) => writeErr([`${title}:`, ...lines].join('\n')),
    json: (data) => process.stdout.write(`${JSON.stringify(data, null, 2)}\n`),
    confirm: () => Promise.resolve(true),
    pick: (_message, _options, initial) => Promise.resolve([...initial]),
    done: (message) => writeErr(message),
    fail: (message) => writeErr(`proton-drive-exporter: ${message}`),
  };
}

/** Re-renders a status line every second (elapsed time), until the returned stop is called. */
function startTicker(render: () => void, intervalMs = 1000): () => void {
  const timer = setInterval(render, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

export interface RunDeps {
  run?: RunProtonCli;
  sleep?: Sleep;
  now?: () => Date;
  /** Milliseconds for elapsed times and progress throttling. Default `Date.now`. */
  clock?: () => number;
  /** Phase 2; stubbed in tests so no browser starts. */
  runDocsExport?: RunDocsExport;
  /** `--logout-after` profile removal; returns the removed path or null. */
  removeProfile?: () => Promise<string | null>;
  /**
   * Starts the official CLI's shell for the listing stages (src/protonCli/session.ts). Default:
   * the real shell, unless `run` is injected (tests), then none; null turns it off.
   */
  openCliShell?: OpenCliShell | null;
}

interface Ctx {
  config: ExportConfig;
  ui: Ui;
  run: RunProtonCli;
  deps: RunDeps;
  logger: Logger;
  now: () => Date;
  clock: () => number;
  /** The CLI shell is not tried again once it failed in this run; the warning shows once. */
  cliShell: { disabled: boolean; warned: boolean };
  /** `--path` folders of the previous run in this output folder (preselected by the picker). */
  previousScope?: string[];
}

function sleepOpt(deps: RunDeps): { sleep?: Sleep } {
  return deps.sleep !== undefined ? { sleep: deps.sleep } : {};
}

/**
 * Runs `work` with a runner that sends `filesystem list|info` through one official CLI process
 * (its shell mode, src/protonCli/session.ts) instead of one process per call, and closes that
 * process afterwards, so it never runs next to a download. If the shell does not start or
 * misbehaves, the runner falls back to one process per call by itself; the user is told once,
 * after `work` (and its spinner) ended.
 */
async function withListingRunner<T>(ctx: Ctx, work: (run: RunProtonCli) => Promise<T>): Promise<T> {
  const { deps, logger } = ctx;
  const open: OpenCliShell | null =
    deps.openCliShell !== undefined
      ? deps.openCliShell
      : deps.run === undefined
        ? (binary) => ProtonCliSession.start(binary, { logger })
        : null;
  if (open === null || ctx.cliShell.disabled) return work(ctx.run);
  const runner = createSessionRunner({ fallback: ctx.run, open, logger });
  try {
    return await work(runner.run);
  } finally {
    await runner.close();
    logger.debug({ shellCommands: runner.shellCommands }, 'CLI shell closed');
    if (runner.fallbackReason !== null) {
      ctx.cliShell.disabled = true;
      if (!ctx.cliShell.warned) {
        ctx.cliShell.warned = true;
        ctx.ui.warn(
          `The official CLI's shell mode did not work (${runner.fallbackReason}). Listing went ` +
            'on with one proton-drive start per folder, which is slower (about 5 s each).',
        );
      }
    }
  }
}

/** Retry notices: on the status line (interactive) or as a line on stderr. */
function retryNotifier(ctx: Ctx, update: (message: string) => void): (info: RetryInfo) => void {
  return (info) => {
    const message = formatRetryNotice(info);
    ctx.logger.debug({ command: info.command, attempt: info.attempt }, 'phase 1 retry');
    if (ctx.ui.interactive) update(message);
    else ctx.ui.warn(message);
  };
}

/** Phase 1 retry options for `runTakeout` / `downloadScope`. */
function retryOptions(ctx: Ctx, attempts: Phase1Attempt[], update: (message: string) => void) {
  return {
    retries: ctx.config.phase1Retries,
    attempts,
    onRetry: retryNotifier(ctx, update),
    now: ctx.now,
    ...sleepOpt(ctx.deps),
  };
}

/** The CLI lost its login during phase 1: stop with the login instruction, no retry. */
function abortNotLoggedIn(ctx: Ctx, error: NotLoggedInError): never {
  ctx.ui.fail(error.message);
  throw new RunAbortedError(error.message);
}

/** Summary line when phase 1 needed more than one run of a command. */
function retriedLine(attempts: readonly Phase1Attempt[]): string[] {
  const failedRuns = attempts.filter((attempt) => attempt.outcome !== 'succeeded').length;
  if (failedRuns === 0) return [];
  return [
    `${failedRuns} run${failedRuns === 1 ? '' : 's'} of the official CLI failed and ` +
      `${failedRuns === 1 ? 'was' : 'were'} retried or gave up (phase1.attempts in the manifest)`,
  ];
}

/** Counters filled by the listing walkers (`FoundCounter`), shown in progress lines. */
type FoundProgress = Omit<WalkProgress, 'listCalls'>;

/** How often the bytes on disk are measured while the official CLI downloads. */
const DISK_SAMPLE_MS = 2_000;

/**
 * Progress while the official CLI downloads into `roots`: every 2 s the bytes below them are
 * summed (a cheap folder walk, given up for good above 50 000 files), shown with the throughput of
 * the last 30 s and, when `totalBytes` is known, the share done and the time left. Until the first
 * sample, and when the walk was given up, the CLI's own progress text is relayed (interactive),
 * as before. Non-interactive output keeps passing the CLI's stderr through unchanged.
 */
function startDownloadProgress(
  ctx: Ctx,
  update: (message: string) => void,
  roots: readonly string[],
  totalBytes: number | undefined,
  prefix: () => string,
  files?: readonly string[],
): { relay: (chunk: string) => void; stop: () => void } {
  const meter = new DownloadMeter(roots, {
    clock: ctx.clock,
    ...(files !== undefined ? { files } : {}),
  });
  let stopped = false;
  let cliLine: string | undefined;
  const render = () => {
    if (stopped) return;
    const sample = meter.last;
    if (sample !== null) {
      update(
        prefix() +
          formatDownloadProgress({
            bytes: sample.bytes,
            ...(totalBytes !== undefined ? { totalBytes } : {}),
            ...(sample.bytesPerSecond !== undefined
              ? { bytesPerSecond: sample.bytesPerSecond }
              : {}),
          }),
      );
    } else if (cliLine !== undefined && ctx.ui.interactive) {
      update(prefix() + cliLine);
    }
  };
  const timer = setInterval(() => {
    meter.sample().then(render, (error: unknown) => {
      ctx.logger.debug({ error: String(error) }, 'download size sample failed');
    });
  }, DISK_SAMPLE_MS);
  timer.unref();
  return {
    relay: (chunk) => {
      if (!ctx.ui.interactive) {
        process.stderr.write(chunk);
        return;
      }
      const line = progressLine(chunk);
      if (line === undefined) return;
      cliLine = line;
      if (meter.last === null) update(prefix() + line);
    },
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}

async function preflightStage(ctx: Ctx) {
  const { config, ui, run } = ctx;
  let report = await ui.task('Checking the official proton-drive CLI', () =>
    runPreflight(config, { run }),
  );
  ui.preflight(report);
  // Interactive only: let the user log in in another terminal, then probe again (docs/history/PLAN.md 12).
  while (ui.interactive && report.error instanceof NotLoggedInError) {
    const again = await ui.confirm(
      'Run "proton-drive auth login" in another terminal. Check again?',
      'Check again',
      'Quit',
    );
    if (!again) break;
    report = await ui.task('Checking the login', () => recheckLogin(report, run));
    ui.preflight(report);
  }
  if (report.error !== null || report.cliPath === null) {
    ui.fail(report.error?.message ?? 'preflight failed');
    throw new RunAbortedError(report.error?.message ?? 'preflight failed');
  }
  return { report, binary: report.cliPath };
}

async function writeDryRunFile(
  outDir: string,
  report: DryRunReport,
  createdAt: Date,
): Promise<string> {
  await mkdir(outDir, { recursive: true, mode: 0o700 });
  const file = path.join(outDir, DRY_RUN_FILE);
  await writeJsonAtomic(file, {
    tool: { name: 'proton-drive-exporter', version: TOOL_VERSION },
    createdAt: createdAt.toISOString(),
    ...report,
  });
  return file;
}

async function dryRunStage(ctx: Ctx, binary: string): Promise<void> {
  const { config, ui, deps } = ctx;
  ui.info(DRY_RUN_PACE_NOTE);
  const started = ctx.clock();
  const scoped = config.paths.length > 0;
  const report = await withListingRunner(ctx, (run) =>
    ui.task(
      scoped
        ? 'Listing the folders given with --path, one at a time (no downloads)'
        : 'Listing your Drive, one folder at a time (no downloads)',
      async (update) => {
        let last: WalkProgress = { listCalls: 0, files: 0, docs: 0, sheets: 0 };
        const render = () => update(formatWalkProgress(last, ctx.clock() - started));
        const stopTicker = startTicker(render);
        const maxDepth = config.maxDepth !== undefined ? { maxDepth: config.maxDepth } : {};
        const onProgress = (progress: WalkProgress) => {
          last = progress;
          render();
        };
        try {
          if (scoped) {
            return await scopedDryRun(config.paths, config.include, {
              list: createCliLister(binary, run),
              resolveNode: createCliNodeResolver(binary, run),
              ...sleepOpt(deps),
              ...maxDepth,
              onListed: onProgress,
            });
          }
          return await walkDrive(config.include, createCliLister(binary, run), {
            ...sleepOpt(deps),
            ...maxDepth,
            resolveUid: createCliUidResolver(binary, run),
            onProgress,
          });
        } finally {
          stopTicker();
          render();
        }
      },
    ),
  );
  const symbols = getSymbols();
  try {
    const file = await writeDryRunFile(config.outDir, report, ctx.now());
    ui.summary('Dry run', [
      ...formatDryRunSummary(report, symbols, config.verbose),
      `Written to ${file}`,
    ]);
  } catch (error) {
    ui.summary('Dry run', formatDryRunSummary(report, symbols, config.verbose));
    const code = (error as NodeJS.ErrnoException).code ?? 'error';
    ui.warn(`Could not write ${DRY_RUN_FILE} into the output folder (${code}); printed only.`);
  }
  ui.json(report);
  ui.done('Dry run finished: nothing was downloaded.');
}

/**
 * Phase 1: takeout for my-files, devices, photos, revisions. Returns the manifest (written), or
 * undefined when the user declined. Without a takeout section but with an opt-in section, returns
 * a manifest without phase 1 for the opt-in stages to fill.
 */
async function takeoutStage(
  ctx: Ctx,
  preflight: PreflightReport,
  binary: string,
): Promise<ExporterManifest | undefined> {
  const { config, ui, run, deps } = ctx;
  const sections = takeoutSectionsOf(config.include);
  const optIn = config.include.filter((s) => s === 'shared-with-me' || s === 'trash');
  const base = {
    toolVersion: TOOL_VERSION,
    createdAt: ctx.now(),
    cliPath: binary,
    checksum: preflight.checksum,
    version: preflight.version,
  };
  if (sections.length === 0) {
    if (optIn.length === 0) {
      ui.fail('No section selected: nothing to do.');
      throw new RunAbortedError('no section selected');
    }
    await mkdir(config.outDir, { recursive: true, mode: 0o700 });
    return buildExporterManifest({
      ...base,
      takeout: null,
      sectionManifests: null,
      docsQueue: { queue: [], invalid: [] },
    });
  }

  ui.summary('Phase 1: files, device backups and photos', [
    `Output folder  ${config.outDir}`,
    `Sections       ${sections.join(', ')}`,
    ...(optIn.length > 0 ? [`Then           ${optIn.join(', ')}`] : []),
    '',
    'The official CLI downloads everything selected. This can take a long time; re-runs skip',
    'files that are already there.',
    unencryptedDownloadsLine(config.outDir),
  ]);
  if (!(await ui.confirm('Start the takeout?'))) {
    ui.done('Cancelled: nothing was exported.');
    return undefined;
  }

  await mkdir(config.outDir, { recursive: true, mode: 0o700 });
  const attempts: Phase1Attempt[] = [];
  let takeout;
  try {
    takeout = await ui.task('Phase 1: proton-drive takeout run', async (update) => {
      // Takeout's total is unknown: bytes on disk and throughput only.
      const meter = startDownloadProgress(
        ctx,
        update,
        sections.map((section) => path.join(config.outDir, section)),
        undefined,
        () => '',
      );
      try {
        return await runTakeout(binary, config.outDir, sections, {
          run,
          retry: retryOptions(ctx, attempts, update),
          onProgress: meter.relay,
        });
      } finally {
        meter.stop();
      }
    });
  } catch (error) {
    if (error instanceof NotLoggedInError) abortNotLoggedIn(ctx, error);
    throw error;
  }

  const sectionManifests = await readSectionManifests(config.outDir, takeout.runManifest);
  const docsQueue = await withListingRunner(ctx, (listRun) =>
    ui.task('Checking which skipped items are Docs and which are Sheets', () =>
      collectDocsQueue(sectionManifests.sections, {
        resolveKind: createInfoKindResolver(binary, listRun),
        ...sleepOpt(deps),
      }),
    ),
  );

  const manifest = withPhase1Attempts(
    buildExporterManifest({ ...base, takeout, sectionManifests, docsQueue }),
    attempts,
  );
  const file = await writeExporterManifest(config.outDir, manifest);
  ui.summary('Phase 1 summary', [
    ...formatPhase1Summary(manifest, getSymbols(), config.verbose),
    ...retriedLine(attempts),
    `Manifest: ${file}`,
  ]);
  if (manifest.phase1?.status !== 'completed') process.exitCode = 1;
  return manifest;
}

/**
 * Phase 1 with `--path` (no `takeout run`, which has no path option): resolve and list each given
 * folder, download it with `filesystem download` where a full takeout would put it, merge the
 * section manifests, queue its Docs/Sheets. Returns undefined when the user declined.
 */
async function scopedStage(
  ctx: Ctx,
  preflight: PreflightReport,
  binary: string,
): Promise<ExporterManifest | undefined> {
  const { config, ui, run, deps } = ctx;
  const trash = config.include.includes('trash');
  const startedAt = ctx.now();
  const started = ctx.clock();
  const found: FoundProgress = { files: 0, docs: 0, sheets: 0 };
  // Listing first (read-only), so the panel can say how much will be downloaded.
  const enumeration = await withListingRunner(ctx, (listRun) =>
    ui.task('Phase 1: listing the selected folders (nothing downloaded yet)', async (update) => {
      let listCalls = 0;
      const render = () =>
        update(formatWalkProgress({ listCalls, ...found }, ctx.clock() - started));
      const stopTicker = startTicker(render);
      try {
        return await enumerateScope(config.paths, {
          list: createCliLister(binary, listRun),
          resolveNode: createCliNodeResolver(binary, listRun),
          found,
          ...sleepOpt(deps),
          onListed: (progress) => {
            listCalls = progress.listCalls;
            render();
          },
        });
      } finally {
        stopTicker();
        render();
      }
    }),
  );
  const totals = scopeDownloadTotals(enumeration);
  const sizeKnown = totals.filesWithSize === totals.files;
  ui.summary('Phase 1: selected folders only', [
    `Output folder  ${config.outDir}`,
    `Scope          ${config.paths.join(', ')}`,
    `To download    ${totals.files} file${totals.files === 1 ? '' : 's'}, ` +
      `${sizeKnown ? '' : 'at least '}${formatBytes(totals.bytes)}` +
      `${enumeration.queue.length > 0 ? ` (and ${enumeration.queue.length} Docs/Sheets for phase 2)` : ''}`,
    ...(trash ? ['Then           trash (inventory only)'] : []),
    '',
    'Only these folders are downloaded, with the official CLI (filesystem download), into the',
    'same places a full export would use. Nothing else in your Drive is downloaded. Files that',
    'are already there are skipped.',
    unencryptedDownloadsLine(config.outDir),
  ]);
  if (!(await ui.confirm('Download these folders?'))) {
    ui.done('Cancelled: nothing was downloaded.');
    return undefined;
  }
  await mkdir(config.outDir, { recursive: true, mode: 0o700 });
  const attempts: Phase1Attempt[] = [];
  const todo = downloadableTargets(enumeration);
  if (todo.length > 0) {
    const roots = todo.map((target) =>
      path.join(config.outDir, target.section, ...(target.relativePath ?? '').split('/')),
    );
    try {
      await ui.task('Phase 1: proton-drive filesystem download', async (update) => {
        let prefix = '';
        const meter = startDownloadProgress(
          ctx,
          update,
          roots,
          sizeKnown ? totals.bytes : undefined,
          () => prefix,
          // Only the files being downloaded, not earlier exports or manifests beside them.
          scopeExpectedFiles(config.outDir, enumeration),
        );
        try {
          return await downloadScope(binary, config.outDir, enumeration, {
            run,
            retry: retryOptions(ctx, attempts, update),
            onTarget: (index, total) => {
              prefix = `Folder ${index + 1}/${total}: `;
              update(`${prefix}downloading`);
            },
            onStderr: meter.relay,
          });
        } finally {
          meter.stop();
        }
      });
    } catch (error) {
      if (error instanceof NotLoggedInError) abortNotLoggedIn(ctx, error);
      throw error;
    }
    // Instant: one stat per downloaded file against the size declared to Proton.
    await checkScopeSizes(config.outDir, enumeration);
  }
  const manifests = await writeScopedManifests(config.outDir, enumeration, ctx.now());
  for (const failure of manifests.failed) {
    ui.warn(`${failure.manifest}: ${failure.error}`);
  }
  const base = buildExporterManifest({
    toolVersion: TOOL_VERSION,
    createdAt: startedAt,
    cliPath: binary,
    checksum: preflight.checksum,
    version: preflight.version,
    takeout: null,
    sectionManifests: null,
    docsQueue: { queue: enumeration.queue, invalid: [] },
  });
  const scopedManifest = withScopedPhase1(base, {
    scope: config.paths,
    startedAt,
    finishedAt: ctx.now(),
    version: preflight.version,
    complete: scopeComplete(enumeration) && manifests.failed.length === 0,
    sections: scopedSectionCounts(enumeration),
    ...(enumeration.sizeCheck !== undefined ? { sizeCheck: enumeration.sizeCheck } : {}),
  });
  const manifest = withPhase1Attempts(scopedManifest, attempts);
  const file = await writeExporterManifest(config.outDir, manifest);
  const symbols = getSymbols();
  ui.summary('Phase 1 summary', [
    ...formatScopeTargets(enumeration.targets, symbols),
    '',
    ...formatPhase1Summary(manifest, symbols, config.verbose),
    ...retriedLine(attempts),
    ...manifests.written.map((written) => `Section manifest: ${path.join(config.outDir, written)}`),
    `Manifest: ${file}`,
  ]);
  if (manifest.phase1?.status !== 'completed') process.exitCode = 1;
  return manifest;
}

/** `--include shared-with-me` (docs/history/PLAN.md 3.1b): enumerate, download, manifest, queue shared docs. */
async function sharedStage(
  ctx: Ctx,
  binary: string,
  manifest: ExporterManifest,
): Promise<ExporterManifest> {
  const { config, ui, run, deps } = ctx;
  const started = ctx.clock();
  const found: FoundProgress = { files: 0, docs: 0, sheets: 0 };
  const enumeration = await withListingRunner(ctx, (listRun) => {
    const lister = pacedLister(createCliLister(binary, listRun), sleepOpt(deps));
    return ui.task('Shared with you: listing (nothing downloaded yet)', async (update) => {
      const render = () =>
        update(formatWalkProgress({ listCalls: lister.calls, ...found }, ctx.clock() - started));
      const stopTicker = startTicker(render);
      try {
        return await enumerateSharedWithMe({
          list: async (remotePath) => {
            try {
              return await lister.list(remotePath);
            } finally {
              render();
            }
          },
          resolveUid: createCliUidResolver(binary, listRun),
          found,
        });
      } finally {
        stopTicker();
        render();
      }
    });
  });

  const downloadable = enumeration.roots.filter(
    (root) => root.download.status === 'pending' && enumeration.remotePaths.has(root.uid),
  ).length;
  if (downloadable > 0) {
    const go = await ui.confirm(
      `Download ${downloadable} item${downloadable === 1 ? '' : 's'} shared with you into ` +
        'shared-with-me/ with the official CLI?',
    );
    if (go) {
      await ui.task('Shared with you: proton-drive filesystem download', (update) =>
        downloadSharedRoots(binary, config.outDir, enumeration, {
          run,
          onRoot: (index, total) => update(`Shared item ${index + 1}/${total}: downloading`),
          onStderr: ui.interactive
            ? (chunk) => {
                const line = progressLine(chunk);
                if (line !== undefined) update(line);
              }
            : (chunk) => process.stderr.write(chunk),
        }),
      );
      // Instant: one stat per downloaded file against the size declared to Proton.
      await checkSharedSizes(config.outDir, enumeration);
    } else {
      ui.warn('Shared items not downloaded; run again to download them.');
    }
  }
  await writeSharedManifest(config.outDir, enumeration, ctx.now());
  const summary = summariseShared(enumeration);
  ui.summary('Shared with you', formatSharedSummary(summary, getSymbols()));
  const notDownloaded = enumeration.roots.filter((root) => root.download.status === 'pending');
  if (!sharedComplete(summary) || notDownloaded.length > 0) process.exitCode = 1;
  return { ...withMoreQueued(manifest, enumeration.queue), sharedWithMe: summary };
}

/** `--include trash`: inventory only, nothing downloaded or restored. */
async function trashStage(
  ctx: Ctx,
  binary: string,
  manifest: ExporterManifest,
): Promise<ExporterManifest> {
  const { config, ui, deps } = ctx;
  const inventories = await withListingRunner(ctx, (listRun) => {
    const lister = pacedLister(createCliLister(binary, listRun), sleepOpt(deps));
    return ui.task('Trash: listing /trash and /photos-trash (inventory only)', () =>
      inventoryTrash(lister.list, config.outDir, ctx.now()),
    );
  });
  const summary = summariseTrash(inventories);
  ui.summary('Trash inventory', formatTrashSummary(summary, getSymbols()));
  if (summary.sections.some((section) => section.listingError)) process.exitCode = 1;
  return { ...manifest, trash: summary };
}

/** `--uid` then `--limit` applied to the queue. Pure. */
export function selectQueue(
  queue: readonly QueuedDocument[],
  config: Pick<ExportConfig, 'uids' | 'limit'>,
): { selected: QueuedDocument[]; unknownUids: number } {
  let selected = [...queue];
  let unknownUids = 0;
  if (config.uids.length > 0) {
    const wanted = new Set(config.uids);
    selected = selected.filter((doc) => wanted.has(doc.uid));
    const present = new Set(selected.map((doc) => doc.uid));
    unknownUids = config.uids.filter((uid) => !present.has(uid)).length;
  }
  if (config.limit !== undefined) selected = selected.slice(0, config.limit);
  return { selected, unknownUids };
}

/** Phase 2 (docs/history/PLAN.md 3.2): the queue through the web editor; updates exporter-manifest.json. */
async function docsStage(ctx: Ctx, manifest: ExporterManifest): Promise<ExporterManifest> {
  const { config, ui, deps, logger } = ctx;
  const queue = manifest.phase2.queue;
  let candidates: readonly QueuedDocument[] = queue;
  if (config.onlyDocs && config.paths.length > 0) {
    // `--only-docs --path`: only the queued documents inside the given folders.
    const scoped = filterQueueByScope(queue, config.paths);
    candidates = scoped.selected;
    for (const unmatched of scoped.unmatched) {
      ui.warn(
        `--path ${unmatched} names a folder by its UID; --only-docs cannot match it without the ` +
          'CLI, so it selects nothing. Give that path by name.',
      );
    }
  }
  const { selected, unknownUids } = selectQueue(candidates, config);
  if (unknownUids > 0) {
    ui.warn(`${unknownUids} of the --uid values are not in the queue; they are ignored.`);
  }
  if (selected.length === 0) {
    ui.warn('No queued Doc or Sheet matches --path/--uid/--limit: phase 2 not run.');
    return manifest;
  }
  const partial = selected.length < queue.length;
  const filters = candidates === queue ? '--limit/--uid' : '--path/--limit/--uid';
  const what = partial
    ? `${selected.length} of the ${queue.length} queued Docs/Sheets (${filters})`
    : `${queue.length} Docs/Sheets`;
  // No word about a browser window here: in the container nothing opens until a sign-in is needed.
  if (!(await ui.confirm(`Export ${what} through the web editor?`))) {
    ui.warn('Docs and Sheets not exported; run again with --only-docs to export them later.');
    return manifest;
  }
  const shared = selected.some((doc) => doc.sectionPath === 'shared-with-me');
  ui.summary('Phase 2: Docs and Sheets', [
    `Docs formats    ${config.docsFormats.join(', ')}`,
    `Sheets formats  ${config.sheetsFormats.join(', ')}`,
    `Pause           ${config.pace.minSeconds}-${config.pace.maxSeconds} s between documents`,
    `Browser profile ${config.ephemeralProfile ? 'temporary (removed at the end)' : defaultProfileDir()}`,
    '',
    'One document at a time. The browser only opens each document and clicks its Download menu;',
    'it never types.',
    ...phase2BrowserNotes(config.headless),
    ...(shared
      ? ['Opening a document shared with you shows you as present to its owner, as in the web app.']
      : []),
  ]);

  const progress = ui.progress('Phase 2: exporting Docs and Sheets');
  const tally = new Phase2Tally();
  const started = ctx.clock();
  let current = '';
  const render = () => {
    const counts = formatPhase2Progress(
      {
        done: tally.done,
        total: selected.length,
        exported: tally.exported,
        skipped: tally.skipped,
        failed: tally.failed,
      },
      ctx.clock() - started,
    );
    progress.update(ui.interactive && current.length > 0 ? `${current} | ${counts}` : counts);
  };
  let session: BrowserSession | undefined;
  const checkpoints = startPhase2Checkpoints({
    outDir: config.outDir,
    manifest,
    total: selected.length,
    now: ctx.now,
    logger,
    onInterrupt: (message) => progress.stop(message, false),
    closeBrowser: () => session?.close() ?? Promise.resolve(),
  });
  const stopTicker = startTicker(render);
  const runDocs = deps.runDocsExport ?? defaultRunDocsExport;
  let report: Phase2Report;
  try {
    // Before the first document: the manifest must not keep an older run's result meanwhile.
    await checkpoints.start();
    report = await runDocs(selected, config, {
      toolVersion: TOOL_VERSION,
      logger,
      openSession: async (cfg, options) => {
        session = await openBrowserSession(cfg, options);
        return session;
      },
      onCheckpoint: (snapshot) => checkpoints.checkpoint(snapshot),
      ...sleepOpt(deps),
      ...(deps.now !== undefined ? { now: deps.now } : {}),
      onProgress: (index, total, result) => {
        if (result !== null) tally.record(result);
        current = formatDocumentProgress(index, total, result);
        render();
      },
      onNotice: (message) => progress.notice(message),
      onLoginRequired: async () => {
        if (!ui.interactive || config.headless) {
          throw new LoginRequiredError(LOGIN_NEEDS_HEADED_MESSAGE);
        }
        progress.pause();
        // In the container this makes ./pde open the viewer tab, until the prompt is answered.
        const loggedIn = await withViewerFlag(() => ui.confirm(loginPrompt(), 'Continue', 'Stop'), {
          now: ctx.now,
          onError: (error) => logger.debug({ error: String(error) }, 'viewer flag not updated'),
        });
        progress.resume();
        if (!loggedIn) throw new LoginRequiredError('Login cancelled; phase 2 stopped.');
      },
      onConsecutiveFailures: async (count) => {
        if (!ui.interactive) return false;
        progress.pause();
        ui.warn(
          `${count} documents in a row failed. Look at the browser window: is Proton showing ` +
            'an error, a login page or a dialog?',
        );
        const goOn = await ui.confirm('Continue with the next document?', 'Continue', 'Stop');
        progress.resume();
        return goOn;
      },
    });
  } catch (error) {
    stopTicker();
    const exiting = checkpoints.stop();
    if (exiting !== undefined) {
      await exiting;
      return manifest;
    }
    progress.stop('Phase 2 stopped by an error', false);
    throw error;
  }
  stopTicker();
  const exiting = checkpoints.stop();
  if (exiting !== undefined) {
    // Ctrl-C: the aborted manifest is written and the process exits with 130.
    await exiting;
    return manifest;
  }
  current = '';
  render();
  const status = phase2StatusOf(report);
  progress.stop('Phase 2 finished', status === 'completed');

  const updated = withPhase2(manifest, status, report);
  const file = await writeExporterManifest(config.outDir, updated);
  ui.summary('Phase 2 summary', [
    ...formatPhase2Summary(report, getSymbols(), config.verbose),
    ...(partial
      ? [
          `Only ${selected.length} of ${queue.length} queued Docs/Sheets were selected ` +
            `(${filters}). Run again without them for the rest; finished ones are skipped.`,
        ]
      : []),
    `Manifest: ${file}`,
  ]);
  if (status !== 'completed') process.exitCode = 1;
  return updated;
}

/** `--logout-after`: `proton-drive auth logout`, then delete the browser profile. */
async function logoutStage(ctx: Ctx, binary: string | null): Promise<void> {
  const { config, ui, run, deps } = ctx;
  const symbols = getSymbols();
  const lines: string[] = [];
  let cli = binary;
  if (cli === null) {
    try {
      cli = await locateCli(config);
      await verifyCliChecksum(cli, { allowUnverified: config.allowUnverifiedCli });
    } catch (error) {
      cli = null;
      lines.push(
        `${symbols.warn} proton-drive auth logout was not run: ${(error as Error).message}`,
      );
    }
  }
  if (cli !== null) {
    try {
      const result = await run(cli, ['auth', 'logout'], {
        json: false,
        signal: AbortSignal.timeout(60_000),
      });
      if (result.code === 0) {
        lines.push(`${symbols.ok} proton-drive auth logout: the CLI session was removed`);
      } else {
        lines.push(`${symbols.fail} proton-drive auth logout exited with code ${result.code}`);
        process.exitCode = 1;
      }
    } catch (error) {
      lines.push(`${symbols.fail} proton-drive auth logout failed: ${(error as Error).message}`);
      process.exitCode = 1;
    }
  }
  const profileDir = defaultProfileDir();
  try {
    const removed = await (deps.removeProfile ?? (() => removeProfileDir(profileDir)))();
    lines.push(
      removed === null
        ? `${symbols.pending} No browser profile to remove at ${profileDir}`
        : `${symbols.ok} Removed the browser profile (Proton web login): ${removed}`,
    );
  } catch (error) {
    lines.push(`${symbols.fail} Could not remove the browser profile: ${(error as Error).message}`);
    process.exitCode = 1;
  }
  if (config.ephemeralProfile) {
    lines.push(`${symbols.ok} The temporary browser profile of this run was already removed`);
  }
  ui.summary('Logged out', lines);
}

/**
 * Phase 2 after phase 1, unless `--skip-docs`; then the verification (`--verify-after`, or the
 * offer), the JSON result and the closing line. `binary`: the checked CLI, null with
 * `--only-docs` (`--fetch-digests` then runs the preflight itself).
 */
async function afterPhase1(
  ctx: Ctx,
  manifest: ExporterManifest,
  binary: string | null = null,
): Promise<void> {
  const { config, ui } = ctx;
  let final = manifest;
  const queued = manifest.phase2.queue.length;
  if (config.skipDocs) {
    if (queued > 0) ui.warn('--skip-docs: Docs and Sheets not exported; use --only-docs later.');
  } else if (queued > 0) {
    final = await docsStage(ctx, manifest);
  }
  const verified = await verifyAfterRun(ctx, final, binary);
  ui.json(verified !== undefined ? { ...final, verify: verified } : final);
  await receiptStage(ctx, final, verified, true);
  if (exportedAnything(final)) ui.info(unencryptedFilesLine(config.outDir));
  if (final.phase2.report === null) {
    ui.done(queued > 0 ? queuedLine(queued) : 'Export finished: no Docs or Sheets to export.');
  } else {
    ui.done(
      final.phase2.status === 'completed' && process.exitCode !== 1
        ? 'Export finished.'
        : 'Export finished with problems: see the summary and exporter-manifest.json.',
    );
  }
}

/**
 * `--only-docs`: phase 2 from the queue in an existing exporter-manifest.json, or from the
 * Docs/Sheets list of dry-run.json when there is no exporter-manifest.json yet.
 */
async function onlyDocsStage(ctx: Ctx): Promise<void> {
  const { config, ui } = ctx;
  let source;
  try {
    source = await readQueueSource(config.outDir, TOOL_VERSION, ctx.now());
  } catch (error) {
    if (error instanceof ExporterManifestReadError) {
      ui.fail(error.message);
      throw new RunAbortedError(error.message);
    }
    throw error;
  }
  ui.summary('Docs and Sheets only', [
    `Queue read from ${path.join(config.outDir, source.source)}`,
    `${source.manifest.phase2.queue.length} Docs/Sheets queued; phase 1 is not run.`,
    ...(source.source === DRY_RUN_FILE
      ? ['No exporter-manifest.json yet: one is written with the phase 2 result.']
      : []),
  ]);
  await afterPhase1(ctx, source.manifest);
}

/** The output folder does not exist (or is not a folder): explain and stop. */
function abortNoExport(ctx: Ctx, error: unknown): never {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    const message = `No export found at ${ctx.config.outDir}; pass the right --out.`;
    ctx.ui.fail(message);
    throw new RunAbortedError(message);
  }
  throw error;
}

/**
 * `--fetch-digests`: asks the official CLI (read-only `filesystem info`, one file at a time,
 * 200 ms apart, through its shell) for the declared digest of every takeout file on disk that has
 * none, and caches it in the section manifests. `binary` null: the preflight runs first.
 */
async function fetchDigestsStage(ctx: Ctx, binary: string | null): Promise<void> {
  const { config, ui, deps } = ctx;
  const plan = await planDigestFetch(config.outDir);
  if (plan.candidates.length === 0) {
    ui.info(
      '--fetch-digests: no takeout file on disk is missing a recorded digest; nothing to fetch.',
    );
    return;
  }
  const cli = binary ?? (await preflightStage(ctx)).binary;
  const total = plan.candidates.length;
  ui.info(
    `Fetching the declared digests of ${total} takeout files from Proton: one read-only ` +
      `filesystem info per file, one at a time, about ${fetchDigestsEstimate(total)}.`,
  );
  const started = ctx.clock();
  const result = await withListingRunner(ctx, (listRun) =>
    ui.task('Fetching digests from Proton (read-only)', (update) =>
      fetchDigests(config.outDir, plan, {
        resolveNode: createCliNodeResolver(cli, listRun),
        now: ctx.now,
        ...sleepOpt(deps),
        onProgress: (done) => {
          const elapsed = ctx.clock() - started;
          const left = done > 0 && done < total ? (elapsed / done) * (total - done) : undefined;
          update(
            `Digests: ${done}/${total} files looked up, ${formatElapsed(elapsed)} elapsed` +
              (left !== undefined && done >= 2 ? `, about ${formatElapsed(left)} left` : ''),
          );
        },
      }),
    ),
  );
  ui.summary('Digests from Proton', formatFetchDigestsSummary(result, getSymbols()));
  if (result.stopped !== null) process.exitCode = 1;
}

/**
 * Hashes and checks the export on disk (`verifyExport`), after `--fetch-digests` when given, and
 * prints what each check proves. Sets exit code 1 on problems. Returns the report.
 */
async function runVerification(ctx: Ctx, binary: string | null): Promise<VerifyReport> {
  const { config, ui } = ctx;
  if (config.fetchDigests) await fetchDigestsStage(ctx, binary);
  let report;
  try {
    const plan = await planVerification(config.outDir);
    report = await ui.task('Verifying the export on disk (no network)', (update) =>
      verifyExport(config.outDir, {
        now: ctx.now,
        onProgress: (progress) =>
          update(formatVerifyProgress(progress.files, progress.bytesHashed, plan.bytes)),
      }),
    );
  } catch (error) {
    abortNoExport(ctx, error);
  }
  ui.summary('Verify', formatVerifySummary(report, getSymbols(), config.verbose));
  if (!verifyPassed(report)) process.exitCode = 1;
  return report;
}

/** `--verify`: checks the export on disk. No browser; no CLI unless `--fetch-digests`. */
async function verifyStage(ctx: Ctx): Promise<void> {
  const { config, ui } = ctx;
  if (config.paths.length > 0) {
    ui.warn('--verify checks the whole output folder; --path is ignored.');
  }
  const report = await runVerification(ctx, null);
  ui.json(report);
  const manifest = await readExporterManifest(config.outDir).catch(() => null);
  await receiptStage(ctx, manifest, report, false);
  ui.done(
    verifyPassed(report) ? 'Verify finished: no problems found.' : 'Verify finished with problems.',
  );
}

/**
 * End of an export run: `--verify-after` verifies without asking; an interactive run that wrote
 * files explains what a verification proves and offers it (default No). Non-interactive runs
 * never ask. Returns the report when a verification ran.
 */
async function verifyAfterRun(
  ctx: Ctx,
  manifest: Readonly<ExporterManifest>,
  binary: string | null,
): Promise<VerifyReport | undefined> {
  const { config, ui } = ctx;
  const decision = verifyOfferDecision({
    interactive: ui.interactive,
    verifyAfter: config.verifyAfter,
    exportedSomething: exportedAnything(manifest),
  });
  if (decision === 'skip') return undefined;
  if (decision === 'ask') {
    const plan = await planVerification(config.outDir).catch(() => ({ files: 0, bytes: 0 }));
    if (plan.files === 0) {
      ui.info(
        'Nothing to hash in this export yet. To check later that every file is there: --verify ' +
          '(with --fetch-digests for files from takeout).',
      );
      return undefined;
    }
    ui.summary('Integrity', [...VERIFY_EXPLANATION]);
    if (!(await ui.confirm(verifyOfferQuestion(plan), undefined, undefined, false))) {
      return undefined;
    }
  }
  return runVerification(ctx, binary);
}

/**
 * `report.md` in the output folder (src/report/receipt.ts), and one line saying where it is. A
 * failed write is a warning, not an error of the run. `withCommand`: the receipt names the command
 * that repeats this run (not for `--verify`, which exports nothing).
 */
async function receiptStage(
  ctx: Ctx,
  manifest: Readonly<ExporterManifest> | null,
  verify: VerifyReport | undefined,
  withCommand: boolean,
): Promise<void> {
  const { config, ui } = ctx;
  try {
    const file = await writeReceipt({
      generatedAt: ctx.now(),
      toolVersion: TOOL_VERSION,
      outDir: config.outDir,
      manifest,
      ...(verify !== undefined ? { verify } : {}),
      ...(withCommand ? { command: equivalentCommand(config) } : {}),
    });
    ui.info(`Receipt (what was exported, skipped or failed, and why): ${file}`);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'error';
    ui.warn(`Could not write report.md into the output folder (${code}).`);
  }
}

/**
 * Start of a run in an output folder that already holds exporter-manifest.json: what the previous
 * run did, then (interactive) "Continue this export?", default Yes. Non-interactive runs print one
 * line and continue. Returns false when the user stopped.
 */
async function previousRunStage(ctx: Ctx): Promise<boolean> {
  const { config, ui } = ctx;
  const previous = await readPreviousRun(config.outDir);
  if (previous === null) return true;
  if (previous === 'unreadable') {
    ui.warn(
      `${EXPORTER_MANIFEST_FILE} in the output folder could not be read; no summary of the ` +
        'previous run.',
    );
    return true;
  }
  if (previous.scope !== undefined) ctx.previousScope = [...previous.scope];
  if (!ui.interactive) {
    ui.info(previousRunLine(previous));
    return true;
  }
  ui.summary('Previous run', formatPreviousRun(previous, getSymbols()));
  if (await ui.confirm('Continue this export?', undefined, undefined, true)) return true;
  ui.done(
    'Stopped: nothing was changed. For a separate export, choose another output folder (--out).',
  );
  return false;
}

/**
 * Interactive folder picker (no `--path`, no `--include`): lists the top level of /my-files and
 * /devices (one read-only call each, through the CLI shell) and lets the user tick folders,
 * devices and whole sections. Returns the configuration to run with, or undefined when the user
 * cancelled. If /my-files cannot be listed, the defaults stay, with a warning.
 */
async function pickerStage(ctx: Ctx, binary: string): Promise<ExportConfig | undefined> {
  const { ui, deps } = ctx;
  let listed: { myFiles: unknown[]; devices: unknown[]; devicesFailed: boolean };
  try {
    listed = await withListingRunner(ctx, (run) =>
      ui.task('Listing the top level of My files and your devices', async () => {
        const lister = pacedLister(createCliLister(binary, run), sleepOpt(deps));
        const myFiles = await lister.list('/my-files');
        try {
          return { myFiles, devices: await lister.list('/devices'), devicesFailed: false };
        } catch {
          return { myFiles, devices: [], devicesFailed: true };
        }
      }),
    );
  } catch (error) {
    ctx.logger.debug({ error: String(error) }, 'picker listing failed');
    ui.warn(
      'Could not list your folders, so there is nothing to pick from: exporting the default ' +
        'sections (my-files, devices, photos). Use --path to export single folders.',
    );
    return ctx.config;
  }
  const listing = pickerListing(listed.myFiles, listed.devices);
  if (listed.devicesFailed) {
    ui.warn('Your devices could not be listed; "Devices (all)" still exports all of them.');
  }
  if (listing.skipped > 0) {
    ui.info(
      `${listing.skipped} entries cannot be picked one by one (unreadable or unusable names); ` +
        'the whole sections still include them.',
    );
  }
  const options = pickerOptions(listing);
  let initial = initialPickerSelection(options, ctx.previousScope);
  for (;;) {
    const picked = await ui.pick('What should be exported?', options, initial);
    if (picked === undefined) return undefined;
    const result = selectionToConfig(picked, ctx.config);
    if (result.ok) return result.config;
    ui.warn(result.error);
    initial = picked;
  }
}

/**
 * Entry point. `--verify` only checks files on disk. `--only-docs` skips preflight and phase 1 and
 * reads the queue from exporter-manifest.json (or dry-run.json). Otherwise: preflight, then either
 * the dry run (list, no downloads) or phase 1 (takeout, or with `--path` only the given folders
 * through `filesystem download`), shared-with-me (not with `--path`), trash inventory, and
 * phase 2 (Docs and Sheets through the web editor) unless `--skip-docs`. `--logout-after` runs
 * `proton-drive auth logout` and deletes the browser profile at the very end. An interactive run
 * ends with the equivalent non-interactive command line.
 */
export async function runExport(config: ExportConfig, deps: RunDeps = {}): Promise<void> {
  const logger = createLogger({ verbose: config.verbose });
  logger.debug({ config }, 'resolved configuration');
  const clock = deps.clock ?? Date.now;
  const base = isInteractive({ nonInteractive: config.nonInteractive })
    ? interactiveUi
    : nonInteractiveUi(clock);
  let echoed = false;
  const echoCommand = () => {
    if (!base.interactive || echoed) return;
    echoed = true;
    // The picker may have changed the configuration: echo what actually ran.
    base.summary('The same run without prompts', [equivalentCommand(ctx.config)]);
  };
  const ui: Ui = {
    ...base,
    done: (message) => {
      echoCommand();
      base.done(message);
    },
    fail: (message) => {
      echoCommand();
      base.fail(message);
    },
  };
  const ctx: Ctx = {
    config,
    ui,
    run: deps.run ?? runProtonCli,
    deps,
    logger,
    now: deps.now ?? (() => new Date()),
    clock,
    cliShell: { disabled: false, warned: false },
  };

  ui.welcome();
  let binary: string | null = null;
  try {
    if (config.verify) {
      await verifyStage(ctx);
    } else if (!config.dryRun && !(await previousRunStage(ctx))) {
      // Stopped at "Continue this export?": nothing was changed.
    } else if (config.onlyDocs) {
      await onlyDocsStage(ctx);
    } else {
      const preflight = await preflightStage(ctx);
      binary = preflight.binary;
      if (shouldOfferPicker(config, ui.interactive)) {
        const picked = await pickerStage(ctx, preflight.binary);
        if (picked === undefined) {
          ui.done('Cancelled: nothing was exported.');
          return;
        }
        ctx.config = picked;
      }
      await exportStages(ctx, preflight);
    }
  } catch (error) {
    if (!(error instanceof RunAbortedError)) throw error;
    process.exitCode = 1;
  } finally {
    if (config.logoutAfter) await logoutStage(ctx, binary);
    echoCommand();
  }
}

/** After the preflight (and the picker): the dry run, or phase 1 and what follows it. */
async function exportStages(
  ctx: Ctx,
  preflight: Awaited<ReturnType<typeof preflightStage>>,
): Promise<void> {
  const { config, ui } = ctx;
  const ignored = ignoredIncludes(config);
  if (ignored.length > 0) {
    ui.warn(
      `--path limits the run to the given folders: --include ${ignored.join(', ')} is ` +
        `ignored${config.include.includes('trash') ? ' (the trash inventory still runs)' : ''}.`,
    );
  }
  const scoped = config.paths.length > 0;
  if (config.dryRun) {
    await dryRunStage(ctx, preflight.binary);
  } else {
    let manifest = scoped
      ? await scopedStage(ctx, preflight.report, preflight.binary)
      : await takeoutStage(ctx, preflight.report, preflight.binary);
    if (manifest !== undefined) {
      if (!scoped && config.include.includes('shared-with-me')) {
        manifest = await sharedStage(ctx, preflight.binary, manifest);
      }
      if (config.include.includes('trash')) {
        manifest = await trashStage(ctx, preflight.binary, manifest);
      }
      await writeExporterManifest(config.outDir, manifest);
      await afterPhase1(ctx, manifest, preflight.binary);
    }
  }
}
