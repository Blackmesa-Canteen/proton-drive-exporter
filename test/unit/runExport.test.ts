import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
import type { OpenCliShell } from '../../src/protonCli/session.js';
import type { ExporterManifest } from '../../src/report/exporterManifest.js';
import type { QueuedDocument } from '../../src/takeout/docsQueue.js';
import { runExport } from '../../src/run.js';

const FIXTURES = fileURLToPath(new URL('../fixtures', import.meta.url));

let tmp: string;
let binary: string;
let stdout: string[];
let stderr: string[];
let sigintBefore: ((signal: 'SIGINT') => void)[];
let exitBefore: NodeJS.ExitListener[];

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
  sigintBefore = process.listeners('SIGINT');
  exitBefore = process.listeners('exit');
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

/** Fake official CLI: answers the allowlisted commands from fixtures (plus `extra` listings). */
function fakeCli(
  extra: Record<string, unknown[]> = {},
  handlers: {
    download?: (argv: readonly string[]) => Promise<{ code: number; stdout: string }>;
    info?: (target: string) => unknown;
  } = {},
): RunProtonCli & { calls: string[]; argvs: string[][] } {
  const calls: string[] = [];
  const argvs: string[][] = [];
  const tree = {
    ...(JSON.parse(readFileSync(path.join(FIXTURES, 'dry-run', 'tree.json'), 'utf8')) as Record<
      string,
      unknown[]
    >),
    ...extra,
  };
  /** `filesystem info <path>`: the node at that path in the tree (real output shape). */
  const nodeAt = (target: string): unknown => {
    const parent = path.posix.dirname(target);
    const name = path.posix.basename(target);
    return (tree[parent] ?? []).find(
      (node) => (node as { name?: { value?: string } }).name?.value === name,
    );
  };
  const run: RunProtonCli = async (_binary, argv, opts) => {
    calls.push(argv.slice(0, 3).join(' '));
    argvs.push([...argv]);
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
    if (group === 'filesystem' && command === 'info' && target !== undefined) {
      const node = handlers.info !== undefined ? handlers.info(target) : nodeAt(target);
      return node === undefined
        ? { code: 1, signal: null, stdout: '' }
        : ok(JSON.stringify(node, null, 2));
    }
    if (group === 'filesystem' && command === 'download' && handlers.download !== undefined) {
      const result = await handlers.download(argv);
      return { ...result, signal: null };
    }
    if (group === 'auth' && command === 'logout') return ok('');
    if (group === 'takeout' && command === 'run' && target !== undefined) {
      opts?.onStderr?.('Downloading...\n');
      await cp(path.join(FIXTURES, 'takeout'), target, { recursive: true });
      return ok(await readFile(path.join(FIXTURES, 'takeout', 'manifest.json'), 'utf8'));
    }
    throw new Error(`unexpected command ${argv.join(' ')}`);
  };
  return Object.assign(run, { calls, argvs });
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
    expect(manifest.phase2).toMatchObject({
      queued: 3,
      docs: 2,
      sheets: 1,
      unknownKind: 0,
      status: 'pending',
      report: null,
    });
    expect(manifest.trash).toMatchObject({ items: 0 });
    expect(JSON.parse(stdout.join(''))).toEqual(manifest);
    const text = stderr.join('');
    expect(text).toContain('Downloading...');
    expect(text).toContain('Trash inventory:');
    expect(text).toContain('The trash is empty.');
    expect(text).toContain('--skip-docs: Docs and Sheets not exported; use --only-docs later.');
    expect(text).toContain('3 Docs/Sheets queued for export through the web editor.');
    // The fixture contains one takeout error.
    expect(process.exitCode).toBe(1);
  });

  it('dry run: listings go through one CLI shell, closed at the end', async () => {
    const perProcess = fakeCli();
    const backend = fakeCli();
    const log = { opened: 0, closed: 0, runs: [] as string[] };
    const openCliShell: OpenCliShell = () => {
      log.opened += 1;
      return Promise.resolve({
        run: async (argv) => {
          log.runs.push(argv.slice(0, 2).join(' '));
          return { ...(await backend(binary, argv)), stderr: '' };
        },
        close: () => {
          log.closed += 1;
          return Promise.resolve();
        },
      });
    };
    await runExport(config({ dryRun: true }), {
      run: perProcess,
      openCliShell,
      sleep: () => Promise.resolve(),
    });
    // Per process: only the preflight (version, login probe).
    expect(perProcess.calls).toEqual(['version', 'filesystem list /']);
    // The walk: 6 listings, all in the shell.
    expect(log.runs.filter((c) => c === 'filesystem list')).toHaveLength(6);
    expect(log).toMatchObject({ opened: 1, closed: 1 });
    expect(stderr.join('')).not.toContain('shell mode did not work');
    expect(process.exitCode).toBeUndefined();
  });

  it('dry run: a CLI shell that does not start falls back per process, warned once', async () => {
    const run = fakeCli();
    let opened = 0;
    const openCliShell: OpenCliShell = () => {
      opened += 1;
      return Promise.reject(new Error('no shell'));
    };
    await runExport(config({ dryRun: true }), {
      run,
      openCliShell,
      sleep: () => Promise.resolve(),
    });
    expect(opened).toBe(1);
    // The login probe plus the 6 listings of the walk, per process.
    expect(run.calls.filter((c) => c.startsWith('filesystem list')).length).toBe(7);
    const text = stderr.join('');
    expect(text.match(/shell mode did not work/g)).toHaveLength(1);
    expect(text).toContain('one proton-drive start per folder');
    expect(process.exitCode).toBeUndefined();
  });

  it('phase 1: a failed takeout is re-run after 30 s and every run is in the manifest', async () => {
    const cli = fakeCli();
    let takeouts = 0;
    const run: RunProtonCli = (bin, argv, opts) => {
      if (argv[0] === 'takeout' && (takeouts += 1) === 1) {
        opts?.onStderr?.('fetch failed: ECONNRESET\n');
        return Promise.resolve({ code: 1, signal: null, stdout: '' });
      }
      return cli(bin, argv, opts);
    };
    const sleeps: number[] = [];
    await runExport(config({ include: ['my-files'], skipDocs: true }), {
      run,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    });
    expect(takeouts).toBe(2);
    expect(sleeps).toContain(30_000);
    const manifest = JSON.parse(
      await readFile(path.join(tmp, 'out', 'exporter-manifest.json'), 'utf8'),
    ) as ExporterManifest;
    expect(manifest.phase1?.attempts?.map((a) => [a.command, a.attempt, a.outcome])).toEqual([
      ['takeout run', 1, 'failed'],
      ['takeout run', 2, 'succeeded'],
    ]);
    const text = stderr.join('');
    expect(text).toContain('proton-drive takeout run stopped (exit code 1), attempt 1 of 4');
    expect(text).toContain('Trying again in 30 s');
    expect(text).toContain('1 run of the official CLI failed and was retried');
  });

  it('phase 1: a takeout that reports no login stops at once with the login command', async () => {
    const cli = fakeCli();
    let takeouts = 0;
    const run: RunProtonCli = (bin, argv, opts) => {
      if (argv[0] === 'takeout') {
        takeouts += 1;
        opts?.onStderr?.('You need to login first\n');
        return Promise.resolve({ code: 1, signal: null, stdout: '' });
      }
      return cli(bin, argv, opts);
    };
    const sleeps: number[] = [];
    await runExport(config({ include: ['my-files'], skipDocs: true }), {
      run,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    });
    expect(takeouts).toBe(1);
    expect(sleeps).toEqual([]);
    expect(stderr.join('')).toContain('proton-drive auth login');
    expect(process.exitCode).toBe(1);
  });

  it('--phase1-retries 0: a failed scoped download is not re-run', async () => {
    let downloads = 0;
    const run = fakeCli(
      {},
      {
        download: () => {
          downloads += 1;
          return Promise.resolve({ code: 1, stdout: '' });
        },
      },
    );
    await runExport(config({ path: ['/my-files/Notes'], skipDocs: true, phase1Retries: 0 }), {
      run,
      sleep: () => Promise.resolve(),
    });
    expect(downloads).toBe(1);
    const manifest = JSON.parse(
      await readFile(path.join(tmp, 'out', 'exporter-manifest.json'), 'utf8'),
    ) as ExporterManifest;
    expect(manifest.phase1?.attempts?.map((a) => [a.target, a.outcome])).toEqual([
      ['/my-files/Notes', 'failed'],
    ]);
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
    expect(manifest.phase1?.status).toBe('completed-with-errors');
    expect(manifest.phase2.status).toBe('completed');
    expect(manifest.phase2.report?.exported).toEqual([exported]);
    expect(manifest.phase2.queue).toHaveLength(3);
    // Takeout's skipped items have no time: `filesystem info` (the kind lookup) supplies it.
    expect(docs.calls[0]?.queue.map((d) => d.modifiedAt)).toEqual([
      '2026-12-07T02:19:00.000Z',
      '2026-12-07T02:19:00.000Z',
      '2026-12-07T02:19:00.000Z',
    ]);
    expect(JSON.parse(stdout.join(''))).toEqual(manifest);
    expect(stderr.join('')).toContain('Phase 2 summary:');
    // The receipt lists the exported file and says where it is.
    const receipt = await readFile(path.join(tmp, 'out', 'report.md'), 'utf8');
    expect(receipt).toContain('| `my-files/Notes/Meeting notes.docx` | docx |');
    expect(receipt).toContain('Run the same command again (`proton-drive-exporter --out');
    expect(stderr.join('')).toContain(
      `Receipt (what was exported, skipped or failed, and why): ${path.join(tmp, 'out', 'report.md')}`,
    );
    expect(stderr.join('')).toContain(
      `Downloads are written unencrypted to ${path.join(tmp, 'out')}.`,
    );
    expect(stderr.join('')).toContain(
      `Files are unencrypted at ${path.join(tmp, 'out')}; keep them on an encrypted disk.`,
    );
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
    stderr.length = 0;
    await runExport(config({ onlyDocs: true }), { run, runDocsExport: docs });
    expect(run.calls).toEqual([]);
    // The earlier run is summarised in one line before anything else happens.
    expect(stderr.join('')).toMatch(
      /^Previous run found \(finished \d{4}-\d\d-\d\d \d\d:\d\d UTC; phase 2: 3 Docs\/Sheets queued\): continuing, already exported files are skipped\.$/m,
    );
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

  describe('phase 2 manifest checkpoints', () => {
    const exportedEntry = (n: number) => ({
      uid: `fakeVolume0001==~fakeLink000${n}==`,
      kind: 'doc' as const,
      format: 'docx' as const,
      file: `my-files/doc${n}.docx`,
      bytes: 10,
      sha256: 'a'.repeat(64),
    });

    async function earlierRun(): Promise<void> {
      await runExport(config({ skipDocs: true }), {
        run: fakeCli(),
        sleep: () => Promise.resolve(),
        runDocsExport: stubDocs(),
      });
      stdout.length = 0;
      process.exitCode = undefined;
    }

    it('writes in-progress before phase 2 starts and after every document', async () => {
      await earlierRun();
      const seen: ExporterManifest['phase2'][] = [];
      const docs = stubDocs(async (deps) => {
        seen.push((await readManifest()).phase2);
        const partial = report({ finishedAt: '', exported: [exportedEntry(3)], notAttempted: 2 });
        await deps.onCheckpoint?.(partial);
        seen.push((await readManifest()).phase2);
        partial.exported.push(exportedEntry(4));
        partial.notAttempted = 1;
        await deps.onCheckpoint?.(partial);
        seen.push((await readManifest()).phase2);
        return report({ exported: [exportedEntry(3), exportedEntry(4)] });
      });
      await runExport(config({ onlyDocs: true }), { run: fakeCli(), runDocsExport: docs });

      expect(seen.map((p) => p.status)).toEqual(['in-progress', 'in-progress', 'in-progress']);
      expect(seen[0]?.report).toMatchObject({
        total: 3,
        finishedAt: '',
        exported: [],
        skipped: [],
        failed: [],
        aborted: null,
        notAttempted: 3,
      });
      expect(seen[1]?.report?.exported).toEqual([exportedEntry(3)]);
      expect(seen[2]?.report?.exported).toEqual([exportedEntry(3), exportedEntry(4)]);
      expect(seen[2]?.report?.notAttempted).toBe(1);
      const final = await readManifest();
      expect(final.phase2.status).toBe('completed');
      expect(final.phase2.report?.exported).toHaveLength(2);
      expect(process.listeners('SIGINT')).toEqual(sigintBefore);
    });

    it('an aborted report keeps the documents exported before the stop', async () => {
      await earlierRun();
      const docs = stubDocs(
        report({ exported: [exportedEntry(3)], aborted: { reason: 'stop' }, notAttempted: 2 }),
      );
      await runExport(config({ onlyDocs: true }), { run: fakeCli(), runDocsExport: docs });
      const manifest = await readManifest();
      expect(manifest.phase2.status).toBe('aborted');
      expect(manifest.phase2.report?.exported).toEqual([exportedEntry(3)]);
      expect(process.exitCode).toBe(1);
    });

    it('Ctrl-C (SIGINT): writes aborted with the finished documents, one line, exit 130', async () => {
      await earlierRun();
      let exitCode: number | undefined;
      let atExit: ExporterManifest | undefined;
      const exited = new Promise<void>((resolve) => {
        vi.spyOn(process, 'exit').mockImplementation((code) => {
          exitCode = Number(code);
          atExit = JSON.parse(
            readFileSync(path.join(tmp, 'out', 'exporter-manifest.json'), 'utf8'),
          ) as ExporterManifest;
          resolve();
          return undefined as never;
        });
      });
      const docs = stubDocs(async (deps) => {
        await deps.onCheckpoint?.(
          report({ finishedAt: '', exported: [exportedEntry(3)], notAttempted: 2 }),
        );
        const handler = process.listeners('SIGINT').find((l) => !sigintBefore.includes(l));
        expect(handler).toBeDefined();
        (handler as () => void)();
        await exited;
        // Anything after the interrupt (here a later checkpoint) is not written.
        await deps.onCheckpoint?.(report({ exported: [exportedEntry(3), exportedEntry(4)] }));
        return report({ exported: [exportedEntry(3), exportedEntry(4)] });
      });
      await runExport(config({ onlyDocs: true }), { run: fakeCli(), runDocsExport: docs });

      expect(exitCode).toBe(130);
      expect(atExit?.phase2.status).toBe('aborted');
      expect(atExit?.phase2.report?.aborted).toEqual({ reason: 'interrupted by the user' });
      expect(atExit?.phase2.report?.exported).toEqual([exportedEntry(3)]);
      expect(atExit?.phase2.report?.notAttempted).toBe(2);
      expect(atExit?.phase2.report?.finishedAt).not.toBe('');
      expect(await readManifest()).toEqual(atExit);
      expect(stderr.join('').match(/Interrupted: phase 2 stopped/g)).toHaveLength(1);
      expect(process.listeners('SIGINT')).toEqual(sigintBefore);
    });

    it('process.exit during phase 2 (clack reads Ctrl-C as a key): aborted, exit code 130', async () => {
      await earlierRun();
      let atExit: ExporterManifest | undefined;
      const docs = stubDocs(async (deps) => {
        await deps.onCheckpoint?.(
          report({ finishedAt: '', exported: [exportedEntry(3)], notAttempted: 2 }),
        );
        const handler = process.listeners('exit').find((l) => !exitBefore.includes(l));
        expect(handler).toBeDefined();
        (handler as (code: number) => void)(0);
        atExit = await readManifest();
        return report();
      });
      await runExport(config({ onlyDocs: true }), { run: fakeCli(), runDocsExport: docs });
      expect(atExit?.phase2.status).toBe('aborted');
      expect(atExit?.phase2.report?.aborted).toEqual({ reason: 'interrupted by the user' });
      expect(atExit?.phase2.report?.exported).toEqual([exportedEntry(3)]);
      expect(process.exitCode).toBe(130);
      expect(process.listeners('exit')).toEqual(exitBefore);
    });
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

  it('dry run: pace note, throttled progress (first and last line), --max-depth', async () => {
    const run = fakeCli();
    await runExport(config({ dryRun: true, maxDepth: 0 }), {
      run,
      sleep: () => Promise.resolve(),
      clock: () => 1_000,
    });
    const text = stderr.join('');
    expect(text).toContain('The dry run lists one folder per proton-drive call');
    const lines = text.split('\n').filter((line) => line.startsWith('Listing your Drive:'));
    // A frozen clock: the first line, then only the final one (at most every 5 s).
    expect(lines).toEqual([
      'Listing your Drive: 1 folder listed, 1 file (1.1 MiB), 1 Docs/Sheets found, 0 s elapsed',
      'Listing your Drive: 3 folders listed, 2 files (1.1 MiB), 1 Docs/Sheets found, 0 s elapsed',
    ]);
    const written = JSON.parse(await readFile(path.join(tmp, 'out', 'dry-run.json'), 'utf8')) as {
      maxDepth: number;
    };
    expect(written.maxDepth).toBe(0);
  });

  it('--only-docs from dry-run.json with --limit 1: one document, a new manifest without phase 1', async () => {
    await runExport(config({ dryRun: true }), { run: fakeCli(), sleep: () => Promise.resolve() });
    stdout.length = 0;
    stderr.length = 0;
    const run = fakeCli();
    const docs = stubDocs(
      report({
        total: 1,
        exported: [
          {
            uid: 'fakeVolume0001==~fakeLink0004==',
            kind: 'sheet',
            format: 'xlsx',
            file: 'my-files/Budget 2026.xlsx',
            bytes: 1,
            sha256: 'a'.repeat(64),
          },
        ],
      }),
    );
    await runExport(config({ onlyDocs: true, limit: 1 }), { run, runDocsExport: docs });
    expect(run.calls).toEqual([]);
    expect(docs.calls[0]?.queue.map((d) => d.uid)).toEqual(['fakeVolume0001==~fakeLink0004==']);
    const manifest = await readManifest();
    expect(manifest.phase1).toBeNull();
    expect(manifest.cli).toBeNull();
    expect(manifest.phase2.queued).toBe(3);
    expect(manifest.phase2.status).toBe('completed');
    const text = stderr.join('');
    expect(text).toContain('dry-run.json');
    expect(text).toContain('Only 1 of 3 queued Docs/Sheets were selected (--limit/--uid)');
    expect(process.exitCode).toBeUndefined();
  });

  it('--uid restricts the queue and warns about unknown uids', async () => {
    await runExport(config({ skipDocs: true }), {
      run: fakeCli(),
      sleep: () => Promise.resolve(),
    });
    stderr.length = 0;
    const docs = stubDocs(report({ total: 1 }));
    await runExport(
      config({ onlyDocs: true, uid: ['fakeVolume0002==~fakeLink0101==', 'nope~missing'] }),
      { run: fakeCli(), runDocsExport: docs },
    );
    expect(docs.calls[0]?.queue.map((d) => d.uid)).toEqual(['fakeVolume0002==~fakeLink0101==']);
    expect(stderr.join('')).toContain('1 of the --uid values are not in the queue');
  });

  it('non-interactive phase 2 prints i/N with exported, skipped and failed counters', async () => {
    await runExport(config({ skipDocs: true }), { run: fakeCli(), sleep: () => Promise.resolve() });
    stderr.length = 0;
    const docs = stubDocs((deps) => {
      deps.onProgress?.(0, 1, null);
      deps.onNotice?.('Document 1/1: attempt 1 of 3 failed; trying again in 30 s');
      deps.onProgress?.(0, 1, {
        uid: 'u',
        kind: 'doc',
        editorUrl: null,
        outcomes: [
          { status: 'exported', format: 'docx', file: '/x', bytes: 1, sha256: 'a'.repeat(64) },
        ],
      });
      return Promise.resolve(report({ total: 1 }));
    });
    await runExport(config({ onlyDocs: true, limit: 1 }), {
      run: fakeCli(),
      runDocsExport: docs,
      clock: () => 0,
    });
    const text = stderr.join('');
    expect(text).toContain('Phase 2: 0/1 documents (0 exported, 0 skipped, 0 failed), 0 s elapsed');
    expect(text).toContain('Phase 2: 1/1 documents (1 exported, 0 skipped, 0 failed), 0 s elapsed');
    // Notices are never throttled.
    expect(text).toContain('attempt 1 of 3 failed');
    expect(text).not.toMatch(/Meeting notes|Budget 2026|Roadmap/);
  });

  it('shared-with-me and trash only: enumerate, download by name, queue shared docs', async () => {
    const shared = (link: string, name: string, extra: Record<string, unknown> = {}) => ({
      uid: `sharedVolume0000000001~${link.padEnd(22, '0')}`,
      name: { ok: true, value: name },
      keyAuthor: { ok: true, value: 'alice@example.com' },
      nameAuthor: { ok: true, value: 'alice@example.com' },
      directRole: 'viewer',
      ownedBy: { email: 'alice@example.com' },
      type: 'folder',
      isShared: true,
      isSharedByUrl: false,
      creationTime: '2026-06-16T11:27:35.000Z',
      modificationTime: '2026-06-16T11:27:35.000Z',
      ...extra,
    });
    const docNode = shared('plan', 'Plan', {
      type: 'file',
      mediaType: 'application/vnd.proton.doc',
    });
    const downloads: string[][] = [];
    const run = fakeCli(
      {
        '/shared-with-me': [shared('team', 'Team')],
        '/shared-with-me/Team': [docNode],
        '/trash': [],
        '/photos-trash': [],
      },
      {
        download: (argv) => {
          downloads.push([...argv]);
          return Promise.resolve({ code: 0, stdout: '' });
        },
      },
    );
    const docs = stubDocs(report({ total: 1 }));
    await runExport(config({ include: ['shared-with-me', 'trash'] }), {
      run,
      sleep: () => Promise.resolve(),
      runDocsExport: docs,
    });
    expect(run.calls.some((c) => c.startsWith('takeout'))).toBe(false);
    expect(downloads).toEqual([
      [
        'filesystem',
        'download',
        '-f',
        'skip',
        '-d',
        'merge',
        '/shared-with-me/Team',
        path.join(tmp, 'out', 'shared-with-me', 'Team'),
      ],
    ]);
    expect(docs.calls[0]?.queue).toEqual([
      expect.objectContaining({ sectionPath: 'shared-with-me', relativePath: 'Team/Team/Plan' }),
    ]);
    const manifest = await readManifest();
    expect(manifest.phase1).toBeNull();
    expect(manifest.sharedWithMe).toMatchObject({ roots: 1, downloaded: 1, docs: 1, manual: 0 });
    expect(manifest.trash).toMatchObject({ items: 0 });
    const sharedManifest = JSON.parse(
      await readFile(path.join(tmp, 'out', 'shared-with-me', 'manifest.json'), 'utf8'),
    ) as { roots: { owner: string }[] };
    expect(sharedManifest.roots[0]?.owner).toBe('alice@example.com');
    const text = stderr.join('');
    expect(text).toContain('Shared with you: 1 items (1 downloaded, 0 failed)');
    expect(text).toContain('shows you as present to its owner');
    expect(text).not.toContain('alice@example.com');
    expect(process.exitCode).toBeUndefined();
  });

  it('shared-with-me: a name the CLI resolves to another root is manual, exit 1', async () => {
    const shared = (link: string) => ({
      uid: `sharedVolume0000000001~${link.padEnd(22, '0')}`,
      name: { ok: true, value: 'Same' },
      keyAuthor: { ok: true, value: 'a@example.com' },
      nameAuthor: { ok: true, value: 'a@example.com' },
      directRole: 'viewer',
      ownedBy: { email: 'a@example.com' },
      type: 'folder',
      isShared: true,
      isSharedByUrl: false,
      creationTime: '2026-06-16T11:27:35.000Z',
      modificationTime: '2026-06-16T11:27:35.000Z',
    });
    const roots = [shared('one'), shared('two')];
    const downloads: string[][] = [];
    const run = fakeCli(
      { '/shared-with-me': roots },
      {
        info: (target) => (target === '/shared-with-me/Same' ? roots[1] : undefined),
        download: (argv) => {
          downloads.push([...argv]);
          return Promise.resolve({ code: 0, stdout: '' });
        },
      },
    );
    await runExport(config({ include: ['shared-with-me'], skipDocs: true }), {
      run,
      sleep: () => Promise.resolve(),
    });
    expect(run.calls).toContain('filesystem info /shared-with-me/Same');
    expect(downloads).toHaveLength(1);
    expect(downloads[0]?.at(-1)).toBe(path.join(tmp, 'out', 'shared-with-me', 'Same-1'));
    expect(stderr.join('')).toContain('1 shared items cannot be downloaded by the official CLI');
    expect(process.exitCode).toBe(1);
  });

  describe('--path (scoped phase 1)', () => {
    it('downloads only the given folder where takeout would put it; no takeout run', async () => {
      const downloads: string[][] = [];
      const run = fakeCli(
        { '/trash': [], '/photos-trash': [] },
        {
          download: async (argv) => {
            downloads.push([...argv]);
            const local = argv[7] as string;
            await mkdir(path.join(local, 'Notes'), { recursive: true });
            await writeFile(path.join(local, 'Notes', 'todo.txt'), 'x');
            return { code: 0, stdout: '' };
          },
        },
      );
      await runExport(
        config({
          path: ['/my-files/Notes/'],
          include: ['shared-with-me', 'trash'],
          skipDocs: true,
        }),
        { run, sleep: () => Promise.resolve() },
      );
      expect(run.calls.some((c) => c.startsWith('takeout'))).toBe(false);
      // shared-with-me is ignored with --path; trash still runs.
      expect(run.calls).not.toContain('filesystem list /shared-with-me');
      expect(run.calls).toContain('filesystem list /trash');
      expect(run.calls).toContain('filesystem info /my-files/Notes');
      expect(run.calls.filter((c) => c.startsWith('filesystem list /my-files'))).toEqual([
        'filesystem list /my-files/Notes',
        'filesystem list /my-files/Notes/Empty',
      ]);
      expect(downloads).toEqual([
        [
          'filesystem',
          'download',
          '-f',
          'skip',
          '-d',
          'merge',
          '/my-files/Notes',
          path.join(tmp, 'out', 'my-files'),
        ],
      ]);
      const manifest = await readManifest();
      expect(manifest.scope).toEqual(['/my-files/Notes']);
      expect(manifest.phase1).toMatchObject({
        status: 'completed',
        takeoutExitCode: null,
        included: ['my-files'],
        totals: { items: 1, docsAndSheets: 1, errors: 0 },
      });
      expect(manifest.phase2.queue).toEqual([
        expect.objectContaining({
          sectionPath: 'my-files',
          relativePath: 'Notes/Meeting notes',
          kind: 'doc',
        }),
      ]);
      expect(manifest.trash).toMatchObject({ items: 0 });
      const section = JSON.parse(
        await readFile(path.join(tmp, 'out', 'my-files', 'manifest.json'), 'utf8'),
      ) as { items: { path: string }[]; scope: string[] };
      expect(section.items.map((i) => i.path)).toEqual(['Notes/todo.txt']);
      expect(section.scope).toEqual(['/my-files/Notes']);
      const text = stderr.join('');
      expect(text).toContain(
        '--path limits the run to the given folders: --include shared-with-me is ignored ' +
          '(the trash inventory still runs).',
      );
      expect(text).toContain('Phase 1: selected folders only:');
      expect(text).toContain('Scope          /my-files/Notes');
      expect(text).toContain('Only these folders are downloaded');
      expect(text).toContain('/my-files/Notes: downloaded (1 files, 1 Docs, 0 Sheets)');
      expect(text).toContain('Scope: /my-files/Notes');
      expect(process.exitCode).toBeUndefined();

      // Repeating with another path extends the section manifest.
      stdout.length = 0;
      await runExport(config({ path: ['/my-files/Photos of whiteboard.png'], skipDocs: true }), {
        run: fakeCli(
          {},
          {
            download: async (argv) => {
              await writeFile(path.join(argv[7] as string, 'Photos of whiteboard.png'), 'x');
              return { code: 0, stdout: '' };
            },
          },
        ),
        sleep: () => Promise.resolve(),
      });
      const extended = JSON.parse(
        await readFile(path.join(tmp, 'out', 'my-files', 'manifest.json'), 'utf8'),
      ) as { items: { path: string }[]; scope: string[] };
      expect(extended.items.map((i) => i.path)).toEqual([
        'Notes/todo.txt',
        'Photos of whiteboard.png',
      ]);
      expect(extended.scope).toEqual(['/my-files/Notes', '/my-files/Photos of whiteboard.png']);
      // The stub wrote 1 byte where the listing declared 1203344: the size check right after
      // the download reports it as a phase 1 error (no hashing during the run).
      expect(extended).toMatchObject({
        errors: [
          {
            path: 'Photos of whiteboard.png',
            check: 'size',
            error: 'size check: 1 bytes on disk, the uploader declared 1203344',
          },
        ],
      });
      expect(stderr.join('')).toContain(
        'Size check: 1 of 1 downloaded files differ in size from what the uploader declared',
      );
      expect((await readManifest()).phase1).toMatchObject({
        status: 'completed-with-errors',
        sizeCheck: { checked: 1, mismatch: 1, missing: 0 },
      });
      expect(process.exitCode).toBe(1);
      process.exitCode = undefined;

      // --verify sees both, without a takeout run manifest, and compares the declared size.
      stdout.length = 0;
      await runExport(config({ verify: true }), { run: fakeCli() });
      const verified = JSON.parse(stdout.join('')) as { phase1: { ok: number; missing: number } };
      expect(verified.phase1).toMatchObject({
        ok: 1,
        mismatch: 1,
        missing: 0,
        digest: { ok: 0, mismatch: 1, missing: 0 },
      });
    });

    it('phase 2 gets only the Docs/Sheets inside the path; a missing path exits 1', async () => {
      const docs = stubDocs(report({ total: 1 }));
      await runExport(config({ path: ['/devices/Laptop/Projects', '/my-files/Nope'] }), {
        run: fakeCli({}, { download: () => Promise.resolve({ code: 0, stdout: '' }) }),
        sleep: () => Promise.resolve(),
        runDocsExport: docs,
      });
      expect(docs.calls[0]?.queue).toEqual([
        expect.objectContaining({
          sectionPath: 'devices',
          relativePath: 'Laptop/Projects/Roadmap',
        }),
      ]);
      const manifest = await readManifest();
      expect(manifest.phase1?.status).toBe('completed-with-errors');
      expect(stderr.join('')).toContain('/my-files/Nope: not found');
      expect(process.exitCode).toBe(1);
    });

    it('dry run: lists only the given subtree, --max-depth relative to it', async () => {
      const tree = JSON.parse(
        readFileSync(path.join(FIXTURES, 'dry-run', 'tree.json'), 'utf8'),
      ) as Record<string, Record<string, unknown>[]>;
      // The device's root folder (the /devices listing itself has device entries, not nodes).
      const root = { ...tree['/devices/Laptop']?.[0], name: { ok: true, value: 'Laptop' } };
      const run = fakeCli(
        {},
        { info: (target) => (target === '/devices/Laptop' ? root : undefined) },
      );
      await runExport(config({ dryRun: true, path: ['/devices/Laptop'], maxDepth: 0 }), {
        run,
        sleep: () => Promise.resolve(),
      });
      expect(run.calls.filter((c) => c.startsWith('filesystem list'))).toEqual([
        'filesystem list /',
        'filesystem list /devices/Laptop',
      ]);
      expect(run.calls.some((c) => c.startsWith('filesystem download'))).toBe(false);
      const written = JSON.parse(await readFile(path.join(tmp, 'out', 'dry-run.json'), 'utf8')) as {
        scope: string[];
        sections: { section: string; foldersNotListed: number }[];
      };
      expect(written.scope).toEqual(['/devices/Laptop']);
      expect(written.sections).toEqual([
        expect.objectContaining({ section: 'devices', foldersNotListed: 1 }),
      ]);
      expect(stderr.join('')).toContain('Scope: /devices/Laptop');
    });

    it('--only-docs --path: only the queued documents inside the path', async () => {
      await runExport(config({ skipDocs: true }), {
        run: fakeCli(),
        sleep: () => Promise.resolve(),
      });
      stderr.length = 0;
      stdout.length = 0;
      process.exitCode = undefined;
      const docs = stubDocs(report({ total: 1 }));
      const run = fakeCli();
      await runExport(config({ onlyDocs: true, path: ['/my-files/Notes'] }), {
        run,
        runDocsExport: docs,
      });
      expect(run.calls).toEqual([]);
      expect(docs.calls[0]?.queue.map((d) => d.relativePath)).toEqual(['Notes/Meeting notes']);
      expect(stderr.join('')).toContain('Only 1 of 3 queued Docs/Sheets were selected');
    });
  });

  it('--verify: checks files on disk only, JSON on stdout, exit 1 on problems', async () => {
    await runExport(config({ skipDocs: true }), { run: fakeCli(), sleep: () => Promise.resolve() });
    stdout.length = 0;
    stderr.length = 0;
    process.exitCode = undefined;
    const run = fakeCli();
    await runExport(config({ verify: true }), { run });
    expect(run.calls).toEqual([]);
    const result = JSON.parse(stdout.join('')) as { phase1: { missing: number } };
    // The fake takeout writes manifests but no files.
    expect(result.phase1.missing).toBeGreaterThan(0);
    expect(stderr.join('')).toContain('Verify finished with problems.');
    expect(process.exitCode).toBe(1);
    const receipt = await readFile(path.join(tmp, 'out', 'report.md'), 'utf8');
    expect(receipt).toContain('## Verification');
    expect(receipt).toContain('### Problems');
    expect(receipt).not.toContain('Run the same command again (');

    process.exitCode = undefined;
    await runExport(config({ verify: true, out: path.join(tmp, 'nothing-here') }), { run });
    expect(stderr.join('')).toContain('No export found at');
    expect(process.exitCode).toBe(1);
  });

  it('--verify-after: verifies at the end without asking; the report joins the JSON', async () => {
    const run = fakeCli(
      {},
      {
        download: async (argv) => {
          // The declared size of "Photos of whiteboard.png" in the fixture tree.
          await writeFile(
            path.join(argv[7] as string, 'Photos of whiteboard.png'),
            Buffer.alloc(1203344),
          );
          return { code: 0, stdout: '' };
        },
      },
    );
    await runExport(
      config({ path: ['/my-files/Photos of whiteboard.png'], skipDocs: true, verifyAfter: true }),
      { run, sleep: () => Promise.resolve() },
    );
    const result = JSON.parse(stdout.join('')) as {
      phase1: { sizeCheck: unknown };
      verify: { phase1: { digest: unknown } };
    };
    expect(result.phase1.sizeCheck).toEqual({ checked: 1, mismatch: 0, missing: 0 });
    // Right size, but the fixture's declared SHA-1 is not that of 1203344 zero bytes.
    expect(result.verify.phase1.digest).toEqual({ ok: 0, mismatch: 1, missing: 0 });
    const text = stderr.join('');
    expect(text).toContain('Size check: 1 downloaded files have the size the uploader declared');
    expect(text).toContain('Verifying the export on disk (no network)...');
    expect(text).toContain('compared by SHA-1 with the digest the uploading app declared');
    expect(text).not.toContain('Verify the export now?');
    expect(process.exitCode).toBe(1);
  });

  it('non-interactive runs never offer a verification', async () => {
    await runExport(config({ skipDocs: true }), { run: fakeCli(), sleep: () => Promise.resolve() });
    expect(stderr.join('')).not.toContain('Verify the export now?');
    expect(stderr.join('')).not.toContain('Verifying the export');
  });

  it('--verify --fetch-digests: preflight, one info per takeout file, cached, then hashed', async () => {
    const out = path.join(tmp, 'out');
    const uid = 'TakeoutVol000000000001~TakeoutLnk000000000001';
    await mkdir(path.join(out, 'my-files'), { recursive: true });
    await writeFile(
      path.join(out, 'manifest.json'),
      JSON.stringify({
        version: 1,
        startedAt: '2026-12-08T09:00:00.000Z',
        finishedAt: '2026-12-08T09:10:00.000Z',
        cliVersion: '0.9.0',
        included: ['my-files'],
        sections: { 'my-files': { path: './my-files' } },
      }),
    );
    await writeFile(
      path.join(out, 'my-files', 'manifest.json'),
      JSON.stringify({
        items: [{ originalName: 'a.txt', path: 'a.txt', uid }],
        skippedItems: [],
        errors: [],
      }),
    );
    await writeFile(path.join(out, 'my-files', 'a.txt'), 'alpha');
    const tree = JSON.parse(
      readFileSync(path.join(FIXTURES, 'dry-run', 'tree.json'), 'utf8'),
    ) as Record<string, Record<string, unknown>[]>;
    const template = tree['/my-files']?.find((node) => node.type === 'file') ?? {};
    const run = fakeCli(
      {},
      {
        info: (target) =>
          target === `/my-files/${uid}`
            ? {
                ...template,
                uid,
                activeRevision: {
                  uid: `${uid}~TakeoutRev000000000001`,
                  claimedSize: 5,
                  claimedDigests: {
                    sha1: createHash('sha1').update('alpha').digest('hex'),
                    sha1Verified: false,
                  },
                },
              }
            : undefined,
      },
    );
    await runExport(config({ verify: true, fetchDigests: true }), {
      run,
      sleep: () => Promise.resolve(),
    });
    expect(run.calls).toEqual(['version', 'filesystem list /', `filesystem info /my-files/${uid}`]);
    const result = JSON.parse(stdout.join('')) as {
      phase1: { digest: unknown; digestsFetchable: number };
    };
    expect(result.phase1).toMatchObject({
      digest: { ok: 1, mismatch: 0, missing: 0 },
      digestsFetchable: 0,
    });
    expect(stderr.join('')).toContain('Digests fetched from Proton: 1 of 1 takeout files');
    expect(process.exitCode).toBeUndefined();

    // Cached: a second --fetch-digests asks nothing and runs no CLI at all.
    stdout.length = 0;
    const again = fakeCli();
    await runExport(config({ verify: true, fetchDigests: true }), { run: again });
    expect(again.calls).toEqual([]);
    expect(stderr.join('')).toContain('nothing to fetch');
  });
});
