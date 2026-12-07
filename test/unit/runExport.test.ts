import { readFileSync } from 'node:fs';
import { chmod, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveConfig, type ExportConfig } from '../../src/config.js';
import {
  LoginRequiredError,
  type DocsExportDeps,
  type Phase2Report,
  type RunDocsExport,
} from '../../src/docsExport/index.js';
import type { RunProtonCli } from '../../src/preflight/probes.js';
import type { ExporterManifest } from '../../src/report/exporterManifest.js';
import type { QueuedDocument } from '../../src/takeout/docsQueue.js';
import { runExport } from '../../src/run.js';

const FIXTURES = fileURLToPath(new URL('../fixtures', import.meta.url));

let tmp: string;
let binary: string;
let stdout: string[];
let stderr: string[];

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'pde-run-'));
  binary = path.join(tmp, 'proton-drive');
  await writeFile(binary, '#!/bin/sh\nexit 0\n');
  await chmod(binary, 0o755);
  stdout = [];
  stderr = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  process.exitCode = undefined;
});

afterEach(async () => {
  process.exitCode = undefined;
  await rm(tmp, { recursive: true, force: true });
});

function config(extra: Record<string, unknown> = {}) {
  return resolveConfig(
    {
      out: path.join(tmp, 'out'),
      cliPath: binary,
      // The fake binary is not pinned in cli-checksums.json.
      allowUnverifiedCli: true,
      nonInteractive: true,
      ...extra,
    },
    tmp,
  );
}

/** Fake official CLI: answers the allowlisted commands from fixtures. */
function fakeCli(): RunProtonCli & { calls: string[] } {
  const calls: string[] = [];
  const tree = JSON.parse(
    readFileSync(path.join(FIXTURES, 'dry-run', 'tree.json'), 'utf8'),
  ) as Record<string, unknown[]>;
  const run: RunProtonCli = async (_binary, argv, opts) => {
    calls.push(argv.slice(0, 3).join(' '));
    const ok = (out: string) => ({ code: 0, signal: null, stdout: out });
    const [group, command, target] = argv;
    if (group === 'version') return ok('{"cliVersion":"0.9.0","sdkVersion":"0.25.0"}');
    if (group === 'filesystem' && command === 'list' && target === '/') {
      return ok('[\n{"name":"/my-files"}\n]\n');
    }
    if (group === 'filesystem' && command === 'list' && target !== undefined) {
      const children = tree[target] ?? [];
      return ok(`[\n${children.map((c) => JSON.stringify(c)).join(',\n')}\n]\n`);
    }
    if (group === 'filesystem' && command === 'info') {
      return ok('{"mediaType":"application/vnd.proton.doc"}');
    }
    if (group === 'auth' && command === 'logout') return ok('');
    if (group === 'takeout' && command === 'run' && target !== undefined) {
      opts?.onStderr?.('Downloading...\n');
      await cp(path.join(FIXTURES, 'takeout'), target, { recursive: true });
      return ok(await readFile(path.join(FIXTURES, 'takeout', 'manifest.json'), 'utf8'));
    }
    throw new Error(`unexpected command ${argv.join(' ')}`);
  };
  return Object.assign(run, { calls });
}

function report(extra: Partial<Phase2Report> = {}): Phase2Report {
  return {
    startedAt: '2026-12-08T10:00:00.000Z',
    finishedAt: '2026-12-08T10:01:00.000Z',
    total: 3,
    exported: [],
    skipped: [],
    failed: [],
    aborted: null,
    notAttempted: 0,
    blockedRequests: 0,
    ...extra,
  };
}

/** Phase 2 stub: records its arguments, never starts a browser. */
function stubDocs(
  result: Phase2Report | ((deps: DocsExportDeps) => Promise<Phase2Report>) = report(),
): RunDocsExport & { calls: { queue: readonly QueuedDocument[]; config: ExportConfig }[] } {
  const calls: { queue: readonly QueuedDocument[]; config: ExportConfig }[] = [];
  const fn: RunDocsExport = (queue, cfg, deps) => {
    calls.push({ queue, config: cfg });
    return typeof result === 'function' ? result(deps) : Promise.resolve(result);
  };
  return Object.assign(fn, { calls });
}

async function readManifest(): Promise<ExporterManifest> {
  return JSON.parse(
    await readFile(path.join(tmp, 'out', 'exporter-manifest.json'), 'utf8'),
  ) as ExporterManifest;
}

describe('runExport (non-interactive, fake CLI)', () => {
  it('dry run: lists without downloading, writes dry-run.json, prints JSON on stdout', async () => {
    const run = fakeCli();
    await runExport(config({ dryRun: true }), { run, sleep: () => Promise.resolve() });

    expect(run.calls.some((c) => c.startsWith('takeout'))).toBe(false);
    expect(run.calls.filter((c) => c.startsWith('filesystem list')).length).toBe(7);
    const report = JSON.parse(stdout.join('')) as { totals: { docs: number; sheets: number } };
    expect(report.totals).toMatchObject({ docs: 2, sheets: 1 });
    const written = JSON.parse(await readFile(path.join(tmp, 'out', 'dry-run.json'), 'utf8')) as {
      queue: unknown[];
    };
    expect(written.queue).toHaveLength(3);
    expect(stderr.join('')).toContain('Dry run: nothing was downloaded.');
    expect(process.exitCode).toBeUndefined();
  });

  it('phase 1 with --skip-docs: takeout, manifests, queue, no phase 2', async () => {
    const run = fakeCli();
    const docs = stubDocs();
    await runExport(
      config({ include: ['my-files', 'devices', 'photos', 'trash'], skipDocs: true }),
      {
        run,
        sleep: () => Promise.resolve(),
        runDocsExport: docs,
      },
    );
    expect(docs.calls).toHaveLength(0);

    expect(run.calls).toContain(`takeout run ${path.join(tmp, 'out')}`);
    const manifest = JSON.parse(
      await readFile(path.join(tmp, 'out', 'exporter-manifest.json'), 'utf8'),
    ) as ExporterManifest;
    expect(manifest.phase2).toMatchObject({ queued: 3, docs: 3, status: 'pending', report: null });
    expect(JSON.parse(stdout.join(''))).toEqual(manifest);
    const text = stderr.join('');
    expect(text).toContain('Downloading...');
    expect(text).toContain('trash: not implemented yet');
    expect(text).toContain('--skip-docs: Docs and Sheets not exported; use --only-docs later.');
    expect(text).toContain('3 Docs/Sheets queued for export through the web editor.');
    // The fixture contains one takeout error.
    expect(process.exitCode).toBe(1);
  });

  it('stops after preflight when not logged in, with the login command', async () => {
    const run: RunProtonCli = (_binary, argv) =>
      Promise.resolve(
        argv[0] === 'version'
          ? { code: 0, signal: null, stdout: '{"cliVersion":"0.9.0"}' }
          : { code: 1, signal: null, stdout: 'Error: not logged in\n' },
      );
    await runExport(config(), { run });
    expect(stderr.join('')).toContain('proton-drive auth login');
    expect(stdout.join('')).toBe('');
    expect(process.exitCode).toBe(1);
  });

  it('phase 1 then phase 2: the report is merged into exporter-manifest.json', async () => {
    const run = fakeCli();
    const exported = {
      uid: 'fakeVolume0001==~fakeLink0003==',
      kind: 'doc' as const,
      format: 'docx' as const,
      file: 'my-files/Notes/Meeting notes.docx',
      bytes: 10,
      sha256: 'a'.repeat(64),
    };
    const docs = stubDocs(report({ exported: [exported] }));
    await runExport(config(), { run, sleep: () => Promise.resolve(), runDocsExport: docs });

    expect(docs.calls).toHaveLength(1);
    expect(docs.calls[0]?.queue.map((d) => d.uid)).toEqual([
      'fakeVolume0001==~fakeLink0003==',
      'fakeVolume0001==~fakeLink0004==',
      'fakeVolume0002==~fakeLink0101==',
    ]);
    const manifest = await readManifest();
    expect(manifest.phase1.status).toBe('completed-with-errors');
    expect(manifest.phase2.status).toBe('completed');
    expect(manifest.phase2.report?.exported).toEqual([exported]);
    expect(manifest.phase2.queue).toHaveLength(3);
    expect(JSON.parse(stdout.join(''))).toEqual(manifest);
    expect(stderr.join('')).toContain('Phase 2 summary:');
    // Phase 1 had an error, so the run still exits 1.
    expect(process.exitCode).toBe(1);
  });

  it('--only-docs: reads the queue from exporter-manifest.json, never runs the CLI', async () => {
    // A manifest from an earlier phase 1 run.
    await runExport(config({ skipDocs: true }), {
      run: fakeCli(),
      sleep: () => Promise.resolve(),
      runDocsExport: stubDocs(),
    });
    const before = await readManifest();
    stdout.length = 0;
    process.exitCode = undefined;

    const run = fakeCli();
    const docs = stubDocs(report());
    await runExport(config({ onlyDocs: true }), { run, runDocsExport: docs });
    expect(run.calls).toEqual([]);
    expect(docs.calls[0]?.queue).toEqual(before.phase2.queue);
    const after = await readManifest();
    expect(after.phase1).toEqual(before.phase1);
    expect(after.phase2.status).toBe('completed');
    expect(after.phase2.report).toEqual(report());
    expect(process.exitCode).toBeUndefined();
  });

  it('--only-docs: exit code 1 when a document failed or phase 2 stopped early', async () => {
    await runExport(config({ skipDocs: true }), {
      run: fakeCli(),
      sleep: () => Promise.resolve(),
      runDocsExport: stubDocs(),
    });
    process.exitCode = undefined;
    const failed = {
      uid: 'u',
      kind: 'doc' as const,
      format: 'docx' as const,
      attempts: 3,
      error: 'EditorStepError: timeout',
    };
    await runExport(config({ onlyDocs: true }), {
      run: fakeCli(),
      runDocsExport: stubDocs(report({ failed: [failed] })),
    });
    expect((await readManifest()).phase2.status).toBe('completed-with-errors');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await runExport(config({ onlyDocs: true }), {
      run: fakeCli(),
      runDocsExport: stubDocs(report({ aborted: { reason: 'stop' }, notAttempted: 3 })),
    });
    expect((await readManifest()).phase2.status).toBe('aborted');
    expect(stderr.join('')).toContain('3 Docs/Sheets were not attempted');
    expect(process.exitCode).toBe(1);
  });

  it('--only-docs without an earlier manifest: explains and exits 1', async () => {
    const docs = stubDocs();
    await runExport(config({ onlyDocs: true }), { run: fakeCli(), runDocsExport: docs });
    expect(docs.calls).toHaveLength(0);
    expect(stderr.join('')).toContain('--only-docs needs exporter-manifest.json');
    expect(process.exitCode).toBe(1);
  });

  it('non-interactive: a needed login fails phase 2 with the "run once headed" message', async () => {
    await runExport(config({ skipDocs: true }), {
      run: fakeCli(),
      sleep: () => Promise.resolve(),
      runDocsExport: stubDocs(),
    });
    let message = '';
    const docs = stubDocs(async (deps) => {
      try {
        await deps.onLoginRequired();
      } catch (error) {
        expect(error).toBeInstanceOf(LoginRequiredError);
        message = (error as Error).message;
      }
      expect(await deps.onConsecutiveFailures(3)).toBe(false);
      return report({ aborted: { reason: message }, notAttempted: 3 });
    });
    await runExport(config({ onlyDocs: true }), { run: fakeCli(), runDocsExport: docs });
    expect(message).toMatch(/Run this tool once in a terminal without --headless/);
    expect(process.exitCode).toBe(1);
  });

  it('--logout-after: runs auth logout and removes the browser profile', async () => {
    const run = fakeCli();
    let removed = 0;
    await runExport(config({ skipDocs: true, logoutAfter: true }), {
      run,
      sleep: () => Promise.resolve(),
      runDocsExport: stubDocs(),
      removeProfile: () => {
        removed += 1;
        return Promise.resolve('/home/user/.local/share/proton-drive-exporter/browser-profile');
      },
    });
    expect(run.calls.at(-1)).toBe('auth logout');
    expect(removed).toBe(1);
    const text = stderr.join('');
    expect(text).toContain('proton-drive auth logout: the CLI session was removed');
    expect(text).toContain(
      'Removed the browser profile (Proton web login): /home/user/.local/share/proton-drive-exporter/browser-profile',
    );
  });

  it('--logout-after with --only-docs locates the CLI itself', async () => {
    await runExport(config({ skipDocs: true }), {
      run: fakeCli(),
      sleep: () => Promise.resolve(),
      runDocsExport: stubDocs(),
    });
    const run = fakeCli();
    await runExport(config({ onlyDocs: true, logoutAfter: true }), {
      run,
      runDocsExport: stubDocs(),
      removeProfile: () => Promise.resolve(null),
    });
    expect(run.calls).toEqual(['auth logout']);
    expect(stderr.join('')).toContain('No browser profile to remove');
  });
});
