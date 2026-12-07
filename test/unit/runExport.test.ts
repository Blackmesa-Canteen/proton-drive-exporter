import { readFileSync } from 'node:fs';
import { chmod, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveConfig } from '../../src/config.js';
import type { RunProtonCli } from '../../src/preflight/probes.js';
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
    if (group === 'takeout' && command === 'run' && target !== undefined) {
      opts?.onStderr?.('Downloading...\n');
      await cp(path.join(FIXTURES, 'takeout'), target, { recursive: true });
      return ok(await readFile(path.join(FIXTURES, 'takeout', 'manifest.json'), 'utf8'));
    }
    throw new Error(`unexpected command ${argv.join(' ')}`);
  };
  return Object.assign(run, { calls });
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

  it('phase 1: takeout, manifests, queue, exporter-manifest.json', async () => {
    const run = fakeCli();
    await runExport(config({ include: ['my-files', 'devices', 'photos', 'trash'] }), {
      run,
      sleep: () => Promise.resolve(),
    });

    expect(run.calls).toContain(`takeout run ${path.join(tmp, 'out')}`);
    const manifest = JSON.parse(
      await readFile(path.join(tmp, 'out', 'exporter-manifest.json'), 'utf8'),
    ) as { phase2: { queued: number; docs: number } };
    expect(manifest.phase2).toMatchObject({ queued: 3, docs: 3 });
    expect(JSON.parse(stdout.join(''))).toEqual(manifest);
    const text = stderr.join('');
    expect(text).toContain('Downloading...');
    expect(text).toContain('trash: not implemented yet');
    expect(text).toContain(
      '3 Docs/Sheets queued; Docs/Sheets export arrives in the next milestone.',
    );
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
});
