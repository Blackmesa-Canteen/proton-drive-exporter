import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { Page } from 'playwright';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resolveConfig, type ExportConfig } from '../../src/config.js';
import {
  BrowserLaunchError,
  LoginRequiredError,
  MAX_RELAUNCHES_WITHOUT_PROGRESS,
  looksLikeBrowserGone,
  tuningFromConfig,
  buildSidecar,
  baseTargetPath,
  runDocsExport,
  writeSidecar,
  type BrowserSession,
  type DocsExportDeps,
  type DocumentExportResult,
  type ExportDocumentFn,
} from '../../src/docsExport/index.js';
import type { QueuedDocument } from '../../src/takeout/docsQueue.js';

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'pde-phase2-'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

function doc(linkId: string, kind: QueuedDocument['kind'] = 'doc'): QueuedDocument {
  return {
    uid: `v~${linkId}`,
    volumeId: 'v',
    linkId,
    sectionPath: 'my-files',
    relativePath: linkId,
    originalName: linkId,
    kind,
  };
}

function config(): ExportConfig {
  return resolveConfig({ out: path.join(tmp, 'out'), nonInteractive: true }, tmp);
}

const fakePage = {} as Page;

function harness(exportDocument: ExportDocumentFn, extra: Partial<DocsExportDeps> = {}) {
  const log = {
    sleeps: [] as number[],
    sessions: 0,
    closed: 0,
    detached: 0,
    disposed: 0,
    progress: [] as string[],
    reusedProfiles: [] as (string | undefined)[],
    /** Set to make the current session report itself as disconnected. */
    disconnectCurrent: false,
  };
  const profile = {
    dir: '/x',
    ephemeral: true,
    dispose: () => {
      log.disposed += 1;
      return Promise.resolve();
    },
  };
  const deps: DocsExportDeps = {
    toolVersion: '0.0.0-test',
    exportDocument,
    openSession: (_cfg, options) => {
      log.sessions += 1;
      log.reusedProfiles.push(options?.reuseProfile?.dir);
      const session: BrowserSession = {
        page: fakePage,
        profile,
        blockedRequests: 4,
        get disconnected() {
          return log.disconnectCurrent;
        },
        close: () => {
          log.closed += 1;
          return profile.dispose();
        },
        detach: () => {
          log.detached += 1;
          log.disconnectCurrent = false;
          return Promise.resolve(profile);
        },
      };
      return Promise.resolve(session);
    },
    sleep: (ms) => {
      log.sleeps.push(ms);
      return Promise.resolve();
    },
    rng: () => 0,
    onLoginRequired: () => Promise.reject(new LoginRequiredError('login needed')),
    onConsecutiveFailures: () => Promise.resolve(false),
    onProgress: (index, total, result) =>
      log.progress.push(`${index + 1}/${total} ${result === null ? 'start' : 'done'}`),
    ...extra,
  };
  return { deps, log };
}

const exported = (d: QueuedDocument): DocumentExportResult => ({
  uid: d.uid,
  kind: d.kind === 'unknown' ? 'doc' : d.kind,
  editorUrl: 'https://docs.proton.me/doc',
  outcomes: [
    {
      status: 'exported',
      format: 'docx',
      file: path.join(tmp, 'out', 'my-files', `${d.linkId}.docx`),
      bytes: 3,
      sha256: 'a'.repeat(64),
    },
  ],
});

const failed = (d: QueuedDocument): DocumentExportResult => ({
  uid: d.uid,
  kind: d.kind,
  editorUrl: 'https://docs.proton.me/doc',
  outcomes: [
    { status: 'failed', format: 'docx', error: 'EditorStepError: timeout', retryable: true },
  ],
  screenshot: path.join(tmp, 'out', '_errors', 'x.png'),
});

describe('runDocsExport (stubbed browser)', () => {
  it('calls onCheckpoint after every recorded document; a failing checkpoint does not stop it', async () => {
    const seen: { exported: number; notAttempted: number; finishedAt: string }[] = [];
    const { deps } = harness((_page, d) => Promise.resolve(exported(d)), {
      onCheckpoint: (r) => {
        seen.push({
          exported: r.exported.length,
          notAttempted: r.notAttempted,
          finishedAt: r.finishedAt,
        });
        if (seen.length === 1) throw new Error('disk full');
        return Promise.reject(new Error('still full'));
      },
    });
    const report = await runDocsExport([doc('a'), doc('b'), doc('c')], config(), deps);
    expect(seen).toEqual([
      { exported: 1, notAttempted: 2, finishedAt: '' },
      { exported: 2, notAttempted: 1, finishedAt: '' },
      { exported: 3, notAttempted: 0, finishedAt: '' },
    ]);
    expect(report.exported).toHaveLength(3);
    expect(report.aborted).toBeNull();
  });

  it('exports in order with a pace pause between documents and one browser session', async () => {
    const calls: string[] = [];
    const { deps, log } = harness((_page, d) => {
      calls.push(d.linkId);
      return Promise.resolve(exported(d));
    });
    const report = await runDocsExport([doc('a'), doc('b'), doc('c')], config(), deps);
    expect(calls).toEqual(['a', 'b', 'c']);
    expect(report.exported.map((e) => e.file)).toEqual([
      'my-files/a.docx',
      'my-files/b.docx',
      'my-files/c.docx',
    ]);
    // Default pace 2-5 s with rng 0: 2 s between documents, none before the first.
    expect(log.sleeps).toEqual([2000, 2000]);
    expect(log.sessions).toBe(1);
    expect(log.closed).toBe(1);
    expect(report.blockedRequests).toBe(4);
    expect(report).toMatchObject({ total: 3, aborted: null, notAttempted: 0, failed: [] });
    expect(log.progress).toEqual([
      '1/3 start',
      '1/3 done',
      '2/3 start',
      '2/3 done',
      '3/3 start',
      '3/3 done',
    ]);
  });

  it('retries a failing document 3 times with backoff and records it as failed', async () => {
    let attempts = 0;
    const { deps, log } = harness((_page, d) => {
      if (d.linkId === 'bad') {
        attempts += 1;
        return Promise.resolve(failed(d));
      }
      return Promise.resolve(exported(d));
    });
    const report = await runDocsExport([doc('bad'), doc('ok')], config(), deps);
    expect(attempts).toBe(3);
    expect(report.failed).toEqual([
      {
        uid: 'v~bad',
        kind: 'doc',
        format: 'docx',
        attempts: 3,
        error: 'EditorStepError: timeout',
        screenshot: '_errors/x.png',
      },
    ]);
    // 30 s, 2 min between attempts; 5 min cool-down; 2 s pace before the next document.
    expect(log.sleeps).toEqual([30_000, 120_000, 300_000, 2000]);
    expect(report.exported).toHaveLength(1);
  });

  it('retries only the formats that failed, with the kind learned on the first attempt', async () => {
    const seen: { kind: string; docs: readonly string[] }[] = [];
    const { deps } = harness((_page, d, formats) => {
      seen.push({ kind: d.kind, docs: formats.docs });
      if (seen.length === 1) {
        return Promise.resolve({
          uid: d.uid,
          kind: 'doc',
          editorUrl: null,
          outcomes: [
            {
              status: 'exported',
              format: 'docx',
              file: path.join(tmp, 'out', 'u.docx'),
              bytes: 1,
              sha256: 'b'.repeat(64),
            },
            { status: 'failed', format: 'md', error: 'x', retryable: true },
          ],
        });
      }
      return Promise.resolve({
        uid: d.uid,
        kind: 'doc',
        editorUrl: null,
        outcomes: [
          {
            status: 'exported',
            format: 'md',
            file: path.join(tmp, 'out', 'u.md'),
            bytes: 1,
            sha256: 'c'.repeat(64),
          },
        ],
      });
    });
    const report = await runDocsExport(
      [doc('u', 'unknown')],
      resolveConfig({ out: path.join(tmp, 'out'), docsFormats: ['docx', 'md'] }, tmp),
      deps,
    );
    expect(seen).toEqual([
      { kind: 'unknown', docs: ['docx', 'md'] },
      { kind: 'doc', docs: ['md'] },
    ]);
    expect(report.exported.map((e) => e.format)).toEqual(['docx', 'md']);
    expect(report.failed).toEqual([]);
  });

  it('does not retry what cannot succeed (unsafe path)', async () => {
    let attempts = 0;
    const { deps } = harness((_page, d) => {
      attempts += 1;
      return Promise.resolve({
        uid: d.uid,
        kind: 'doc',
        editorUrl: null,
        outcomes: [
          { status: 'failed', format: 'docx', error: 'UnsafePathError', retryable: false },
        ],
      });
    });
    const report = await runDocsExport([doc('x')], config(), deps);
    expect(attempts).toBe(1);
    expect(report.failed[0]?.attempts).toBe(1);
  });

  it('after 3 failed documents in a row: abort when the user (or non-interactive) says stop', async () => {
    const asked: number[] = [];
    const { deps } = harness((_page, d) => Promise.resolve(failed(d)), {
      onConsecutiveFailures: (count) => {
        asked.push(count);
        return Promise.resolve(false);
      },
    });
    const report = await runDocsExport(
      [doc('a'), doc('b'), doc('c'), doc('d'), doc('e')],
      config(),
      deps,
    );
    expect(asked).toEqual([3]);
    expect(report.failed.map((f) => f.uid)).toEqual(['v~a', 'v~b', 'v~c']);
    expect(report.aborted?.reason).toMatch(/3 documents in a row failed/);
    expect(report.notAttempted).toBe(2);
  });

  it('after 3 failed documents in a row: continue resets the count', async () => {
    const asked: number[] = [];
    const { deps } = harness((_page, d) => Promise.resolve(failed(d)), {
      onConsecutiveFailures: (count) => {
        asked.push(count);
        return Promise.resolve(true);
      },
    });
    const report = await runDocsExport(
      ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => doc(id)),
      config(),
      deps,
    );
    expect(asked).toEqual([3, 3]);
    expect(report.aborted).toBeNull();
    expect(report.failed).toHaveLength(6);
  });

  it('records a queue entry with an unsafe path as failed, without opening the browser', async () => {
    const { deps, log } = harness(() => Promise.reject(new Error('must not be called')));
    const report = await runDocsExport(
      [{ ...doc('evil'), relativePath: '../../outside' }],
      config(),
      deps,
    );
    expect(log.sessions).toBe(0);
    expect(report.failed).toEqual([
      {
        uid: 'v~evil',
        kind: 'doc',
        format: null,
        attempts: 0,
        error: 'UnsafePathError: document path contains an unsafe path segment',
      },
    ]);
  });

  it('a needed login that cannot happen ends phase 2 without throwing', async () => {
    const { deps, log } = harness((_page, d) =>
      d.linkId === 'b'
        ? Promise.reject(new LoginRequiredError('log in first'))
        : Promise.resolve(exported(d)),
    );
    const report = await runDocsExport([doc('a'), doc('b'), doc('c')], config(), deps);
    expect(report.aborted).toEqual({ reason: 'log in first' });
    expect(report.exported).toHaveLength(1);
    expect(report.notAttempted).toBe(2);
    expect(log.closed).toBe(1);
  });

  it('a browser that cannot start ends phase 2 with the install hint', async () => {
    const { deps } = harness((_page, d) => Promise.resolve(exported(d)), {
      openSession: () => Promise.reject(new BrowserLaunchError('install chromium')),
    });
    const report = await runDocsExport([doc('a')], config(), deps);
    expect(report.aborted).toEqual({ reason: 'install chromium' });
    expect(report.notAttempted).toBe(1);
  });

  it('never opens the browser when every document is already exported (resume)', async () => {
    const cfg = config();
    const d = doc('done');
    const target = baseTargetPath(cfg.outDir, d, 'docx');
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, 'abc');
    await writeSidecar(
      target,
      buildSidecar({
        doc: d,
        kind: 'doc',
        format: 'docx',
        bytes: 3,
        sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
        exportedAt: new Date(),
        editorUrl: 'https://docs.proton.me/doc',
        toolVersion: 't',
      }),
    );
    const { deps, log } = harness(() => Promise.reject(new Error('must not be called')));
    const report = await runDocsExport([{ ...d, kind: 'unknown' }], cfg, deps);
    expect(log.sessions).toBe(0);
    expect(log.sleeps).toEqual([]);
    expect(report.skipped).toEqual([
      {
        uid: d.uid,
        kind: 'doc',
        format: 'docx',
        reason: 'already-exported',
        file: 'my-files/done.docx',
      },
    ]);
  });
});

describe('unit test guard', () => {
  it('points Playwright at a missing browser folder so no unit test can reach Proton', () => {
    expect(process.env.PLAYWRIGHT_BROWSERS_PATH).toContain('never-launch-a-browser');
  });
});

const crashed = (d: QueuedDocument): DocumentExportResult => ({
  uid: d.uid,
  kind: d.kind,
  editorUrl: 'https://docs.proton.me/doc',
  outcomes: [
    {
      status: 'failed',
      format: 'docx',
      error: 'Error: page.goto: Target page, context or browser has been closed',
      retryable: true,
    },
  ],
});

describe('runDocsExport: browser closed or crashed', () => {
  it("recognises Playwright's wording for a browser that went away", () => {
    expect(looksLikeBrowserGone('page.goto: Target page, context or browser has been closed')).toBe(
      true,
    );
    expect(looksLikeBrowserGone('browserContext.newPage: Browser has been closed.')).toBe(true);
    expect(looksLikeBrowserGone('Error: browser has disconnected')).toBe(true);
    expect(looksLikeBrowserGone('Protocol error: Target closed')).toBe(true);
    expect(looksLikeBrowserGone('Error: Page crashed')).toBe(true);
    expect(looksLikeBrowserGone('EditorStepError: no download within 120 s')).toBe(false);
  });

  it('relaunches with the same profile and continues the document; counts as one attempt', async () => {
    let calls = 0;
    const { deps, log } = harness((_page, d) => {
      calls += 1;
      return Promise.resolve(calls === 1 ? crashed(d) : exported(d));
    });
    const notices: string[] = [];
    deps.onNotice = (message) => notices.push(message);
    const report = await runDocsExport([doc('a')], config(), deps);
    expect(report.exported).toHaveLength(1);
    expect(report.failed).toEqual([]);
    expect(report.aborted).toBeNull();
    expect(report.browserRelaunches).toBe(1);
    expect(log.sessions).toBe(2);
    expect(log.detached).toBe(1);
    // The relaunch reuses the profile of the crashed session; only the final close disposes it.
    expect(log.reusedProfiles).toEqual([undefined, '/x']);
    expect(log.disposed).toBe(1);
    // No backoff wait before the relaunch.
    expect(log.sleeps).toEqual([]);
    expect(notices.join('\n')).toMatch(/closed or crashed \(attempt 1 of 3\); restarting/);
    // Blocked requests of both sessions are summed.
    expect(report.blockedRequests).toBe(8);
  });

  it('a session that reports itself disconnected is relaunched too', async () => {
    let calls = 0;
    const { deps, log } = harness((_page, d) => {
      calls += 1;
      if (calls === 1) {
        log.disconnectCurrent = true;
        return Promise.resolve(failed(d));
      }
      return Promise.resolve(exported(d));
    });
    const report = await runDocsExport([doc('a')], config(), deps);
    expect(report.exported).toHaveLength(1);
    expect(log.sessions).toBe(2);
    expect(report.browserRelaunches).toBe(1);
  });

  it('aborts phase 2 after two relaunches in a row without progress', async () => {
    const seen: string[] = [];
    const { deps, log } = harness((_page, d) => {
      seen.push(d.linkId);
      return Promise.resolve(crashed(d));
    });
    const report = await runDocsExport([doc('a'), doc('b')], config(), deps);
    expect(MAX_RELAUNCHES_WITHOUT_PROGRESS).toBe(2);
    expect(seen).toEqual(['a', 'a', 'a']);
    expect(log.sessions).toBe(3);
    expect(report.failed).toHaveLength(1);
    expect(report.failed[0]).toMatchObject({ uid: 'v~a', attempts: 3 });
    expect(report.aborted?.reason).toMatch(/closed or crashed 3 times in a row/);
    expect(report.notAttempted).toBe(1);
    expect(report.browserRelaunches).toBe(2);
    // The kept profile of the last crash is disposed at the end.
    expect(log.disposed).toBe(1);
  });

  it('an attempt with a working browser resets the count', async () => {
    const attempts = new Map<string, number>();
    const { deps, log } = harness((_page, d) => {
      const n = (attempts.get(d.linkId) ?? 0) + 1;
      attempts.set(d.linkId, n);
      return Promise.resolve(n === 1 ? crashed(d) : exported(d));
    });
    const report = await runDocsExport([doc('a'), doc('b'), doc('c')], config(), deps);
    expect(report.exported).toHaveLength(3);
    expect(report.aborted).toBeNull();
    expect(report.browserRelaunches).toBe(3);
    expect(log.sessions).toBe(4);
  });
});

describe('runDocsExport: timeouts from the configuration', () => {
  it('tuningFromConfig maps --editor-timeout and --download-timeout to milliseconds', () => {
    expect(tuningFromConfig({ editorTimeoutSeconds: 600, downloadTimeoutSeconds: 30 })).toEqual({
      readyTimeoutMs: 600_000,
      downloadTimeoutMs: 30_000,
    });
  });

  it('passes the configured timeouts to the exporter; explicit tuning still wins', async () => {
    const seen: unknown[] = [];
    const { deps } = harness((_page, d, _formats, options) => {
      seen.push(options.tuning);
      return Promise.resolve(exported(d));
    });
    const cfg = resolveConfig(
      { out: path.join(tmp, 'out'), nonInteractive: true, editorTimeout: 900, downloadTimeout: 45 },
      tmp,
    );
    await runDocsExport([doc('a')], cfg, deps);
    expect(seen[0]).toMatchObject({ readyTimeoutMs: 900_000, downloadTimeoutMs: 45_000 });
    await runDocsExport([doc('b')], cfg, { ...deps, tuning: { readyTimeoutMs: 5 } });
    expect(seen[1]).toMatchObject({ readyTimeoutMs: 5, downloadTimeoutMs: 45_000 });
  });
});
