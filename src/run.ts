import { mkdir } from 'node:fs/promises';
import path from 'node:path';

import { cancel, confirm, isCancel, log, note, outro, spinner } from '@clack/prompts';

import type { ExportConfig } from './config.js';
import {
  LoginRequiredError,
  defaultProfileDir,
  removeProfileDir,
  runDocsExport as defaultRunDocsExport,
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
import { runProtonCli } from './protonCli/spawn.js';
import {
  EXPORTER_MANIFEST_FILE,
  ExporterManifestReadError,
  buildExporterManifest,
  phase2StatusOf,
  readExporterManifest,
  withPhase2,
  writeExporterManifest,
  type ExporterManifest,
} from './report/exporterManifest.js';
import {
  formatDryRunSummary,
  formatPhase1Summary,
  formatPhase2Summary,
  queuedLine,
} from './report/summary.js';
import {
  NOT_YET_IMPLEMENTED_SECTIONS,
  collectDocsQueue,
  createCliLister,
  createInfoKindResolver,
  readSectionManifests,
  runTakeout,
  takeoutSectionsOf,
  walkDrive,
  type DryRunReport,
} from './takeout/index.js';
import { isInteractive } from './tui/interactive.js';
import { LOGIN_NEEDS_HEADED_MESSAGE, LOGIN_PROMPT, formatDocumentProgress } from './tui/phase2.js';
import { formatPreflight, renderPreflight } from './tui/preflight.js';
import { getSymbols } from './tui/symbols.js';
import { renderWelcome } from './tui/welcome.js';
import { writeJsonAtomic } from './util/fs.js';
import { createLogger, type Logger } from './util/logger.js';
import type { Sleep } from './util/sleep.js';
import { TOOL_VERSION } from './version.js';

export const DRY_RUN_FILE = 'dry-run.json';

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
  warn(message: string): void;
  task<T>(label: string, work: (update: (message: string) => void) => Promise<T>): Promise<T>;
  /** A long-running status line that can be paused while the user is asked something. */
  progress(label: string): Progress;
  summary(title: string, lines: readonly string[]): void;
  /** Non-interactive only: the machine-readable result on stdout. */
  json(data: unknown): void;
  confirm(message: string, yes?: string, no?: string): Promise<boolean>;
  done(message: string): void;
  fail(message: string): void;
}

interface Progress {
  update(message: string): void;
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

const interactiveUi: Ui = {
  interactive: true,
  welcome: renderWelcome,
  preflight: renderPreflight,
  warn: (message) => log.warn(message),
  async task(label, work) {
    const s = spinner();
    s.start(label);
    try {
      const result = await work((message) => s.message(message));
      s.stop(label);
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
    s.start(label);
    return {
      update(message) {
        last = message;
        if (active) s.message(message);
      },
      pause() {
        if (!active) return;
        s.stop(last);
        active = false;
      },
      resume() {
        if (active) return;
        s = spinner();
        s.start(last);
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
  async confirm(message, yes, no) {
    const answer = await confirm({
      message,
      ...(yes !== undefined ? { active: yes } : {}),
      ...(no !== undefined ? { inactive: no } : {}),
    });
    return !isCancel(answer) && answer;
  },
  done: (message) => outro(message),
  fail: (message) => cancel(message),
};

function writeErr(text: string): void {
  process.stderr.write(text.endsWith('\n') ? text : `${text}\n`);
}

function nonInteractiveUi(): Ui {
  const symbols = getSymbols();
  return {
    interactive: false,
    welcome: () => undefined,
    preflight: (report) => writeErr(formatPreflight(report, symbols).join('\n')),
    warn: (message) => writeErr(`${symbols.warn} ${message}`),
    async task(label, work) {
      writeErr(`${label}...`);
      return work(() => undefined);
    },
    progress(label) {
      writeErr(`${label}...`);
      return {
        update: (message) => writeErr(message),
        pause: () => undefined,
        resume: () => undefined,
        stop: (message) => writeErr(message),
      };
    },
    summary: (title, lines) => writeErr([`${title}:`, ...lines].join('\n')),
    json: (data) => process.stdout.write(`${JSON.stringify(data, null, 2)}\n`),
    confirm: () => Promise.resolve(true),
    done: (message) => writeErr(message),
    fail: (message) => writeErr(`proton-drive-exporter: ${message}`),
  };
}

export interface RunDeps {
  run?: RunProtonCli;
  sleep?: Sleep;
  now?: () => Date;
  /** Phase 2; stubbed in tests so no browser starts. */
  runDocsExport?: RunDocsExport;
  /** `--logout-after` profile removal; returns the removed path or null. */
  removeProfile?: () => Promise<string | null>;
}

async function preflightStage(config: ExportConfig, ui: Ui, run: RunProtonCli) {
  let report = await ui.task('Checking the official proton-drive CLI', () =>
    runPreflight(config, { run }),
  );
  ui.preflight(report);
  // Interactive only: let the user log in in another terminal, then probe again (PLAN.md 12).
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

async function dryRunStage(
  config: ExportConfig,
  ui: Ui,
  binary: string,
  run: RunProtonCli,
  deps: RunDeps,
): Promise<void> {
  const report = await ui.task(
    'Listing your Drive, one folder at a time (no downloads)',
    (update) =>
      walkDrive(config.include, createCliLister(binary, run), {
        ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
        onProgress: (calls) => update(`Listing your Drive (${calls} folders listed)`),
      }),
  );
  try {
    const file = await writeDryRunFile(config.outDir, report, (deps.now ?? (() => new Date()))());
    ui.summary('Dry run', [
      ...formatDryRunSummary(report, getSymbols(), config.verbose),
      `Written to ${file}`,
    ]);
  } catch (error) {
    ui.summary('Dry run', formatDryRunSummary(report, getSymbols(), config.verbose));
    const code = (error as NodeJS.ErrnoException).code ?? 'error';
    ui.warn(`Could not write ${DRY_RUN_FILE} into the output folder (${code}); printed only.`);
  }
  ui.json(report);
  ui.done('Dry run finished: nothing was downloaded.');
}

async function takeoutStage(
  config: ExportConfig,
  ui: Ui,
  preflight: PreflightReport,
  binary: string,
  run: RunProtonCli,
  deps: RunDeps,
): Promise<ExporterManifest | undefined> {
  const sections = takeoutSectionsOf(config.include);
  const later = NOT_YET_IMPLEMENTED_SECTIONS.filter((section) => config.include.includes(section));
  if (later.length > 0) {
    ui.warn(`${later.join(', ')}: not implemented yet (milestone M3, PLAN.md 3.1b); skipped.`);
  }
  if (sections.length === 0) {
    ui.fail('No takeout section selected (my-files, devices, photos, revisions): nothing to do.');
    throw new RunAbortedError('no takeout section selected');
  }

  ui.summary('Phase 1: files, device backups and photos', [
    `Output folder  ${config.outDir}`,
    `Sections       ${sections.join(', ')}`,
    '',
    'The official CLI downloads everything selected. This can take a long time; re-runs skip',
    'files that are already there.',
  ]);
  if (!(await ui.confirm('Start the takeout?'))) {
    ui.done('Cancelled: nothing was exported.');
    return undefined;
  }

  await mkdir(config.outDir, { recursive: true, mode: 0o700 });
  const takeout = await ui.task('Phase 1: proton-drive takeout run', (update) =>
    runTakeout(binary, config.outDir, sections, {
      run,
      onProgress: ui.interactive
        ? (chunk) => {
            const line = progressLine(chunk);
            if (line !== undefined) update(line);
          }
        : (chunk) => process.stderr.write(chunk),
    }),
  );

  const sectionManifests = await readSectionManifests(config.outDir, takeout.runManifest);
  const docsQueue = await ui.task(
    'Checking which skipped items are Docs and which are Sheets',
    () =>
      collectDocsQueue(sectionManifests.sections, {
        resolveKind: createInfoKindResolver(binary, run),
        ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
      }),
  );

  const manifest = buildExporterManifest({
    toolVersion: TOOL_VERSION,
    createdAt: (deps.now ?? (() => new Date()))(),
    cliPath: binary,
    checksum: preflight.checksum,
    version: preflight.version,
    takeout,
    sectionManifests,
    docsQueue,
  });
  const file = await writeExporterManifest(config.outDir, manifest);
  ui.summary('Phase 1 summary', [
    ...formatPhase1Summary(manifest, getSymbols(), config.verbose),
    `Manifest: ${file}`,
  ]);
  if (manifest.phase1.status !== 'completed') process.exitCode = 1;
  return manifest;
}

/** Phase 2 (PLAN.md 3.2): the queue through the web editor; updates exporter-manifest.json. */
async function docsStage(
  config: ExportConfig,
  ui: Ui,
  manifest: ExporterManifest,
  logger: Logger,
  deps: RunDeps,
): Promise<ExporterManifest> {
  const queue = manifest.phase2.queue;
  const browser = config.headless
    ? 'A headless browser will start.'
    : 'A browser window will open.';
  if (
    !(await ui.confirm(`Export ${queue.length} Docs/Sheets through the web editor? ${browser}`))
  ) {
    ui.warn('Docs and Sheets not exported; run again with --only-docs to export them later.');
    return manifest;
  }
  ui.summary('Phase 2: Docs and Sheets', [
    `Docs formats    ${config.docsFormats.join(', ')}`,
    `Sheets formats  ${config.sheetsFormats.join(', ')}`,
    `Pause           ${config.pace.minSeconds}-${config.pace.maxSeconds} s between documents`,
    `Browser profile ${config.ephemeralProfile ? 'temporary (removed at the end)' : defaultProfileDir()}`,
    '',
    'One document at a time. The browser only opens each document and clicks its Download menu;',
    'it never types. If Proton asks you to log in, do it in the browser window yourself.',
  ]);

  const progress = ui.progress('Phase 2: exporting Docs and Sheets');
  const runDocs = deps.runDocsExport ?? defaultRunDocsExport;
  let report;
  try {
    report = await runDocs(queue, config, {
      toolVersion: TOOL_VERSION,
      logger,
      ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
      ...(deps.now !== undefined ? { now: deps.now } : {}),
      onProgress: (index, total, result) =>
        progress.update(formatDocumentProgress(index, total, result)),
      onNotice: (message) => progress.update(message),
      onLoginRequired: async () => {
        if (!ui.interactive || config.headless) {
          throw new LoginRequiredError(LOGIN_NEEDS_HEADED_MESSAGE);
        }
        progress.pause();
        const loggedIn = await ui.confirm(LOGIN_PROMPT, 'Continue', 'Stop');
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
    progress.stop('Phase 2 stopped by an error', false);
    throw error;
  }
  const status = phase2StatusOf(report);
  progress.stop('Phase 2 finished', status === 'completed');

  const updated = withPhase2(manifest, status, report);
  const file = await writeExporterManifest(config.outDir, updated);
  ui.summary('Phase 2 summary', [
    ...formatPhase2Summary(report, getSymbols(), config.verbose),
    `Manifest: ${file}`,
  ]);
  if (status !== 'completed') process.exitCode = 1;
  return updated;
}

/** `--logout-after`: `proton-drive auth logout`, then delete the browser profile. */
async function logoutStage(
  config: ExportConfig,
  ui: Ui,
  binary: string | null,
  run: RunProtonCli,
  deps: RunDeps,
): Promise<void> {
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

/** Phase 2 after phase 1, unless `--skip-docs`; then the JSON result and the closing line. */
async function afterPhase1(
  config: ExportConfig,
  ui: Ui,
  manifest: ExporterManifest,
  logger: Logger,
  deps: RunDeps,
): Promise<void> {
  let final = manifest;
  const queued = manifest.phase2.queue.length;
  if (config.skipDocs) {
    if (queued > 0) ui.warn('--skip-docs: Docs and Sheets not exported; use --only-docs later.');
  } else if (queued > 0) {
    final = await docsStage(config, ui, manifest, logger, deps);
  }
  ui.json(final);
  if (final.phase2.report === null) {
    ui.done(queued > 0 ? queuedLine(queued) : 'Export finished: no Docs or Sheets to export.');
  } else {
    ui.done(
      final.phase2.status === 'completed'
        ? 'Export finished.'
        : 'Export finished with problems: see the summary and exporter-manifest.json.',
    );
  }
}

/** `--only-docs`: phase 2 from the queue in an existing exporter-manifest.json. */
async function onlyDocsStage(
  config: ExportConfig,
  ui: Ui,
  logger: Logger,
  deps: RunDeps,
): Promise<void> {
  let manifest: ExporterManifest;
  try {
    manifest = await readExporterManifest(config.outDir);
  } catch (error) {
    if (error instanceof ExporterManifestReadError) {
      ui.fail(error.message);
      throw new RunAbortedError(error.message);
    }
    throw error;
  }
  ui.summary('Docs and Sheets only', [
    `Queue read from ${path.join(config.outDir, EXPORTER_MANIFEST_FILE)}`,
    `${manifest.phase2.queue.length} Docs/Sheets queued; phase 1 is not run.`,
  ]);
  await afterPhase1(config, ui, manifest, logger, deps);
}

/**
 * Entry point: preflight, then either the dry run (list, no downloads) or phase 1 (takeout,
 * section manifests, Docs/Sheets queue, exporter-manifest.json) followed by phase 2 (Docs and
 * Sheets through the web editor). `--only-docs` skips preflight and phase 1 and reads the queue
 * from an existing exporter-manifest.json; `--skip-docs` stops after phase 1. `--logout-after`
 * runs `proton-drive auth logout` and deletes the browser profile at the very end.
 */
export async function runExport(config: ExportConfig, deps: RunDeps = {}): Promise<void> {
  const logger = createLogger({ verbose: config.verbose });
  logger.debug({ config }, 'resolved configuration');
  const ui = isInteractive({ nonInteractive: config.nonInteractive })
    ? interactiveUi
    : nonInteractiveUi();
  const run = deps.run ?? runProtonCli;

  ui.welcome();
  let binary: string | null = null;
  try {
    if (config.onlyDocs) {
      await onlyDocsStage(config, ui, logger, deps);
    } else {
      const preflight = await preflightStage(config, ui, run);
      binary = preflight.binary;
      if (config.dryRun) {
        await dryRunStage(config, ui, preflight.binary, run, deps);
      } else {
        const manifest = await takeoutStage(
          config,
          ui,
          preflight.report,
          preflight.binary,
          run,
          deps,
        );
        if (manifest !== undefined) await afterPhase1(config, ui, manifest, logger, deps);
      }
    }
  } catch (error) {
    if (!(error instanceof RunAbortedError)) throw error;
    process.exitCode = 1;
  } finally {
    if (config.logoutAfter) await logoutStage(config, ui, binary, run, deps);
  }
}
