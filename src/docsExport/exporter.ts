import { chmod, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Page } from 'playwright';

import type { DocsFormat, SheetsFormat } from '../config.js';
import type { DocKind, QueuedDocument } from '../takeout/docsQueue.js';
import type { Logger } from '../util/logger.js';
import {
  UnsafePathError,
  baseTargetPath,
  buildSidecar,
  ensureParentDir,
  errorScreenshotPath,
  findExistingExport,
  placeFile,
  sha256File,
  tempPathFor,
  writeSidecar,
} from './output.js';
import {
  ALL_FORMAT_TEST_IDS,
  DIALOG_SELECTOR,
  DisallowedClickError,
  DOWNLOAD_SUBMENU_TEST_ID,
  NAME_DROPDOWN_TEST_ID,
  STATUS_TEST_IDS,
  TRASHED_TEXT,
  byTestId,
  clickAllowed,
  detectKindFromTestIds,
  formatExtension,
  formatTestId,
  testIdSelector,
  type EditorKind,
  type ExportFormat,
} from './selectors.js';
import { DEFAULT_LOGIN_RULES, buildEditorUrl, isLoginUrl, type LoginRule } from './urls.js';

/** Why a format (or a whole document) was not exported, without being an error. */
export type SkipReason =
  | 'already-exported'
  | 'blocked-by-dialog'
  | 'trashed'
  /** The menu entry is not offered (for example `download-odt` behind a feature flag). */
  | 'format-unavailable';

export type FormatOutcome =
  | {
      status: 'exported';
      format: ExportFormat;
      /** Absolute path of the exported file. */
      file: string;
      bytes: number;
      sha256: string;
    }
  | { status: 'skipped'; format: ExportFormat | null; reason: SkipReason; file?: string }
  | {
      status: 'failed';
      format: ExportFormat | null;
      error: string;
      /** False when trying again cannot help (unsafe target path, refused click). */
      retryable: boolean;
    };

export interface DocumentExportResult {
  uid: string;
  /** The kind after detection; stays `unknown` only if detection never ran or failed. */
  kind: DocKind;
  editorUrl: string | null;
  outcomes: FormatOutcome[];
  /** Error screenshot written for this attempt, if any. */
  screenshot?: string;
}

export interface FormatSelection {
  docs: readonly DocsFormat[];
  sheets: readonly SheetsFormat[];
}

export function formatsFor(kind: EditorKind, formats: FormatSelection): ExportFormat[] {
  return kind === 'doc' ? [...formats.docs] : [...formats.sheets];
}

/** The browser landed on a login page and the user cannot (or did not) log in. Ends phase 2. */
export class LoginRequiredError extends Error {
  override readonly name = 'LoginRequiredError';
}

/** The editor did not become ready, a menu did not open, or a download did not arrive. */
export class EditorStepError extends Error {
  override readonly name = 'EditorStepError';
}

export interface ExportTuning {
  /** Builds the editor URL. Tests point this at the mock page. */
  editorUrlFor: (doc: Pick<QueuedDocument, 'volumeId' | 'linkId'>, type: EditorKind) => string;
  loginRules: readonly LoginRule[];
  /**
   * A page on a login URL without a visible login form (`loginFormSelector`) counts as "login
   * required" only after staying there this long. Proton's apps pass through
   * `account.proton.me` for an SSO handshake (spinner, no form) on navigation; that hop must not
   * count as a login.
   */
  loginGraceMs: number;
  /** A visible match on a login URL means "log in" at once (no grace period). */
  loginFormSelector: string;
  /** Until `document-name-dropdown` is visible (overall, including any login-URL hop). */
  readyTimeoutMs: number;
  /** For `page.waitForEvent('download')`. */
  downloadTimeoutMs: number;
  /** For a menu entry to appear after a click. */
  menuTimeoutMs: number;
  /**
   * After the header is visible: until the status area shows `changes-info-e2e-encrypted` with
   * no connecting/saving spinner. When that does not happen in time, the export goes on anyway
   * (after `settleMs`).
   */
  syncTimeoutMs: number;
  /** Extra time after readiness for late modals to appear. */
  settleMs: number;
  /** Short pause between menu clicks (menu animation). */
  menuDelayMs: number;
  pollMs: number;
  /** For child frames (the editor iframe) to finish loading; not fatal. */
  frameTimeoutMs: number;
}

export const DEFAULT_TUNING: Readonly<ExportTuning> = {
  editorUrlFor: (doc, type) => buildEditorUrl(doc, type),
  loginRules: DEFAULT_LOGIN_RULES,
  loginGraceMs: 20_000,
  // ASSUMPTION (unverified against the real account.proton.me): the sign-in form has a password
  // field, a username field (`name="username"` or `#username`) or `form[name="loginForm"]`. If none
  // matches, a real login page is still detected, after `loginGraceMs`.
  loginFormSelector:
    'input[type="password"], input[name="username"], #username, form[name="loginForm"]',
  // Real documents can take a while to decrypt and render.
  readyTimeoutMs: 120_000,
  downloadTimeoutMs: 120_000,
  menuTimeoutMs: 10_000,
  syncTimeoutMs: 20_000,
  // Short: the realtime status (syncTimeoutMs) is the real signal; this only catches late modals.
  settleMs: 300,
  menuDelayMs: 300,
  pollMs: 250,
  frameTimeoutMs: 30_000,
};

export interface ExportDocumentOptions {
  outDir: string;
  screenshots: boolean;
  toolVersion: string;
  /**
   * Called when the page is on a login URL. Resolve once the user has logged in in the browser
   * window (the page is then reloaded); throw `LoginRequiredError` when that is not possible.
   */
  onLoginRequired: () => Promise<void>;
  logger?: Logger;
  now?: () => Date;
  tuning?: Partial<ExportTuning>;
}

type EditorState = 'ready' | 'trashed' | 'blocked-by-dialog';

async function anyVisible(page: Page, selector: string): Promise<boolean> {
  return (await page.locator(selector).filter({ visible: true }).count()) > 0;
}

/** Visible modal before the menu is opened. Native `<dialog>` and alertdialogs count too. */
const MODAL_SELECTOR = `${DIALOG_SELECTOR}, [role="alertdialog"], dialog[open]`;

async function blockingState(page: Page): Promise<EditorState | null> {
  const modals = page.locator(MODAL_SELECTOR).filter({ visible: true });
  if ((await modals.count()) === 0) return null;
  if ((await modals.filter({ hasText: TRASHED_TEXT }).count()) > 0) return 'trashed';
  return 'blocked-by-dialog';
}

async function waitForFrames(page: Page, tuning: ExportTuning): Promise<void> {
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    await frame.waitForLoadState('load', { timeout: tuning.frameTimeoutMs }).catch(() => undefined);
  }
}

/** Like `anyVisible`, but false while the page is between documents (navigation in progress). */
async function anyVisibleNow(page: Page, selector: string): Promise<boolean> {
  try {
    return await anyVisible(page, selector);
  } catch {
    return false;
  }
}

/**
 * Login check for one poll. Returns `null` when the page is not on a login URL, `'login'` when it
 * shows a login form or has stayed on a login URL for `loginGraceMs` (since `since`), and
 * otherwise the time it first entered the login URL (a transient SSO hop so far).
 */
async function checkLogin(
  page: Page,
  tuning: ExportTuning,
  since: number | null,
): Promise<'login' | number | null> {
  if (!isLoginUrl(page.url(), tuning.loginRules)) return null;
  if (await anyVisibleNow(page, tuning.loginFormSelector)) return 'login';
  const first = since ?? Date.now();
  return Date.now() - first >= tuning.loginGraceMs ? 'login' : first;
}

const statusSelector = (key: keyof typeof STATUS_TEST_IDS) => testIdSelector(STATUS_TEST_IDS[key]);

/**
 * After the header is visible: waits until the realtime connection is ready
 * (`changes-info-e2e-encrypted` visible, no connecting or saving spinner), so pending updates are
 * in the document before it is exported. `'timeout'` when that does not happen within
 * `syncTimeoutMs` (offline/limited state, changed markup): the caller goes on anyway. `'left'`
 * when the page went to a login URL meanwhile, `'blocked'` when a modal is open (the caller
 * reports it). A visible sync error or offline indicator is a retryable failure at once.
 */
async function waitForSync(
  page: Page,
  tuning: ExportTuning,
): Promise<'synced' | 'timeout' | 'left' | 'blocked'> {
  const until = Date.now() + tuning.syncTimeoutMs;
  for (;;) {
    if (isLoginUrl(page.url(), tuning.loginRules)) return 'left';
    if ((await blockingState(page)) !== null) return 'blocked';
    if (await anyVisibleNow(page, statusSelector('error'))) {
      throw new EditorStepError(`the editor shows a sync error (${STATUS_TEST_IDS.error})`);
    }
    if (await anyVisibleNow(page, statusSelector('offline'))) {
      throw new EditorStepError(`the editor is offline (${STATUS_TEST_IDS.offline})`);
    }
    if (
      (await anyVisibleNow(page, statusSelector('ready'))) &&
      !(await anyVisibleNow(page, statusSelector('connecting'))) &&
      !(await anyVisibleNow(page, statusSelector('saving')))
    ) {
      return 'synced';
    }
    if (Date.now() > until) return 'timeout';
    await page.waitForTimeout(tuning.pollMs);
  }
}

/**
 * Polls until the editor is ready, a modal blocks it, or a login is needed.
 * Readiness = visible `document-name-dropdown` (the real header renders it only after the
 * document was decrypted and the editor initialised), child frames loaded, the realtime status
 * ready (`waitForSync`), then a short settle time during which a late modal still counts as
 * blocking.
 *
 * Login: a login URL with a visible login form is a login at once. A login URL without a form is
 * first treated as Proton's SSO hop through `account.proton.me` (it lands back on the editor by
 * itself); only a page that stays on a login URL for `loginGraceMs` is a login. The same rule
 * applies after readiness: a hop then sends the loop back to waiting for the editor.
 * `readyTimeoutMs` bounds the whole wait.
 */
async function waitForEditor(
  page: Page,
  tuning: ExportTuning,
  logger?: Logger,
): Promise<EditorState | 'login'> {
  const deadline = Date.now() + tuning.readyTimeoutMs;
  let loginSince: number | null = null;
  for (;;) {
    const login = await checkLogin(page, tuning, loginSince);
    if (login === 'login') return 'login';
    loginSince = login;
    if (loginSince === null) {
      const blocked = await blockingState(page);
      if (blocked !== null) return blocked;
      if (await anyVisible(page, testIdSelector(NAME_DROPDOWN_TEST_ID))) {
        await waitForFrames(page, tuning);
        const sync = await waitForSync(page, tuning);
        if (sync === 'timeout') {
          logger?.debug(
            `no ready realtime status within ${tuning.syncTimeoutMs / 1000} s; exporting anyway`,
          );
        }
        if (tuning.settleMs > 0) await page.waitForTimeout(tuning.settleMs);
        if (!isLoginUrl(page.url(), tuning.loginRules)) {
          return (await blockingState(page)) ?? 'ready';
        }
        // On a login URL after readiness: checked by the same rule on the next pass.
        continue;
      }
    }
    if (Date.now() > deadline) {
      throw new EditorStepError(
        `the editor did not show ${NAME_DROPDOWN_TEST_ID} within ${tuning.readyTimeoutMs / 1000} s` +
          (loginSince !== null ? ' (the page was on a login URL without a login form)' : ''),
      );
    }
    await page.waitForTimeout(tuning.pollMs);
  }
}

/** Navigates to `url` and waits for the editor; a login page pauses for the user, then reloads. */
async function openEditor(
  page: Page,
  url: string,
  options: ExportDocumentOptions,
  tuning: ExportTuning,
): Promise<EditorState> {
  for (;;) {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: tuning.readyTimeoutMs });
    const state = await waitForEditor(page, tuning, options.logger);
    if (state !== 'login') return state;
    options.logger?.debug('the browser is on a login page');
    await options.onLoginRequired();
  }
}

/**
 * Opens the document menu and the Download submenu unless they are already open, then waits for
 * `formatId`. Returns false when the submenu is open but does not offer `formatId`.
 */
async function openDownloadMenu(
  page: Page,
  tuning: ExportTuning,
  formatId: string | null,
): Promise<boolean> {
  const anyFormat = ALL_FORMAT_TEST_IDS.map(testIdSelector).join(', ');
  const target = formatId === null ? anyFormat : testIdSelector(formatId);
  if (await anyVisible(page, target)) return true;
  if (!(await anyVisible(page, testIdSelector(DOWNLOAD_SUBMENU_TEST_ID)))) {
    await clickAllowed(page, NAME_DROPDOWN_TEST_ID, tuning.menuTimeoutMs);
    await byTestId(page, DOWNLOAD_SUBMENU_TEST_ID)
      .first()
      .waitFor({ state: 'visible', timeout: tuning.menuTimeoutMs });
    if (tuning.menuDelayMs > 0) await page.waitForTimeout(tuning.menuDelayMs);
  }
  if (!(await anyVisible(page, anyFormat))) {
    await clickAllowed(page, DOWNLOAD_SUBMENU_TEST_ID, tuning.menuTimeoutMs);
  }
  try {
    await page.locator(target).filter({ visible: true }).first().waitFor({
      state: 'visible',
      timeout: tuning.menuTimeoutMs,
    });
    return true;
  } catch (error) {
    if (formatId !== null && (await anyVisible(page, anyFormat))) return false;
    throw new EditorStepError(
      `the Download submenu did not open (${error instanceof Error ? error.name : 'error'})`,
    );
  }
}

/** Kind from the format entries visible in the open Download submenu. */
async function detectKind(page: Page, tuning: ExportTuning): Promise<EditorKind | 'unknown'> {
  await openDownloadMenu(page, tuning, null);
  const present: string[] = [];
  for (const id of ALL_FORMAT_TEST_IDS) {
    if (await anyVisible(page, testIdSelector(id))) present.push(id);
  }
  return detectKindFromTestIds(present);
}

async function writeScreenshot(
  page: Page,
  options: ExportDocumentOptions,
  uid: string,
): Promise<string | undefined> {
  if (!options.screenshots) return undefined;
  const file = errorScreenshotPath(options.outDir, uid);
  try {
    const image = await page.screenshot();
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, image, { mode: 0o600 });
    await chmod(file, 0o600);
    return file;
  } catch (error) {
    options.logger?.debug({ error: String(error) }, 'could not write the error screenshot');
    return undefined;
  }
}

async function downloadFormat(
  page: Page,
  doc: QueuedDocument,
  kind: EditorKind,
  format: ExportFormat,
  editorUrl: string,
  options: ExportDocumentOptions,
  tuning: ExportTuning,
): Promise<FormatOutcome> {
  const testId = formatTestId(kind, format);
  const base = baseTargetPath(options.outDir, doc, format);
  if (!(await openDownloadMenu(page, tuning, testId))) {
    return { status: 'skipped', format, reason: 'format-unavailable' };
  }

  const downloadEvent = page.waitForEvent('download', { timeout: tuning.downloadTimeoutMs });
  downloadEvent.catch(() => undefined);
  await clickAllowed(page, testId, tuning.menuTimeoutMs);
  let download;
  try {
    download = await downloadEvent;
  } catch (error) {
    throw new EditorStepError(
      `no download within ${tuning.downloadTimeoutMs / 1000} s (${error instanceof Error ? error.name : 'error'})`,
    );
  }

  await ensureParentDir(base);
  const temp = tempPathFor(base);
  let file: string;
  try {
    await download.saveAs(temp);
    const failure = await download.failure();
    if (failure !== null) throw new EditorStepError(`the download failed: ${failure}`);
    file = await placeFile(temp, base);
  } finally {
    await rm(temp, { force: true });
  }

  const suggested = download.suggestedFilename();
  if (!suggested.toLowerCase().endsWith(`.${formatExtension(format)}`)) {
    options.logger?.debug({ suggested, format }, 'download name has an unexpected extension');
  }
  const bytes = (await stat(file)).size;
  const sha256 = await sha256File(file);
  await writeSidecar(
    file,
    buildSidecar({
      doc,
      kind,
      format,
      bytes,
      sha256,
      exportedAt: (options.now ?? (() => new Date()))(),
      editorUrl,
      toolVersion: options.toolVersion,
    }),
  );
  options.logger?.debug({ uid: doc.uid, file, bytes }, 'exported');
  return { status: 'exported', format, file, bytes, sha256 };
}

/** Formats of `kind` already exported (resume) and the ones still to do. */
export async function splitByResume(
  outDir: string,
  doc: QueuedDocument,
  formats: readonly ExportFormat[],
): Promise<{ done: FormatOutcome[]; pending: ExportFormat[] }> {
  const done: FormatOutcome[] = [];
  const pending: ExportFormat[] = [];
  for (const format of formats) {
    const existing = await findExistingExport(outDir, doc, format);
    if (existing === null) pending.push(format);
    else done.push({ status: 'skipped', format, reason: 'already-exported', file: existing.file });
  }
  return { done, pending };
}

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message.split('\n')[0] ?? ''}`;
  return String(error);
}

/**
 * Exports one queued Doc or Sheet in every requested format through the real editor
 * (PLAN.md 3.2). Read-only: navigation plus clicks on allowlisted test ids, no keyboard.
 *
 * - Resume: a format whose sidecar exists and whose file still matches its sha256 is skipped
 *   with `already-exported`.
 * - `unknown` kind: opened with `type=doc`, kind read from the Download submenu, and reloaded
 *   with `type=sheet` if it is a Sheet (ASSUMPTION: the editor shows the right menu either way).
 * - A visible modal before the menu is opened skips the document (`trashed` when it says
 *   "is in trash", `blocked-by-dialog` otherwise), with a screenshot if enabled.
 * - Errors are returned as `failed` outcomes (the caller retries); `LoginRequiredError` and
 *   programming errors are thrown.
 */
export async function exportDocument(
  page: Page,
  doc: QueuedDocument,
  formats: FormatSelection,
  options: ExportDocumentOptions,
): Promise<DocumentExportResult> {
  const tuning: ExportTuning = { ...DEFAULT_TUNING, ...options.tuning };
  const result: DocumentExportResult = {
    uid: doc.uid,
    kind: doc.kind,
    editorUrl: null,
    outcomes: [],
  };
  let pending: ExportFormat[] | null = null;

  const skipAll = async (reason: SkipReason) => {
    const screenshot = await writeScreenshot(page, options, doc.uid);
    if (screenshot !== undefined) result.screenshot = screenshot;
    for (const format of pending ?? [null])
      result.outcomes.push({ status: 'skipped', format, reason });
    options.logger?.debug({ uid: doc.uid, reason }, 'document skipped');
    return result;
  };

  try {
    if (doc.kind !== 'unknown') {
      // Resume, which also validates the target paths before the browser does anything.
      const split = await splitByResume(options.outDir, doc, formatsFor(doc.kind, formats));
      result.outcomes.push(...split.done);
      if (split.pending.length === 0) return result;
      pending = split.pending;
    } else {
      baseTargetPath(options.outDir, doc, 'docx');
    }

    let kind: EditorKind = doc.kind === 'unknown' ? 'doc' : doc.kind;
    let url = tuning.editorUrlFor(doc, kind);
    result.editorUrl = url;
    let state = await openEditor(page, url, options, tuning);
    if (state !== 'ready') return await skipAll(state);

    if (pending === null) {
      const detected = await detectKind(page, tuning);
      if (detected === 'unknown') {
        throw new EditorStepError('could not tell from the Download menu whether this is a Doc');
      }
      kind = detected;
      result.kind = detected;
      options.logger?.debug({ uid: doc.uid, kind }, 'kind detected from the Download menu');
      const split = await splitByResume(options.outDir, doc, formatsFor(kind, formats));
      result.outcomes.push(...split.done);
      if (split.pending.length === 0) return result;
      pending = split.pending;
      for (const format of pending) baseTargetPath(options.outDir, doc, format);
      if (kind === 'sheet') {
        url = tuning.editorUrlFor(doc, 'sheet');
        result.editorUrl = url;
        state = await openEditor(page, url, options, tuning);
        if (state !== 'ready') return await skipAll(state);
      }
    }

    const remaining = [...pending];
    try {
      while (remaining.length > 0) {
        const format = remaining[0] as ExportFormat;
        result.outcomes.push(await downloadFormat(page, doc, kind, format, url, options, tuning));
        remaining.shift();
      }
    } catch (error) {
      // Only the formats not yet exported count as failed.
      pending = remaining;
      throw error;
    }
    return result;
  } catch (error) {
    if (error instanceof LoginRequiredError) throw error;
    const message = describeError(error);
    const retryable = !(error instanceof UnsafePathError || error instanceof DisallowedClickError);
    options.logger?.debug({ uid: doc.uid, error: message }, 'export attempt failed');
    const screenshot = await writeScreenshot(page, options, doc.uid);
    if (screenshot !== undefined) result.screenshot = screenshot;
    for (const format of pending ?? [null]) {
      result.outcomes.push({ status: 'failed', format, error: message, retryable });
    }
    return result;
  }
}
