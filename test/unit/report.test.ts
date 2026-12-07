import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { RunManifestSchema } from '../../src/protonCli/manifest.js';
import {
  EXPORTER_MANIFEST_FILE,
  buildExporterManifest,
  formatBytes,
  formatPhase1Summary,
  writeExporterManifest,
} from '../../src/report/index.js';
import { collectDocsQueue, readSectionManifests } from '../../src/takeout/index.js';
import { ASCII_SYMBOLS } from '../../src/tui/symbols.js';

const FIXTURE_OUT = fileURLToPath(new URL('../fixtures/takeout', import.meta.url));
const RUN_MANIFEST = RunManifestSchema.parse(
  JSON.parse(readFileSync(path.join(FIXTURE_OUT, 'manifest.json'), 'utf8')),
);

async function fixtureManifest(exitCode: number | null = 0) {
  const sectionManifests = await readSectionManifests(FIXTURE_OUT, RUN_MANIFEST);
  const docsQueue = await collectDocsQueue(sectionManifests.sections, {
    resolveKind: (target) =>
      Promise.resolve(target.remotePath.endsWith('Budget 2026') ? 'sheet' : 'doc'),
    sleep: () => Promise.resolve(),
  });
  return buildExporterManifest({
    toolVersion: '0.0.0-test',
    createdAt: new Date('2026-12-08T10:00:00.000Z'),
    cliPath: '/home/user/.local/bin/proton-drive',
    checksum: { verified: true, sha512: 'f'.repeat(128), version: '0.9.0', target: 'linux-x64' },
    version: {
      cliVersion: '0.9.0',
      sdkVersion: '0.25.0',
      raw: { cliVersion: '0.9.0', sdkVersion: '0.25.0' },
    },
    takeout: { runManifest: RUN_MANIFEST, exitCode },
    sectionManifests,
    docsQueue,
  });
}

let tmp: string | undefined;
afterEach(async () => {
  if (tmp !== undefined) await rm(tmp, { recursive: true, force: true });
  tmp = undefined;
});

describe('exporter manifest', () => {
  it('matches the snapshot', async () => {
    expect(await fixtureManifest()).toMatchSnapshot();
  });

  it('is completed-with-errors when takeout reported errors or failed', async () => {
    // The my-files fixture has one error entry.
    expect((await fixtureManifest()).phase1.status).toBe('completed-with-errors');
    expect((await fixtureManifest(1)).phase1.takeoutExitCode).toBe(1);
  });

  it('is written atomically as pretty JSON with mode 0600', async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'pde-report-'));
    const manifest = await fixtureManifest();
    const file = await writeExporterManifest(tmp, manifest);
    expect(file).toBe(path.join(tmp, EXPORTER_MANIFEST_FILE));
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(manifest);
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it('summarises phase 1 and the pending phase 2', async () => {
    const lines = formatPhase1Summary(await fixtureManifest(), ASCII_SYMBOLS);
    expect(lines).toEqual([
      'my-files: 2 exported, 2 Docs/Sheets queued, 1 skipped, 1 errors',
      'devices: 1 exported, 1 Docs/Sheets queued, 0 skipped, 0 errors',
      'photos: 1 exported, 0 Docs/Sheets queued, 0 skipped, 0 errors',
      '',
      'Phase 1 [x] completed with errors',
      'Docs: 2, Sheets: 1, kind unknown: 0',
      '',
      '3 Docs/Sheets queued; Docs/Sheets export arrives in the next milestone.',
    ]);
  });
});

describe('formatBytes', () => {
  it.each([
    [0, '0 B'],
    [1023, '1023 B'],
    [1536, '1.5 KiB'],
    [5 * 1024 ** 3, '5.0 GiB'],
  ])('%d -> %s', (bytes, text) => {
    expect(formatBytes(bytes)).toBe(text);
  });
});
