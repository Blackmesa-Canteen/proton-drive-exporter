import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  ConfigError,
  DEFAULT_PACE,
  PACE_FLOOR_SECONDS,
  parseDocsFormats,
  parsePace,
  parseSections,
  parseSheetsFormats,
  resolveConfig,
  type ExportConfig,
} from '../../src/config.js';
import { createProgram, formatConfig } from '../../src/program.js';

describe('parsePace', () => {
  it.each([
    ['2-5', { minSeconds: 2, maxSeconds: 5 }],
    ['1-1', { minSeconds: 1, maxSeconds: 1 }],
    [' 1.5 - 3 ', { minSeconds: 1.5, maxSeconds: 3 }],
    ['10-60', { minSeconds: 10, maxSeconds: 60 }],
  ])('parses %j', (input, expected) => {
    expect(parsePace(input)).toEqual(expected);
  });

  it('enforces the 1 s floor', () => {
    expect(PACE_FLOOR_SECONDS).toBe(1);
    expect(() => parsePace('0-5')).toThrow(/minimum pause is 1 s/);
    expect(() => parsePace('0.5-2')).toThrow(ConfigError);
    expect(() => parsePace('0-0')).toThrow(ConfigError);
  });

  it('requires min <= max', () => {
    expect(() => parsePace('5-2')).toThrow(/max must be greater than or equal to min/);
  });

  it.each(['', '3', '-1-5', '2-', 'a-b', '2-5-7', '2..5', '1e3-2e3', '2 5'])(
    'rejects malformed input %j',
    (input) => {
      expect(() => parsePace(input)).toThrow(ConfigError);
    },
  );
});

describe('format and section lists', () => {
  it('parses, normalises and dedupes formats', () => {
    expect(parseDocsFormats('DOCX, md,docx')).toEqual(['docx', 'md']);
    expect(parseSheetsFormats('xlsx,csv')).toEqual(['xlsx', 'csv']);
  });

  it('rejects unknown, empty and pdf formats', () => {
    expect(() => parseDocsFormats('xlsx')).toThrow(ConfigError);
    expect(() => parseSheetsFormats('docx')).toThrow(ConfigError);
    expect(() => parseDocsFormats(' , ')).toThrow(ConfigError);
    expect(() => parseDocsFormats('pdf')).toThrow(/print dialog/);
  });

  it('parses sections', () => {
    expect(parseSections('shared-with-me')).toEqual(['shared-with-me']);
    expect(parseSections('photos,trash')).toEqual(['photos', 'trash']);
    expect(() => parseSections('albums')).toThrow(ConfigError);
  });
});

describe('resolveConfig', () => {
  it('applies the documented defaults', () => {
    expect(resolveConfig({}, '/home/user')).toEqual({
      outDir: path.resolve('/home/user', 'proton-drive-export'),
      include: ['my-files', 'devices', 'photos'],
      docsFormats: ['docx'],
      sheetsFormats: ['xlsx'],
      pace: DEFAULT_PACE,
      headless: false,
      browserChannel: 'chromium',
      logoutAfter: false,
      ephemeralProfile: false,
      dryRun: false,
      verify: false,
      uids: [],
      onlyDocs: false,
      skipDocs: false,
      nonInteractive: false,
      allowUnverifiedCli: false,
      screenshots: true,
      verbose: false,
    } satisfies ExportConfig);
    expect(DEFAULT_PACE).toEqual({ minSeconds: 2, maxSeconds: 5 });
  });

  it('rejects a pace below the floor even when bypassing the flag parser', () => {
    expect(() => resolveConfig({ pace: { minSeconds: 0, maxSeconds: 1 } })).toThrow(ConfigError);
  });
});

async function parseArgs(args: string[]): Promise<ExportConfig> {
  const onRun = vi.fn((_config: ExportConfig) => Promise.resolve());
  const program = createProgram(onRun)
    .exitOverride()
    .configureOutput({ writeErr: () => undefined, writeOut: () => undefined });
  await program.parseAsync(args, { from: 'user' });
  expect(onRun).toHaveBeenCalledTimes(1);
  const config = onRun.mock.calls[0]?.[0];
  if (config === undefined) throw new Error('onRun was not called with a config');
  return config;
}

describe('command line', () => {
  it('uses defaults with no flags', async () => {
    const config = await parseArgs([]);
    expect(config).toMatchObject({
      include: ['my-files', 'devices', 'photos'],
      docsFormats: ['docx'],
      sheetsFormats: ['xlsx'],
      pace: { minSeconds: 2, maxSeconds: 5 },
      headless: false,
      screenshots: true,
    });
    expect(config.cliPath).toBeUndefined();
  });

  it('maps every flag', async () => {
    const config = await parseArgs([
      '--out',
      '/tmp/export',
      '--include',
      'my-files',
      '--include',
      'shared-with-me,trash',
      '--docs-formats',
      'docx,odt',
      '--sheets-formats',
      'csv',
      '--pace',
      '3-8',
      '--headless',
      '--browser-channel',
      'chrome',
      '--logout-after',
      '--ephemeral-profile',
      '--dry-run',
      '--max-depth',
      '2',
      '--skip-docs',
      '--non-interactive',
      '--cli-path',
      '/opt/proton-drive',
      '--allow-unverified-cli',
      '--no-screenshots',
      '--verbose',
    ]);
    expect(config).toEqual({
      outDir: '/tmp/export',
      include: ['my-files', 'shared-with-me', 'trash'],
      docsFormats: ['docx', 'odt'],
      sheetsFormats: ['csv'],
      pace: { minSeconds: 3, maxSeconds: 8 },
      headless: true,
      browserChannel: 'chrome',
      logoutAfter: true,
      ephemeralProfile: true,
      dryRun: true,
      maxDepth: 2,
      verify: false,
      uids: [],
      onlyDocs: false,
      skipDocs: true,
      nonInteractive: true,
      cliPath: '/opt/proton-drive',
      allowUnverifiedCli: true,
      screenshots: false,
      verbose: true,
    } satisfies ExportConfig);
  });

  it('maps --only-docs', async () => {
    const config = await parseArgs(['--only-docs']);
    expect(config).toMatchObject({ onlyDocs: true, skipDocs: false, dryRun: false });
  });

  it('maps the phase 2 test helpers --limit and --uid (repeatable, deduped)', async () => {
    const config = await parseArgs([
      '--only-docs',
      '--limit',
      '1',
      '--uid',
      'vol~link1',
      '--uid',
      ' vol~link2 ',
      '--uid',
      'vol~link1',
    ]);
    expect(config).toMatchObject({ onlyDocs: true, limit: 1, uids: ['vol~link1', 'vol~link2'] });
  });

  it('maps --verify', async () => {
    expect(await parseArgs(['--verify', '--out', '/tmp/x'])).toMatchObject({
      verify: true,
      outDir: '/tmp/x',
    });
  });

  it.each([
    [['--pace', '0-2']],
    [['--only-docs', '--skip-docs']],
    [['--only-docs', '--dry-run']],
    [['--pace', '5-2']],
    [['--include', 'albums']],
    [['--docs-formats', 'pdf']],
    [['--browser-channel', 'firefox']],
    [['--unknown-flag']],
    [['--max-depth', '1']],
    [['--dry-run', '--max-depth', '-1']],
    [['--dry-run', '--max-depth', 'two']],
    [['--limit', '0']],
    [['--limit', '1.5']],
    [['--uid', 'not-a-uid']],
    [['--uid', 'a~b~c']],
    [['--dry-run', '--limit', '1']],
    [['--skip-docs', '--uid', 'v~l']],
    [['--verify', '--dry-run']],
    [['--verify', '--only-docs']],
    [['--verify', '--logout-after']],
    [['--verify', '--limit', '2']],
  ])('rejects %j', async (args) => {
    await expect(parseArgs(args)).rejects.toThrow();
  });
});

describe('formatConfig', () => {
  it('renders one aligned line per setting', () => {
    const text = formatConfig(resolveConfig({}, '/home/user'));
    expect(text.split('\n')).toContain('pace                2-5 s');
    expect(text.split('\n')).toContain('include             my-files, devices, photos');
  });
});
