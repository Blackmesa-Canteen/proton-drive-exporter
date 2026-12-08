/**
 * Phase 2 against a local mock of the Proton Docs host UI (test/e2e-mock/page/), in headless
 * Chromium. No real Proton is involved. Proves the flow, the click allowlist, the file handling
 * and the guards; it does not prove that the real app behaves like the mock (see HANDOFF.md
 * section 3 for the open questions).
 *
 * Host-specific rules are swapped for the mock: the editor URL points at 127.0.0.1, the origin
 * allowlist is `127.0.0.1` instead of `proton.me`, and the login rule is path based
 * (`127.0.0.1` + `/account.proton.me/...`) instead of the host `account.proton.me`.
 *
 * Needs Playwright's Chromium: `corepack pnpm exec playwright install chromium`. Without it the
 * suite is skipped with a message.
 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { chromium } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { resolveConfig, type ExportConfig, type RawCliOptions } from '../../src/config.js';
import {
  CLICKABLE_TEST_IDS,
  LoginRequiredError,
  SidecarSchema,
  buildEditorUrl,
  openBrowserSession,
  runDocsExport,
  sha256File,
  sidecarPath,
  type DocsExportDeps,
  type ExportTuning,
} from '../../src/docsExport/index.js';
import type { QueuedDocument } from '../../src/takeout/docsQueue.js';
import { startCountingServer, startMockServer, type MockServer } from './server.js';

function chromiumInstalled(): boolean {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

const CHROMIUM = chromiumInstalled();
if (!CHROMIUM) {
  console.warn(
    '[e2e-mock] SKIPPED: Playwright Chromium is not installed. ' +
      'Run "corepack pnpm exec playwright install chromium" once, then "corepack pnpm test:e2e".',
  );
}

let server: MockServer;
let tmp: string;
let outDir: string;
const variants = new Map<string, Record<string, string>>();

function doc(linkId: string, extra: Partial<QueuedDocument> = {}): QueuedDocument {
  return {
    uid: `mockVolume==~${linkId}==`,
    volumeId: 'mockVolume==',
    linkId,
    sectionPath: 'my-files',
    relativePath: `Folder/${linkId}`,
    originalName: linkId,
    kind: 'doc',
    ...extra,
  };
}

function tuning(extra: Partial<ExportTuning> = {}): Partial<ExportTuning> {
  return {
    editorUrlFor: (ids, type) => {
      const base = new URL('/doc', server.origin);
      for (const [key, value] of Object.entries(variants.get(ids.linkId) ?? {})) {
        base.searchParams.set(key, value);
      }
      return buildEditorUrl(ids, type, base.toString());
    },
    loginRules: [{ hostname: '127.0.0.1', pathPattern: /^\/account\.proton\.me(\/|$)/ }],
    loginGraceMs: 5_000,
    readyTimeoutMs: 10_000,
    downloadTimeoutMs: 10_000,
    menuTimeoutMs: 3_000,
    syncTimeoutMs: 3_000,
    settleMs: 200,
    menuDelayMs: 0,
    pollMs: 50,
    frameTimeoutMs: 5_000,
    ...extra,
  };
}

function config(extra: RawCliOptions = {}): ExportConfig {
  return resolveConfig(
    {
      out: outDir,
      headless: true,
      ephemeralProfile: true,
      nonInteractive: true,
      pace: { minSeconds: 1, maxSeconds: 1 },
      ...extra,
    },
    tmp,
  );
}

interface Harness {
  sleeps: number[];
  sessions: number;
  loginCalls: number;
  deps: DocsExportDeps;
}

function harness(
  overrides: Partial<DocsExportDeps> = {},
  allowedHosts: readonly string[] = ['127.0.0.1'],
): Harness {
  const h: Harness = { sleeps: [], sessions: 0, loginCalls: 0, deps: undefined as never };
  h.deps = {
    toolVersion: '0.0.0-e2e',
    sleep: (ms) => {
      h.sleeps.push(ms);
      return Promise.resolve();
    },
    rng: () => 0.5,
    tuning: tuning(),
    openSession: (cfg, options) => {
      h.sessions += 1;
      return openBrowserSession(cfg, { ...options, allowedHosts });
    },
    onLoginRequired: () => {
      h.loginCalls += 1;
      return Promise.reject(new LoginRequiredError('login needed (test)'));
    },
    onConsecutiveFailures: () => Promise.resolve(false),
    ...overrides,
  };
  return h;
}

/** Read-only proof from the mock's own event log: no key, no input, allowlisted clicks only. */
function expectReadOnly(): (string | null)[] {
  const clicks = server.events
    .filter((event) => event.type === 'click')
    .map((event) => event.testId as string | null);
  expect(
    server.events.filter((event) => event.type !== 'click' && event.type !== 'status'),
  ).toEqual([]);
  for (const testId of clicks) {
    expect(testId).not.toBe('download-pdf');
    expect(CLICKABLE_TEST_IDS.has(testId ?? '')).toBe(true);
  }
  return clicks;
}

async function fileMode(file: string): Promise<number> {
  return (await stat(file)).mode & 0o777;
}

describe.skipIf(!CHROMIUM)('phase 2 against the mock Docs page', () => {
  beforeAll(async () => {
    server = await startMockServer();
  });
  afterAll(async () => {
    await server.close();
  });
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'pde-e2e-'));
    outDir = path.join(tmp, 'out');
    server.hits.length = 0;
    server.events.length = 0;
    server.state.loggedIn = false;
    variants.clear();
  });
  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  it('the mock names downloads "<title>.<ext>" like the real app', async () => {
    variants.set('docA', { title: 'Meeting notes' });
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.goto(tuning().editorUrlFor?.(doc('docA'), 'doc') ?? '');
      await page.getByTestId('document-name-dropdown').click();
      await page.getByTestId('dropdown-download').click();
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByTestId('download-docx').click(),
      ]);
      expect(download.suggestedFilename()).toBe('Meeting notes.docx');
    } finally {
      await browser.close();
    }
  });

  it('exports a Doc as docx and md and a Sheet as xlsx, with sidecars', async () => {
    variants.set('docA', { title: 'Meeting notes' });
    variants.set('sheetB', { kind: 'sheet', title: 'Budget 2026' });
    const h = harness();
    const report = await runDocsExport(
      [
        doc('docA', { relativePath: 'Notes/Meeting notes' }),
        doc('sheetB', { kind: 'sheet', relativePath: 'Budget 2026' }),
      ],
      config({ docsFormats: ['docx', 'md'], sheetsFormats: ['xlsx'] }),
      h.deps,
    );

    expect(report.failed).toEqual([]);
    expect(report.aborted).toBeNull();
    expect(report.exported.map((e) => [e.kind, e.format, e.file])).toEqual([
      ['doc', 'docx', 'my-files/Notes/Meeting notes.docx'],
      ['doc', 'md', 'my-files/Notes/Meeting notes.md'],
      ['sheet', 'xlsx', 'my-files/Budget 2026.xlsx'],
    ]);
    const md = path.join(outDir, 'my-files/Notes/Meeting notes.md');
    expect(await readFile(md, 'utf8')).toBe('# Meeting notes\n\nMock content.\n');
    const docx = await readFile(path.join(outDir, 'my-files/Notes/Meeting notes.docx'));
    expect(docx.subarray(0, 2).toString()).toBe('PK');

    for (const entry of report.exported) {
      const file = path.join(outDir, entry.file);
      expect(await fileMode(file)).toBe(0o600);
      const sidecar = SidecarSchema.parse(JSON.parse(await readFile(sidecarPath(file), 'utf8')));
      expect(sidecar.sha256).toBe(await sha256File(file));
      expect(sidecar).toMatchObject({ uid: entry.uid, format: entry.format, kind: entry.kind });
      expect(sidecar.editorUrl).toContain(`type=${entry.kind}&mode=open&volumeId=`);
      expect(await fileMode(sidecarPath(file))).toBe(0o600);
    }
    expect(await fileMode(path.join(outDir, 'my-files/Notes'))).toBe(0o700);
    // One browser, one pause (pace 1-1 s) between the two documents.
    expect(h.sessions).toBe(1);
    expect(h.sleeps).toEqual([1000]);
    const clicks = expectReadOnly();
    expect(new Set(clicks)).toEqual(
      new Set([
        'document-name-dropdown',
        'dropdown-download',
        'download-docx',
        'download-md',
        'download-xlsx',
      ]),
    );
  });

  it('exports only after the realtime status is ready (changes-info-e2e-encrypted)', async () => {
    variants.set('docA', { title: 'Meeting notes' });
    const report = await runDocsExport([doc('docA')], config(), harness().deps);
    expect(report.exported).toHaveLength(1);
    const ready = server.events.find((event) => event.type === 'status');
    const firstClick = server.events.find((event) => event.type === 'click');
    expect(ready).toBeDefined();
    expect(firstClick).toBeDefined();
    // The header (and the menu) is visible 300 ms before the indicator: the click must wait.
    expect(firstClick?.t as number).toBeGreaterThanOrEqual(ready?.t as number);
  });

  it('no status indicator at all: exports after syncTimeoutMs instead of failing', async () => {
    variants.set('noStatus', { status: 'none' });
    const h = harness({ tuning: tuning({ syncTimeoutMs: 1_000 }) });
    const started = Date.now();
    const report = await runDocsExport([doc('noStatus')], config(), h.deps);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
    expect(report.failed).toEqual([]);
    expect(report.exported).toHaveLength(1);
  });

  it('offline or sync error in the status area: a retryable failure at once', async () => {
    variants.set('offline', { status: 'offline' });
    variants.set('syncError', { status: 'error' });
    // A long sync timeout: failing fast proves the indicator was read, not the timeout.
    const h = harness({ tuning: tuning({ syncTimeoutMs: 60_000 }) });
    const started = Date.now();
    const report = await runDocsExport([doc('offline'), doc('syncError')], config(), h.deps);
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(report.exported).toEqual([]);
    expect(report.failed.map((f) => [f.uid, f.attempts, f.error])).toEqual([
      [doc('offline').uid, 3, 'EditorStepError: the editor is offline (network-status-offline)'],
      [
        doc('syncError').uid,
        3,
        'EditorStepError: the editor shows a sync error (changes-info-error)',
      ],
    ]);
    // Nothing was clicked: the menu is never opened on a document that is not in sync.
    expect(expectReadOnly()).toEqual([]);
  });

  it('detects the kind of an unknown document and reopens a Sheet with type=sheet', async () => {
    variants.set('unknownC', { kind: 'sheet', title: 'Plan' });
    const h = harness();
    const report = await runDocsExport(
      [doc('unknownC', { kind: 'unknown', sectionPath: 'devices', relativePath: 'Laptop/Plan' })],
      config(),
      h.deps,
    );
    expect(report.exported.map((e) => [e.kind, e.format, e.file])).toEqual([
      ['sheet', 'xlsx', 'devices/Laptop/Plan.xlsx'],
    ]);
    const types = server.hits
      .filter((hit) => hit.path === '/doc' && hit.params.linkId === 'unknownC')
      .map((hit) => hit.params.type);
    expect(types).toEqual(['doc', 'sheet']);
    const sidecar = SidecarSchema.parse(
      JSON.parse(
        await readFile(sidecarPath(path.join(outDir, 'devices/Laptop/Plan.xlsx')), 'utf8'),
      ),
    );
    expect(sidecar.kind).toBe('sheet');
    expect(sidecar.editorUrl).toContain('type=sheet');
    expectReadOnly();
  });

  it('skips a trashed document and one behind another dialog, with screenshots', async () => {
    variants.set('trashD', { dialog: 'trashed', title: 'Old notes' });
    variants.set('upsellE', { dialog: 'upsell' });
    const h = harness();
    const report = await runDocsExport(
      [doc('trashD'), doc('upsellE')],
      config({ docsFormats: ['docx'] }),
      h.deps,
    );
    expect(report.exported).toEqual([]);
    expect(report.failed).toEqual([]);
    expect(report.skipped.map((s) => [s.reason, s.screenshot])).toEqual([
      ['trashed', '_errors/mockVolume___trashD__.png'],
      ['blocked-by-dialog', '_errors/mockVolume___upsellE__.png'],
    ]);
    const png = path.join(outDir, '_errors/mockVolume___trashD__.png');
    expect((await readFile(png)).subarray(1, 4).toString()).toBe('PNG');
    expect(await fileMode(png)).toBe(0o600);
    expect(await fileMode(path.join(outDir, '_errors'))).toBe(0o700);
    // The menu was never opened, so nothing at all was clicked.
    expect(expectReadOnly()).toEqual([]);
  });

  it('writes no screenshot with --no-screenshots', async () => {
    variants.set('trashD', { dialog: 'trashed' });
    const report = await runDocsExport(
      [doc('trashD')],
      config({ screenshots: false }),
      harness().deps,
    );
    expect(report.skipped).toEqual([
      { uid: doc('trashD').uid, kind: 'doc', format: 'docx', reason: 'trashed' },
    ]);
    expect(existsSync(path.join(outDir, '_errors'))).toBe(false);
  });

  it('never overwrites: a name collision gets a -1 suffix before the extension', async () => {
    variants.set('docA', { title: 'Meeting notes' });
    const existing = path.join(outDir, 'my-files/Notes/Meeting notes.docx');
    await mkdir(path.dirname(existing), { recursive: true });
    await writeFile(existing, 'a real .docx file downloaded by takeout');
    const report = await runDocsExport(
      [doc('docA', { relativePath: 'Notes/Meeting notes' })],
      config(),
      harness().deps,
    );
    expect(report.exported.map((e) => e.file)).toEqual(['my-files/Notes/Meeting notes-1.docx']);
    expect(await readFile(existing, 'utf8')).toBe('a real .docx file downloaded by takeout');
    expect(existsSync(sidecarPath(existing))).toBe(false);
  });

  it('resumes: a second run skips matching exports without opening the browser', async () => {
    variants.set('docA', { title: 'Meeting notes' });
    const queue = [doc('docA', { relativePath: 'Notes/Meeting notes' })];
    const first = await runDocsExport(queue, config(), harness().deps);
    expect(first.exported).toHaveLength(1);
    const pageLoads = server.hits.filter((hit) => hit.path === '/doc').length;

    const again = harness();
    const second = await runDocsExport(queue, config(), again.deps);
    expect(second.exported).toEqual([]);
    expect(second.skipped).toEqual([
      {
        uid: queue[0]?.uid,
        kind: 'doc',
        format: 'docx',
        reason: 'already-exported',
        file: 'my-files/Notes/Meeting notes.docx',
      },
    ]);
    expect(again.sessions).toBe(0);
    expect(server.hits.filter((hit) => hit.path === '/doc')).toHaveLength(pageLoads);

    // A file changed on disk no longer matches its sidecar: exported again, beside it.
    await writeFile(path.join(outDir, 'my-files/Notes/Meeting notes.docx'), 'edited locally');
    const third = await runDocsExport(queue, config(), harness().deps);
    expect(third.exported.map((e) => e.file)).toEqual(['my-files/Notes/Meeting notes-1.docx']);
  });

  it('the origin allowlist blocks requests to any other host', async () => {
    const external = await startCountingServer();
    try {
      variants.set('extF', { external: `${external.origin}/beacon` });
      const report = await runDocsExport([doc('extF')], config(), harness().deps);
      expect(report.exported).toHaveLength(1);
      expect(report.blockedRequests).toBeGreaterThanOrEqual(2);
      expect(external.hits()).toBe(0);

      // Control: the same page with that host allowed does reach it, so the 0 above is real.
      const control = harness({}, ['127.0.0.1', '127.0.0.2']);
      await rm(outDir, { recursive: true, force: true });
      const allowed = await runDocsExport([doc('extF')], config(), control.deps);
      expect(allowed.blockedRequests).toBe(0);
      await expect.poll(() => external.hits()).toBeGreaterThan(0);
    } finally {
      await external.close();
    }
  });

  it('login redirect, non-interactive: phase 2 stops and nothing is typed', async () => {
    variants.set('loginG', { redirect: 'login' });
    // A grace period longer than readyTimeoutMs: only the visible login form can make this a
    // login, so passing proves the form is detected at once.
    const h = harness({ tuning: tuning({ loginGraceMs: 60_000 }) });
    const report = await runDocsExport([doc('loginG'), doc('docA')], config(), h.deps);
    expect(h.loginCalls).toBe(1);
    expect(report.aborted).toEqual({ reason: 'login needed (test)' });
    expect(report.notAttempted).toBe(2);
    expect(report.exported).toEqual([]);
    expect(server.hits.some((hit) => hit.path === '/account.proton.me/login')).toBe(true);
    expectReadOnly();
  });

  it('login redirect, interactive: waits for the user, reloads and continues', async () => {
    variants.set('loginG', { redirect: 'login' });
    const h = harness({
      onLoginRequired: () => {
        h.loginCalls += 1;
        server.state.loggedIn = true; // the user logged in in the browser window
        return Promise.resolve();
      },
    });
    const report = await runDocsExport([doc('loginG')], config(), h.deps);
    expect(h.loginCalls).toBe(1);
    expect(report.aborted).toBeNull();
    expect(report.exported).toHaveLength(1);
  });

  it('an SSO hop through the login host (no form, back after 1 s) is not a login', async () => {
    variants.set('hopH', { redirect: 'bounce', title: 'Hop' });
    variants.set('hopI', { redirect: 'bounce', title: 'Hop again' });
    const h = harness();
    const report = await runDocsExport([doc('hopH'), doc('hopI')], config(), h.deps);
    expect(h.loginCalls).toBe(0);
    expect(report.aborted).toBeNull();
    expect(report.failed).toEqual([]);
    expect(report.exported.map((e) => e.file)).toEqual([
      'my-files/Folder/hopH.docx',
      'my-files/Folder/hopI.docx',
    ]);
    // Both documents really went through the hop.
    expect(server.hits.filter((hit) => hit.path === '/account.proton.me/bounce')).toHaveLength(2);
    expectReadOnly();
  });

  it('an SSO hop right after the editor became ready is not a login either', async () => {
    // The hop starts during the settle time, so the check after readiness sees the login URL.
    variants.set('hopK', { hopafter: '50' });
    const h = harness({ tuning: tuning({ settleMs: 500 }) });
    const report = await runDocsExport([doc('hopK')], config(), h.deps);
    expect(h.loginCalls).toBe(0);
    expect(report.exported.map((e) => e.file)).toEqual(['my-files/Folder/hopK.docx']);
    expect(server.hits.filter((hit) => hit.path === '/account.proton.me/bounce')).toHaveLength(1);
    expectReadOnly();
  });

  it('a login URL without a form that never leaves is a login after the grace period', async () => {
    variants.set('stuckJ', { redirect: 'stuck' });
    const h = harness({ tuning: tuning({ loginGraceMs: 1_500 }) });
    const started = Date.now();
    const report = await runDocsExport([doc('stuckJ')], config(), h.deps);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_500);
    expect(h.loginCalls).toBe(1);
    expect(report.aborted).toEqual({ reason: 'login needed (test)' });
    expect(report.exported).toEqual([]);
    expect(server.hits.some((hit) => hit.path === '/account.proton.me/bounce')).toBe(true);
    expectReadOnly();
  });

  it('retries with backoff, records the failure, and skips a format the menu lacks', async () => {
    variants.set('noDl', { nodownload: '1' });
    variants.set('noOdt', { noodt: '1' });
    const h = harness({ tuning: tuning({ downloadTimeoutMs: 1_000 }) });
    const report = await runDocsExport(
      [doc('noDl'), doc('noOdt')],
      config({ docsFormats: ['docx', 'odt'] }),
      h.deps,
    );
    expect(report.failed.map((f) => [f.format, f.attempts])).toEqual([
      ['docx', 3],
      ['odt', 3],
    ]);
    expect(report.failed[0]?.error).toMatch(/no download within 1 s/);
    expect(report.failed[0]?.screenshot).toBe('_errors/mockVolume___noDl__.png');
    // 30 s and 2 min between attempts, 5 min cool-down, then the normal pause.
    expect(h.sleeps).toEqual([30_000, 120_000, 300_000, 1_000]);
    expect(report.exported.map((e) => e.format)).toEqual(['docx']);
    expect(report.skipped.map((s) => [s.format, s.reason])).toEqual([
      ['odt', 'format-unavailable'],
    ]);
    expectReadOnly();
  });
});
