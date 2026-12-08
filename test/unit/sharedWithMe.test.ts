import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { RunProtonCli } from '../../src/preflight/probes.js';
import { DOCS_SKIP_REASON } from '../../src/protonCli/manifest.js';
import { assertAllowed } from '../../src/protonCli/allowlist.js';
import { formatSharedSummary } from '../../src/report/summary.js';
import {
  MANUAL_REASONS,
  SharedDownloadError,
  buildSharedDownloadArgv,
  containerName,
  downloadSharedRoots,
  enumerateSharedWithMe,
  sharedComplete,
  summariseShared,
  uniqueLocalName,
  writeSharedManifest,
  type SharedEnumeration,
} from '../../src/takeout/sharedWithMe.js';
import { ASCII_SYMBOLS } from '../../src/tui/symbols.js';

/** A node in the verified real shape (test/fixtures/real/), shared by alice. */
function node(link: string, name: string | null, extra: Record<string, unknown> = {}) {
  return {
    uid: `aliceVolume00000000001~${link.padEnd(22, '0')}`,
    name:
      name === null ? { ok: false, error: { name: '', error: 'x' } } : { ok: true, value: name },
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
  };
}
const uid = (link: string) => `aliceVolume00000000001~${link.padEnd(22, '0')}`;
const file = (link: string, name: string, extra: Record<string, unknown> = {}) =>
  node(link, name, { type: 'file', mediaType: 'text/plain', ...extra });
const doc = (link: string, name: string) =>
  node(link, name, { type: 'file', mediaType: 'application/vnd.proton.doc' });
const sheet = (link: string, name: string) =>
  node(link, name, { type: 'file', mediaType: 'application/vnd.proton.sheet' });

function lister(tree: Record<string, unknown[]>, failing: readonly string[] = []) {
  const calls: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  return {
    calls,
    maxInFlight: () => maxInFlight,
    list: async (remotePath: string) => {
      calls.push(remotePath);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight -= 1;
      if (failing.includes(remotePath)) throw new Error('list failed');
      return tree[remotePath] ?? [];
    },
  };
}

const temps: string[] = [];
afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('enumerateSharedWithMe', () => {
  it('addresses roots by name, walks folders by UID below the root, queues Docs/Sheets', async () => {
    const tree = {
      '/shared-with-me': [
        node('team', 'Team'),
        file('pdf', 'brief.pdf', { activeRevision: { claimedSize: 10 } }),
        doc('plan', 'Plan'),
      ],
      '/shared-with-me/Team': [node('sub', 'Sub: one'), sheet('budget', 'Budget')],
      [`/shared-with-me/Team/${uid('sub')}`]: [file('a', 'a.txt'), doc('notes', 'Notes')],
    };
    const l = lister(tree);
    const result = await enumerateSharedWithMe({ list: l.list });

    expect(l.calls).toEqual([
      '/shared-with-me',
      '/shared-with-me/Team',
      `/shared-with-me/Team/${uid('sub')}`,
    ]);
    expect(l.maxInFlight()).toBe(1);
    expect(result.roots.map((r) => [r.localName, r.kind, r.addressedBy, r.owner])).toEqual([
      ['Team', 'folder', 'name', 'alice@example.com'],
      ['brief.pdf', 'file', 'name', 'alice@example.com'],
      ['Plan', 'doc', 'name', 'alice@example.com'],
    ]);
    // Local paths mirror `filesystem download`: <localName>/<root name>/<children...>,
    // with the CLI's own character replacement (":" -> "_").
    expect(result.queue.map((d) => [d.kind, d.sectionPath, d.relativePath])).toEqual([
      ['sheet', 'shared-with-me', 'Team/Team/Budget'],
      ['doc', 'shared-with-me', 'Team/Team/Sub_ one/Notes'],
      ['doc', 'shared-with-me', 'Plan/Plan'],
    ]);
    expect(result.items).toEqual([
      {
        path: 'Team/Team/Sub_ one/a.txt',
        uid: uid('a'),
        originalName: 'a.txt',
        owner: 'alice@example.com',
      },
      {
        path: 'brief.pdf/brief.pdf',
        uid: uid('pdf'),
        originalName: 'brief.pdf',
        owner: 'alice@example.com',
        size: 10,
        claimedSize: 10,
      },
    ]);
    expect(result.skippedItems.every((item) => item.reason === DOCS_SKIP_REASON)).toBe(true);
    expect(result.roots.find((r) => r.kind === 'doc')?.download.status).toBe('not-needed');
    expect(result.counts).toMatchObject({ files: 2, docs: 2, sheets: 1, folders: 1 });
  });

  it('a root whose name cannot be decrypted is addressed by its UID (the CLI matches getName)', async () => {
    const l = lister({ '/shared-with-me': [node('locked', null)] });
    const result = await enumerateSharedWithMe({ list: l.list });
    expect(l.calls).toEqual(['/shared-with-me', `/shared-with-me/${uid('locked')}`]);
    expect(result.roots[0]).toMatchObject({
      addressedBy: 'uid',
      name: null,
      localName: uid('locked'),
    });
    expect(result.counts.unreadableNames).toBe(1);
  });

  it('duplicate names: the root the CLI resolves is exported, the others are manual', async () => {
    const tree = {
      '/shared-with-me': [node('one', 'Same'), node('two', 'Same'), doc('docdup', 'Same')],
    };
    const resolved: string[] = [];
    const l = lister(tree);
    const result = await enumerateSharedWithMe({
      list: l.list,
      resolveUid: (remotePath) => {
        resolved.push(remotePath);
        return Promise.resolve(uid('two'));
      },
    });
    expect(resolved).toEqual(['/shared-with-me/Same']);
    expect(result.roots.map((r) => [r.localName, r.manual, r.download.status])).toEqual([
      ['Same', 'duplicate-name', 'manual'],
      ['Same-1', null, 'pending'],
      // A Doc needs no CLI path: always queued for phase 2.
      ['Same-2', 'duplicate-name', 'not-needed'],
    ]);
    expect(l.calls).toEqual(['/shared-with-me', '/shared-with-me/Same']);
    expect(result.skippedItems[0]).toMatchObject({
      uid: uid('one'),
      reason: MANUAL_REASONS['duplicate-name'],
    });
    expect(result.queue.map((d) => d.uid)).toEqual([uid('docdup')]);
    const summary = summariseShared(result);
    expect(summary).toMatchObject({ roots: 3, manual: 1 });
    expect(sharedComplete(summary)).toBe(false);
  });

  it('duplicate names without a resolver, or resolving elsewhere, are all manual', async () => {
    const tree = { '/shared-with-me': [node('one', 'Same'), node('two', 'Same')] };
    const none = await enumerateSharedWithMe({ list: lister(tree).list });
    expect(none.roots.map((r) => r.manual)).toEqual(['duplicate-name', 'duplicate-name']);
    const elsewhere = await enumerateSharedWithMe({
      list: lister(tree).list,
      resolveUid: () => Promise.resolve(null),
    });
    expect(elsewhere.remotePaths.size).toBe(0);
  });

  it('escapes "/" in a root name and refuses names the CLI cannot parse', async () => {
    const tree = { '/shared-with-me': [node('slash', 'a/b'), node('bs', 'ends\\')] };
    const l = lister(tree);
    const result = await enumerateSharedWithMe({ list: l.list });
    expect(l.calls).toEqual(['/shared-with-me', '/shared-with-me/a\\/b']);
    expect(result.roots.map((r) => [r.localName, r.manual])).toEqual([
      ['a_b', null],
      ['ends_', 'unaddressable-name'],
    ]);
  });

  it('records listing failures and respects maxDepth', async () => {
    const tree = {
      '/shared-with-me': [node('top', 'Top')],
      '/shared-with-me/Top': [node('deep', 'Deep')],
    };
    const shallow = await enumerateSharedWithMe({ list: lister(tree).list, maxDepth: 0 });
    expect(shallow.counts).toMatchObject({ folders: 1, foldersNotListed: 1 });

    const failing = await enumerateSharedWithMe({
      list: lister(tree, ['/shared-with-me/Top']).list,
    });
    expect(failing.counts.listingErrors).toBe(1);
    expect(failing.errors[0]).toMatchObject({ path: 'Top/Top', error: 'list failed' });

    const rootFails = await enumerateSharedWithMe({
      list: lister(tree, ['/shared-with-me']).list,
    });
    expect(rootFails.roots).toEqual([]);
    expect(rootFails.counts.listingErrors).toBe(1);
  });

  it('skips entries that do not match the verified node shape', async () => {
    const result = await enumerateSharedWithMe({
      list: lister({ '/shared-with-me': [{ uid: 'x~y', name: { ok: true, value: 'n' } }] }).list,
    });
    expect(result.roots).toEqual([]);
    expect(result.counts.invalidEntries).toBe(1);
  });
});

describe('local names', () => {
  it('uses the CLI sanitising, strips glob characters, and suffixes collisions', () => {
    expect(containerName({ uid: 'u', name: { ok: true, value: 'a:b*[c]{d}' } })).toBe('a_b__c__d_');
    expect(containerName({ uid: 'v~l', name: { ok: true, value: '' } })).toBe('v~l');
    const taken = new Set<string>();
    expect(['Docs', 'docs', 'Docs', 'Other'].map((n) => uniqueLocalName(n, taken))).toEqual([
      'Docs',
      'docs-1',
      'Docs-2',
      'Other',
    ]);
  });
});

describe('buildSharedDownloadArgv', () => {
  it('builds an allowlisted download with skip/merge strategies and no unsupported flags', () => {
    const argv = buildSharedDownloadArgv('/shared-with-me/Team', '/out/shared-with-me/Team');
    expect(argv).toEqual([
      'filesystem',
      'download',
      '-f',
      'skip',
      '-d',
      'merge',
      '/shared-with-me/Team',
      '/out/shared-with-me/Team',
    ]);
    expect(() => assertAllowed(argv)).not.toThrow();
    expect(argv).not.toContain('--recursive');
    expect(argv.join(' ')).not.toContain('--preserve');
  });

  it.each([
    ['/my-files/Team', '/out/x'],
    ['/shared-with-me/', '/out/x'],
    ['/shared-with-me/Team', 'relative/x'],
    ['/shared-with-me/Team', '/out[1]/x'],
    ['/shared-with-me/Team', '/out/x?'],
  ])('refuses %s into %s', (remote, local) => {
    expect(() => buildSharedDownloadArgv(remote, local)).toThrow(SharedDownloadError);
  });
});

describe('downloadSharedRoots (stubbed CLI)', () => {
  async function setup() {
    const out = await mkdtemp(path.join(os.tmpdir(), 'pde-shared-'));
    temps.push(out);
    const tree = {
      '/shared-with-me': [
        node('team', 'Team'),
        node('fail', 'Broken'),
        doc('plan', 'Plan'),
        node('d1', 'Dup'),
        node('d2', 'Dup'),
      ],
    };
    const enumeration = await enumerateSharedWithMe({ list: lister(tree).list });
    return { out, enumeration };
  }

  it('downloads each addressable file/folder root one at a time into its own folder', async () => {
    const { out, enumeration } = await setup();
    const argvs: string[][] = [];
    const stderr: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const run: RunProtonCli = async (_binary, argv, opts) => {
      argvs.push([...argv]);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      opts?.onStderr?.('progress\n');
      await new Promise((resolve) => setImmediate(resolve));
      inFlight -= 1;
      const failed = argv.includes('/shared-with-me/Broken');
      return {
        code: failed ? 1 : 0,
        signal: null,
        stdout: failed ? '' : '{"downloadedItems":3}\n',
      };
    };
    const positions: string[] = [];
    await downloadSharedRoots('/bin/pd', out, enumeration, {
      run,
      onStderr: (chunk) => stderr.push(chunk),
      onRoot: (index, total) => positions.push(`${index + 1}/${total}`),
    });

    expect(maxInFlight).toBe(1);
    expect(positions).toEqual(['1/2', '2/2']);
    expect(argvs.map((argv) => argv.slice(-2))).toEqual([
      ['/shared-with-me/Team', path.join(out, 'shared-with-me', 'Team')],
      ['/shared-with-me/Broken', path.join(out, 'shared-with-me', 'Broken')],
    ]);
    expect((await stat(path.join(out, 'shared-with-me', 'Team'))).mode & 0o777).toBe(0o700);
    expect(stderr).toEqual(['progress\n', 'progress\n']);
    expect(enumeration.roots.map((r) => [r.localName, r.download.status])).toEqual([
      ['Team', 'downloaded'],
      ['Broken', 'failed'],
      ['Plan', 'not-needed'],
      ['Dup', 'manual'],
      ['Dup-1', 'manual'],
    ]);
    expect(enumeration.roots[0]?.download).toEqual({
      status: 'downloaded',
      exitCode: 0,
      cliSummary: { downloadedItems: 3 },
    });
    expect(enumeration.errors).toEqual([
      { path: 'Broken', uid: uid('fail'), error: 'filesystem download exited with code 1' },
    ]);
    expect(summariseShared(enumeration)).toMatchObject({
      roots: 5,
      downloaded: 1,
      failed: 1,
      manual: 2,
      docs: 1,
    });
  });

  it('a thrown spawn error marks the root as failed and continues', async () => {
    const { out, enumeration } = await setup();
    const run: RunProtonCli = () => Promise.reject(new Error('spawn ENOENT'));
    await downloadSharedRoots('/bin/pd', out, enumeration, { run });
    expect(enumeration.roots.filter((r) => r.download.status === 'failed')).toHaveLength(2);
    expect(enumeration.errors[0]?.error).toBe('Error: spawn ENOENT');
  });

  it('writes shared-with-me/manifest.json: TransferManifest shape plus roots with owners', async () => {
    const { out, enumeration } = await setup();
    const file = await writeSharedManifest(out, enumeration, new Date('2026-12-08T10:00:00Z'));
    expect(file).toBe(path.join(out, 'shared-with-me', 'manifest.json'));
    const json = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(json)).toEqual([
      'exporterSharedManifestVersion',
      'createdAt',
      'roots',
      'items',
      'skippedItems',
      'errors',
      'counts',
    ]);
    expect((json.roots as { owner: string }[]).map((r) => r.owner)).toEqual(
      Array.from({ length: 5 }, () => 'alice@example.com'),
    );
    expect(JSON.stringify(json)).not.toContain('remotePaths');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it('summary lines carry counts and the manual follow-up, never names', async () => {
    const { enumeration } = await setup();
    const lines = formatSharedSummary(summariseShared(enumeration), ASCII_SYMBOLS).join('\n');
    expect(lines).toContain('Shared with you: 5 items (0 downloaded, 0 failed)');
    expect(lines).toContain('2 shared items cannot be downloaded by the official CLI');
    expect(lines).not.toMatch(/Team|Broken|Plan|Dup/);
  });
});

describe('types', () => {
  it('SharedEnumeration keeps remote paths in memory only', async () => {
    const result: SharedEnumeration = await enumerateSharedWithMe({
      list: lister({ '/shared-with-me': [node('team', 'Team')] }).list,
    });
    expect([...result.remotePaths.values()]).toEqual(['/shared-with-me/Team']);
  });
});
