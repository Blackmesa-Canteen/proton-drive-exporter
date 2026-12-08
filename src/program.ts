import { Command, InvalidArgumentError, Option } from 'commander';

import {
  BROWSER_CHANNELS,
  ConfigError,
  DOCS_FORMATS,
  SECTIONS,
  SHEETS_FORMATS,
  parseDocsFormats,
  parseDownloadTimeout,
  parseEditorTimeout,
  parseLimit,
  parseMaxDepth,
  parsePace,
  parsePhase1Retries,
  parseScopePath,
  parseSections,
  parseSheetsFormats,
  parseUid,
  resolveConfig,
  type ExportConfig,
  type RawCliOptions,
  type Section,
} from './config.js';
import { runExport } from './run.js';
import { TOOL_VERSION } from './version.js';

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

function collectUids(value: string, previous: string[] = []): string[] {
  return [...previous, asArgParser(parseUid)(value)];
}

function collectPaths(value: string, previous: string[] = []): string[] {
  return [...previous, asArgParser(parseScopePath)(value)];
}

function collectSections(value: string, previous: Section[] = []): Section[] {
  return [...previous, ...asArgParser(parseSections)(value)];
}

export type RunHandler = (config: ExportConfig) => Promise<void>;

/** Builds the commander program. `onRun` receives the validated configuration. */
export function createProgram(onRun: RunHandler = runExport): Command {
  const program = new Command();
  program
    .name('proton-drive-exporter')
    .description(
      'Read-only, offline export of a Proton Drive account, including Proton Docs and Sheets.',
    )
    .version(TOOL_VERSION)
    .option('--out <dir>', 'output folder (default: ./proton-drive-export)')
    .option(
      '--include <section>',
      `section to export, repeatable: ${SECTIONS.join(', ')} (default: my-files, devices, photos)`,
      collectSections,
    )
    .option(
      '--path <remote>',
      'limit the run to this Drive folder (or file), repeatable, e.g. /my-files/Taxes, ' +
        '/devices/<device>/<folder>, /shared-with-me/<item>; --include is then ignored except trash',
      collectPaths,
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
    .option(
      '--logout-after',
      'at the end, run `proton-drive auth logout` and delete the browser profile',
    )
    .option('--ephemeral-profile', 'use a temporary browser profile (log in every run)')
    .option(
      '--dry-run',
      'list files, Docs and Sheets without downloading anything or opening a browser',
    )
    .option(
      '--max-depth <n>',
      'dry run: list folders only down to this depth below each root (default: unlimited)',
      asArgParser(parseMaxDepth),
    )
    .option(
      '--only-docs',
      'skip phase 1; export the Docs and Sheets queued in <out>/exporter-manifest.json ' +
        '(or, if there is none, in <out>/dry-run.json)',
    )
    .option(
      '--limit <n>',
      'phase 2: export only the first n queued Docs/Sheets (for a first small test)',
      asArgParser(parseLimit),
    )
    .option(
      '--uid <uid>',
      'phase 2: export only the queued Doc/Sheet with this uid, repeatable',
      collectUids,
    )
    .option(
      '--verify',
      'check an existing export on disk (no network): SHA-1 of files against the digest declared ' +
        'to Proton where recorded, SHA-256 of Docs/Sheets against their sidecars, presence of the rest',
    )
    .option('--verify-after', 'run the same check at the end of an export run, without asking')
    .option(
      '--fetch-digests',
      'with --verify or --verify-after: first fetch the declared SHA-1 of takeout files from ' +
        'Proton (one read-only filesystem info per file, about 0.7 s each) and cache it',
    )
    .option('--skip-docs', 'phase 1 only: do not export Docs and Sheets (no browser)')
    .option(
      '--phase1-retries <n>',
      'phase 1: re-run a failed takeout or folder download up to n times, after 30 s, 2 min, ' +
        '5 min (it resumes; default: 3, 0 turns retries off)',
      asArgParser(parsePhase1Retries),
    )
    .option(
      '--editor-timeout <seconds>',
      'phase 2: how long a document may take to open in the editor (default: 120, minimum 30)',
      asArgParser(parseEditorTimeout),
    )
    .option(
      '--download-timeout <seconds>',
      'phase 2: how long the editor may take to produce the download (default: 120, minimum 30)',
      asArgParser(parseDownloadTimeout),
    )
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
  if (Array.isArray(value)) return value.length > 0 ? value.join(', ') : '-';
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
