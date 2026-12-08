import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  ConfigError,
  DEFAULT_PACE,
  PACE_FLOOR_SECONDS,
  dedupeScopePaths,
  ignoredIncludes,
  parseDocsFormats,
  parseDownloadTimeout,
  parseEditorTimeout,
  parsePace,
  parsePhase1Retries,
  parseScopePath,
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
      includeExplicit: false,
      docsFormats: ['docx'],
      sheetsFormats: ['xlsx'],
      pace: DEFAULT_PACE,
      headless: false,
      browserChannel: 'chromium',
      logoutAfter: false,
      ephemeralProfile: false,
      dryRun: false,
      verify: false,
      verifyAfter: false,
      fetchDigests: false,
      paths: [],
      uids: [],
      onlyDocs: false,
      skipDocs: false,
      nonInteractive: false,
      allowUnverifiedCli: false,
      screenshots: true,
      verbose: false,
      phase1Retries: 3,
      editorTimeoutSeconds: 120,
      downloadTimeoutSeconds: 120,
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
      '--path',
      '/my-files/Taxes/',
      '--path',
      '/devices/Laptop//Documents',
      '--path',
      '/my-files/Taxes/2025',
      '--skip-docs',
      '--non-interactive',
      '--cli-path',
      '/opt/proton-drive',
      '--allow-unverified-cli',
      '--no-screenshots',
      '--verbose',
      '--phase1-retries',
      '0',
      '--editor-timeout',
      '600',
      '--download-timeout',
      '30',
    ]);
    expect(config).toEqual({
      outDir: '/tmp/export',
      include: ['my-files', 'shared-with-me', 'trash'],
      includeExplicit: true,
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
      verifyAfter: false,
      fetchDigests: false,
      paths: ['/my-files/Taxes', '/devices/Laptop/Documents'],
      uids: [],
      onlyDocs: false,
      skipDocs: true,
      nonInteractive: true,
      cliPath: '/opt/proton-drive',
      allowUnverifiedCli: true,
      screenshots: false,
      verbose: true,
      phase1Retries: 0,
      editorTimeoutSeconds: 600,
      downloadTimeoutSeconds: 30,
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

  it('maps --verify-after and --fetch-digests', async () => {
    expect(await parseArgs(['--verify', '--fetch-digests'])).toMatchObject({
      verify: true,
      fetchDigests: true,
      verifyAfter: false,
    });
    expect(await parseArgs(['--verify-after', '--fetch-digests'])).toMatchObject({
      verify: false,
      verifyAfter: true,
      fetchDigests: true,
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
    [['--fetch-digests']],
    [['--verify-after', '--verify']],
    [['--verify-after', '--dry-run']],
    [['--path', 'my-files/Taxes']],
    [['--path', '/photos/2024']],
    [['--path', '/my-files']],
    [['--path', '/my-files/../devices/x']],
  ])('rejects %j', async (args) => {
    await expect(parseArgs(args)).rejects.toThrow();
  });
});

describe('--path', () => {
  it.each([
    ['/my-files/Taxes', '/my-files/Taxes'],
    ['/my-files/Taxes/', '/my-files/Taxes'],
    ['//my-files//Taxes///2025//', '/my-files/Taxes/2025'],
    ['/devices/Laptop/Documents', '/devices/Laptop/Documents'],
    ['/shared-with-me/Team plan', '/shared-with-me/Team plan'],
    ['/my-files/A\\/B testing', '/my-files/A\\/B testing'],
    [
      '/my-files/abcdefghijklmnopqrstuv~abcdefghijklmnopqrstuv',
      '/my-files/abcdefghijklmnopqrstuv~abcdefghijklmnopqrstuv',
    ],
    ['/my-files/Ünïcode ✓/[2024]', '/my-files/Ünïcode ✓/[2024]'],
  ])('accepts %j as %j', (input, expected) => {
    expect(parseScopePath(input)).toBe(expected);
    // Normalising is idempotent (commander and resolveConfig both parse).
    expect(parseScopePath(expected)).toBe(expected);
  });

  it.each([
    ['my-files/Taxes', /absolute Drive path/],
    ['', /absolute Drive path/],
    ['/', /must start with \/my-files\//],
    ['/photos/2024', /must start with/],
    ['/trash/x', /must start with/],
    ['/shared-by-me/x', /must start with/],
    ['/My-Files/x', /must start with/],
    ['/my-files', /whole \/my-files section/],
    ['/devices/', /whole \/devices section/],
    ['/my-files/../devices/x', /"\." and "\.\." are not allowed/],
    ['/my-files/./x', /not allowed/],
    ['/my-files/a/..', /not allowed/],
    ['/my-files/a\\', /backslash/],
    ['/my-files/a\nb', /control character/],
    ['/my-files/a\u0000b', /control character/],
    ['/my-files/a\u007fb', /control character/],
  ])('rejects %j', (input, message) => {
    expect(() => parseScopePath(input)).toThrow(ConfigError);
    expect(() => parseScopePath(input)).toThrow(message);
  });

  it('never echoes a control character in the error', () => {
    expect(() => parseScopePath('/my-files/a\rb')).toThrow(
      'invalid --path: it contains a control character',
    );
  });

  it('dedupes paths and drops paths inside another given path, keeping the order', () => {
    expect(
      dedupeScopePaths([
        '/my-files/B',
        '/my-files/A/x',
        '/my-files/A',
        '/my-files/B',
        '/my-files/AB',
        '/devices/L/A',
      ]),
    ).toEqual(['/my-files/B', '/my-files/A', '/my-files/AB', '/devices/L/A']);
    // An escaped slash is part of a name, not a separator.
    expect(dedupeScopePaths(['/my-files/A\\/B', '/my-files/A'])).toEqual([
      '/my-files/A\\/B',
      '/my-files/A',
    ]);
  });

  it('resolveConfig: --path is validated, normalised and deduped', () => {
    expect(resolveConfig({ path: ['/my-files/A/', '/my-files/A/b'] }, '/x').paths).toEqual([
      '/my-files/A',
    ]);
    expect(() => resolveConfig({ path: ['/photos/x'] }, '/x')).toThrow(ConfigError);
    expect(resolveConfig({}, '/x').paths).toEqual([]);
  });

  it('works with --dry-run, --only-docs, --skip-docs, --limit, --uid and --verify', async () => {
    const p = ['--path', '/my-files/A'];
    expect(await parseArgs([...p, '--dry-run', '--max-depth', '1'])).toMatchObject({
      dryRun: true,
      maxDepth: 1,
      paths: ['/my-files/A'],
    });
    expect(await parseArgs([...p, '--only-docs', '--limit', '1', '--uid', 'v~l'])).toMatchObject({
      onlyDocs: true,
      paths: ['/my-files/A'],
    });
    expect(await parseArgs([...p, '--skip-docs'])).toMatchObject({ skipDocs: true });
    expect(await parseArgs([...p, '--verify'])).toMatchObject({ verify: true });
  });

  it('ignoredIncludes: explicit sections other than trash, only with --path', () => {
    const cfg = (raw: Parameters<typeof resolveConfig>[0]) => resolveConfig(raw, '/x');
    expect(ignoredIncludes(cfg({ path: ['/my-files/A'] }))).toEqual([]);
    expect(ignoredIncludes(cfg({ path: ['/my-files/A'], include: ['trash'] }))).toEqual([]);
    expect(
      ignoredIncludes(cfg({ path: ['/my-files/A'], include: ['my-files', 'devices', 'photos'] })),
    ).toEqual(['my-files', 'devices', 'photos']);
    expect(
      ignoredIncludes(cfg({ path: ['/my-files/A'], include: ['shared-with-me', 'trash'] })),
    ).toEqual(['shared-with-me']);
    expect(ignoredIncludes(cfg({ include: ['shared-with-me'] }))).toEqual([]);
  });
});

describe('resilience settings', () => {
  it('--phase1-retries: whole numbers from 0 to 10', () => {
    expect(parsePhase1Retries('0')).toBe(0);
    expect(parsePhase1Retries(' 3 ')).toBe(3);
    expect(parsePhase1Retries('10')).toBe(10);
    for (const bad of ['11', '-1', '1.5', 'abc', '']) {
      expect(() => parsePhase1Retries(bad)).toThrow(ConfigError);
    }
  });

  it('--editor-timeout and --download-timeout: whole seconds, floor 30, at most 3600', () => {
    expect(parseEditorTimeout('30')).toBe(30);
    expect(parseEditorTimeout('900')).toBe(900);
    expect(parseDownloadTimeout('3600')).toBe(3600);
    for (const bad of ['29', '0', '3601', '45.5', 'ten', '']) {
      expect(() => parseEditorTimeout(bad)).toThrow(ConfigError);
      expect(() => parseDownloadTimeout(bad)).toThrow(/--download-timeout/);
    }
  });

  it('the schema enforces the floors even when the flag parsers are bypassed', () => {
    expect(() => resolveConfig({ editorTimeout: 5 })).toThrow(ConfigError);
    expect(() => resolveConfig({ downloadTimeout: 29 })).toThrow(ConfigError);
    expect(() => resolveConfig({ phase1Retries: 11 })).toThrow(ConfigError);
    expect(resolveConfig({ phase1Retries: 0, editorTimeout: 30 }, '/x')).toMatchObject({
      phase1Retries: 0,
      editorTimeoutSeconds: 30,
      downloadTimeoutSeconds: 120,
    });
  });

  it('the flags reject values below the floor on the command line', async () => {
    await expect(parseArgs(['--editor-timeout', '10'])).rejects.toThrow();
    await expect(parseArgs(['--phase1-retries', 'x'])).rejects.toThrow();
  });
});

describe('formatConfig', () => {
  it('renders one aligned line per setting', () => {
    const text = formatConfig(resolveConfig({}, '/home/user'));
    // The longest key (downloadTimeoutSeconds, 22 characters) sets the column width.
    expect(text.split('\n')).toContain(`${'pace'.padEnd(22)}  2-5 s`);
    expect(text.split('\n')).toContain(`${'include'.padEnd(22)}  my-files, devices, photos`);
  });
});
