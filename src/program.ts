import { createRequire } from 'node:module';

import { note, outro } from '@clack/prompts';
import { Command, InvalidArgumentError, Option } from 'commander';

import {
  BROWSER_CHANNELS,
  ConfigError,
  DOCS_FORMATS,
  SECTIONS,
  SHEETS_FORMATS,
  parseDocsFormats,
  parsePace,
  parseSections,
  parseSheetsFormats,
  resolveConfig,
  type ExportConfig,
  type RawCliOptions,
  type Section,
} from './config.js';
import { isInteractive } from './tui/interactive.js';
import { PLACEHOLDER_PREFLIGHT, formatPreflight, renderPreflight } from './tui/preflight.js';
import { getSymbols } from './tui/symbols.js';
import { renderWelcome } from './tui/welcome.js';
import { createLogger } from './util/logger.js';

const require = createRequire(import.meta.url);
const { version } = require('../package.json') as { version: string };

/** Wraps a pure parser so commander reports its errors as invalid-argument errors. */
function asArgParser<T>(parse: (value: string) => T): (value: string) => T {
  return (value) => {
    try {
      return parse(value);
    } catch (error) {
      if (error instanceof ConfigError) throw new InvalidArgumentError(error.message);
      throw error;
    }
  };
}

function collectSections(value: string, previous: Section[] = []): Section[] {
  return [...previous, ...asArgParser(parseSections)(value)];
}

export type RunHandler = (config: ExportConfig) => Promise<void>;

/** Builds the commander program. `onRun` receives the validated configuration. */
export function createProgram(onRun: RunHandler = runScaffold): Command {
  const program = new Command();
  program
    .name('proton-drive-exporter')
    .description(
      'Read-only, offline export of a Proton Drive account, including Proton Docs and Sheets.',
    )
    .version(version)
    .option('--out <dir>', 'output folder (default: ./proton-drive-export)')
    .option(
      '--include <section>',
      `section to export, repeatable: ${SECTIONS.join(', ')} (default: my-files, devices, photos)`,
      collectSections,
    )
    .option(
      '--docs-formats <list>',
      `comma-separated Docs formats: ${DOCS_FORMATS.join(', ')} (default: docx)`,
      asArgParser(parseDocsFormats),
    )
    .option(
      '--sheets-formats <list>',
      `comma-separated Sheets formats: ${SHEETS_FORMATS.join(', ')} (default: xlsx)`,
      asArgParser(parseSheetsFormats),
    )
    .option(
      '--pace <min>-<max>',
      'random pause between documents in seconds, minimum 1 (default: 2-5)',
      asArgParser(parsePace),
    )
    .option('--headless', 'run the browser without a window (default: headed)')
    .addOption(
      new Option('--browser-channel <channel>', 'browser to drive (default: chromium)').choices(
        BROWSER_CHANNELS,
      ),
    )
    .option('--logout-after', 'run `proton-drive auth logout` and delete the browser profile')
    .option('--ephemeral-profile', 'use a temporary browser profile (log in every run)')
    .option('--dry-run', 'list what would be exported without opening a browser')
    .option('--non-interactive', 'never prompt; every answer must come from flags')
    .option('--cli-path <path>', 'path to the official proton-drive binary (default: PATH)')
    .option('--allow-unverified-cli', 'run a proton-drive binary whose checksum is not pinned')
    .option('--no-screenshots', 'do not save error screenshots (they may contain document text)')
    .option('--verbose', 'debug logging (includes document names, IDs and local paths)')
    .action(async (_options: unknown, command: Command) => {
      const raw = command.opts<RawCliOptions>();
      let config: ExportConfig;
      try {
        config = resolveConfig(raw);
      } catch (error) {
        if (error instanceof ConfigError) command.error(error.message);
        throw error;
      }
      await onRun(config);
    });
  return program;
}

function formatValue(value: ExportConfig[keyof ExportConfig]): string {
  if (Array.isArray(value)) return value.join(', ');
  if (typeof value === 'object') return `${value.minSeconds}-${value.maxSeconds} s`;
  return String(value);
}

/** One `key  value` line per setting, for the TUI. */
export function formatConfig(config: ExportConfig): string {
  const entries = Object.entries(config).map(
    ([key, value]: [string, ExportConfig[keyof ExportConfig]]) =>
      [key, formatValue(value)] as const,
  );
  const width = Math.max(...entries.map(([key]) => key.length));
  return entries.map(([key, value]) => `${key.padEnd(width)}  ${value}`).join('\n');
}

/** M0 behaviour: show the TUI skeleton and the resolved configuration. Exports nothing. */
export function runScaffold(config: ExportConfig): Promise<void> {
  const logger = createLogger({ verbose: config.verbose });
  logger.debug({ config }, 'resolved configuration');

  if (isInteractive({ nonInteractive: config.nonInteractive })) {
    renderWelcome();
    renderPreflight(PLACEHOLDER_PREFLIGHT, true);
    note(formatConfig(config), 'Resolved configuration');
    outro('Pre-alpha scaffold: nothing was exported.');
  } else {
    process.stderr.write(`${formatPreflight(PLACEHOLDER_PREFLIGHT, getSymbols()).join('\n')}\n`);
    process.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
    process.stderr.write('Pre-alpha scaffold: nothing was exported.\n');
  }
  return Promise.resolve();
}
