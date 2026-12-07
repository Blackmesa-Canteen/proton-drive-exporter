import { mkdir } from 'node:fs/promises';
import path from 'node:path';

import { cancel, confirm, isCancel, log, note, outro, spinner } from '@clack/prompts';

import type { ExportConfig } from './config.js';
import {
  NotLoggedInError,
  recheckLogin,
  runPreflight,
  type PreflightReport,
  type RunProtonCli,
} from './preflight/index.js';
import { runProtonCli } from './protonCli/spawn.js';
import {
  buildExporterManifest,
  writeExporterManifest,
  type ExporterManifest,
} from './report/exporterManifest.js';
import { formatDryRunSummary, formatPhase1Summary, queuedLine } from './report/summary.js';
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
import { formatPreflight, renderPreflight } from './tui/preflight.js';
import { getSymbols } from './tui/symbols.js';
import { renderWelcome } from './tui/welcome.js';
import { writeJsonAtomic } from './util/fs.js';
import { createLogger } from './util/logger.js';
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
  summary(title: string, lines: readonly string[]): void;
  /** Non-interactive only: the machine-readable result on stdout. */
  json(data: unknown): void;
  confirm(message: string, yes?: string, no?: string): Promise<boolean>;
  done(message: string): void;
  fail(message: string): void;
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
  ui.summary('Summary', [
    ...formatPhase1Summary(manifest, getSymbols(), config.verbose),
    `Manifest: ${file}`,
  ]);
  ui.json(manifest);
  if (manifest.phase1.status !== 'completed') process.exitCode = 1;
  ui.done(queuedLine(manifest.phase2.queued));
  return manifest;
}

/**
 * M1 entry point: preflight, then either the dry run (list, no downloads) or phase 1 (takeout,
 * section manifests, Docs/Sheets queue, exporter-manifest.json). Phase 2 is not implemented yet.
 */
export async function runExport(config: ExportConfig, deps: RunDeps = {}): Promise<void> {
  const logger = createLogger({ verbose: config.verbose });
  logger.debug({ config }, 'resolved configuration');
  const ui = isInteractive({ nonInteractive: config.nonInteractive })
    ? interactiveUi
    : nonInteractiveUi();
  const run = deps.run ?? runProtonCli;

  ui.welcome();
  try {
    const { report, binary } = await preflightStage(config, ui, run);
    if (config.dryRun) {
      await dryRunStage(config, ui, binary, run, deps);
    } else {
      await takeoutStage(config, ui, report, binary, run, deps);
    }
  } catch (error) {
    if (error instanceof RunAbortedError) {
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}
