import { chmod, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Frame, Page } from 'playwright';

import type { DocsFormat, SheetsFormat } from '../config.js';
import type { DocKind, QueuedDocument } from '../takeout/docsQueue.js';
import type { Logger } from '../util/logger.js';
import { contentFingerprint, fingerprintAlgorithm } from './fingerprint.js';
import {
  UnsafePathError,
  baseTargetPath,
  buildSidecar,
  discardDuplicateExport,
  reexportResult,
  type ExistingExport,
  ensureParentDir,
  errorScreenshotPath,
  scanExistingExports,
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
  HEADER_READY_TEST_IDS,
  NAME_DROPDOWN_TEST_ID,
  SHEETS_DOWNLOAD_MENU_NAME,
  SHEETS_FILE_MENU_NAME,
  SHEETS_FORMAT_MENU_NAMES,
  SHEETS_MENUBAR_ROLE,
  STATUS_TEST_IDS,
  TRASHED_TEXT,
  byRoleName,
  byTestId,
  clickAllowed,
  clickAllowedByName,
  detectKindFromHeaderTestIds,
  detectKindFromTestIds,
  formatExtension,
  formatTestId,
  hoverAllowedByName,
  pickEditorFrame,
  sheetsFormatMenuName,
  testIdSelector,
  type EditorKind,
  type ExportFormat,
  type FrameCandidate,
  type MenuRole,
} from './selectors.js';
import { DEFAULT_LOGIN_RULES, buildEditorUrl, isLoginUrl, type LoginRule } from './urls.js';

/** Why a format (or a whole document) was not exported, without being an error. */
export type SkipReason =
  | 'already-exported'
  | 'blocked-by-dialog'
  | 'trashed'
  /** The menu entry is not offered (for example `download-odt` behind a feature flag). */
  | 'format-unavailable'
  /**
   * Exported again because Proton's `modificationTime` was newer, but byte-identical to the
   * earlier export: the new copy was discarded and the earlier sidecar's time updated.
   */
  | 'content-unchanged';

export type FormatOutcome =
  | {
      status: 'exported';
      format: ExportFormat;
      /** Absolute path of the exported file. */
      file: string;
      bytes: number;
      sha256: string;
      /**
       * Set when this is a re-export: the document changed in Proton after this earlier, intact
       * export (absolute path), which is kept.
       */
      previousFile?: string;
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
  /**
   * Until the editor header is visible: `document-name-dropdown` (Doc) or `sheet-name-input`
   * (Sheet); overall, including any login-URL hop.
   */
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
  /**
   * For child frames (the editor iframe) to finish loading (not fatal), and for the Sheets editor
   * frame with its File menu to be found (fatal for a Sheet).
   */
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

/** Selector of the header test ids that mean "editor ready": a Doc's dropdown or a Sheet's title. */
const HEADER_READY_SELECTOR = HEADER_READY_TEST_IDS.map(testIdSelector).join(', ');

/**
 * Polls until the editor is ready, a modal blocks it, or a login is needed.
 * Readiness = visible `document-name-dropdown` (Doc) or `sheet-name-input` (Sheet; the Sheets
 * header returns early with a plain title input and has no dropdown). The real header renders
 * either only after the document was decrypted and the editor initialised. Then child frames
 * loaded, the realtime status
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
      if (await anyVisible(page, HEADER_READY_SELECTOR)) {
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
        `the editor did not show ${HEADER_READY_TEST_IDS.join(' or ')} within ` +
          `${tuning.readyTimeoutMs / 1000} s` +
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

/**
 * Kind of the open document from the header: `sheet-name-input` (Sheet) or
 * `document-name-dropdown` (Doc), without any click. Only when both are visible (and so the
 * dropdown is present) the old method is the fallback: open the dropdown's Download submenu and
 * read which format entries it offers.
 */
async function detectKind(page: Page, tuning: ExportTuning): Promise<EditorKind | 'unknown'> {
  const header: string[] = [];
  for (const id of HEADER_READY_TEST_IDS) {
    if (await anyVisible(page, testIdSelector(id))) header.push(id);
  }
  const kind = detectKindFromHeaderTestIds(header);
  if (kind !== 'unknown' || !header.includes(NAME_DROPDOWN_TEST_ID)) return kind;
  await openDownloadMenu(page, tuning, null);
  const present: string[] = [];
  for (const id of ALL_FORMAT_TEST_IDS) {
    if (await anyVisible(page, testIdSelector(id))) present.push(id);
  }
  return detectKindFromTestIds(present);
}

/** Visible menu entries with `role` and exactly `name` in `frame`; 0 when the frame went away. */
async function countMenuEntries(frame: Frame, role: MenuRole, name: string): Promise<number> {
  try {
    return await byRoleName(frame, role, name).filter({ visible: true }).count();
  } catch {
    return 0;
  }
}

/** Whether `frame` has a menubar or a "File" menu entry (menuitem or button). */
async function frameHasMenu(frame: Frame): Promise<boolean> {
  try {
    if ((await frame.getByRole(SHEETS_MENUBAR_ROLE).count()) > 0) return true;
  } catch {
    return false;
  }
  return (
    (await countMenuEntries(frame, 'menuitem', SHEETS_FILE_MENU_NAME)) > 0 ||
    (await countMenuEntries(frame, 'button', SHEETS_FILE_MENU_NAME)) > 0
  );
}

/**
 * The Sheets editor iframe: the child frame on `docs-editor.proton.me`, otherwise the first child
 * frame with a menubar or a "File" entry. Polls up to `frameTimeoutMs` (the editor may render its
 * menu after the host header).
 */
async function findSheetsEditorFrame(page: Page, tuning: ExportTuning): Promise<Frame> {
  const deadline = Date.now() + tuning.frameTimeoutMs;
  for (;;) {
    const frames = page.frames().filter((f) => f !== page.mainFrame() && !f.isDetached());
    const candidates: FrameCandidate[] = frames.map((f) => ({ url: f.url() }));
    let index = pickEditorFrame(candidates);
    if (index === -1) {
      for (const [i, frame] of frames.entries()) {
        (candidates[i] as FrameCandidate).hasMenu = await frameHasMenu(frame);
      }
      index = pickEditorFrame(candidates);
    }
    const frame = frames[index];
    if (frame !== undefined) return frame;
    if (Date.now() > deadline) {
      throw new EditorStepError(
        `no Sheets editor frame with a File menu within ${tuning.frameTimeoutMs / 1000} s`,
      );
    }
    await page.waitForTimeout(tuning.pollMs);
  }
}

/** Role of the Sheets "File" entry: `menuitem`, or `button` as a fallback. Waits for either. */
async function fileMenuRole(frame: Frame, tuning: ExportTuning): Promise<MenuRole> {
  try {
    await byRoleName(frame, 'menuitem', SHEETS_FILE_MENU_NAME)
      .or(byRoleName(frame, 'button', SHEETS_FILE_MENU_NAME))
      .filter({ visible: true })
      .first()
      .waitFor({ state: 'visible', timeout: tuning.menuTimeoutMs });
  } catch (error) {
    throw new EditorStepError(
      `the Sheets editor shows no "${SHEETS_FILE_MENU_NAME}" menu ` +
        `(${error instanceof Error ? error.name : 'error'})`,
    );
  }
  return (await countMenuEntries(frame, 'menuitem', SHEETS_FILE_MENU_NAME)) > 0
    ? 'menuitem'
    : 'button';
}

/** Whether a menuitem with one of `names` is visible now (no waiting). */
async function anyMenuEntryVisible(frame: Frame, names: readonly string[]): Promise<boolean> {
  for (const name of names) {
    if ((await countMenuEntries(frame, 'menuitem', name)) > 0) return true;
  }
  return false;
}

/** Waits up to `timeoutMs` (> 0) for a visible menuitem with one of `names`; false on timeout. */
async function waitForMenuEntry(
  frame: Frame,
  names: readonly string[],
  timeoutMs: number,
): Promise<boolean> {
  const [first, ...rest] = names.map((name) => byRoleName(frame, 'menuitem', name));
  if (first === undefined) return false;
  const any = rest.reduce((locator, next) => locator.or(next), first);
  try {
    await any.filter({ visible: true }).first().waitFor({ state: 'visible', timeout: timeoutMs });
    return true;
  } catch {
    return false;
  }
}

/**
 * Sheets: opens File > Download in the editor frame unless it is already open, then waits for
 * the entry `formatName`. Clicks "File" (menuitem, or button as a fallback), then "Download";
 * when the format entries do not appear after that click, hovers "Download" once (a submenu that
 * opens on hover only). Returns false when the submenu is open but does not offer `formatName`.
 */
async function openSheetsDownloadMenu(
  frame: Frame,
  tuning: ExportTuning,
  formatName: string,
): Promise<boolean> {
  const formatNames = Object.values(SHEETS_FORMAT_MENU_NAMES);
  if (await anyMenuEntryVisible(frame, [formatName])) return true;
  if (!(await anyMenuEntryVisible(frame, [SHEETS_DOWNLOAD_MENU_NAME]))) {
    const role = await fileMenuRole(frame, tuning);
    await clickAllowedByName(frame, role, SHEETS_FILE_MENU_NAME, tuning.menuTimeoutMs);
    if (!(await waitForMenuEntry(frame, [SHEETS_DOWNLOAD_MENU_NAME], tuning.menuTimeoutMs))) {
      throw new EditorStepError(`the Sheets "${SHEETS_FILE_MENU_NAME}" menu did not open`);
    }
    if (tuning.menuDelayMs > 0) await frame.waitForTimeout(tuning.menuDelayMs);
  }
  if (!(await anyMenuEntryVisible(frame, formatNames))) {
    await clickAllowedByName(frame, 'menuitem', SHEETS_DOWNLOAD_MENU_NAME, tuning.menuTimeoutMs);
    if (!(await waitForMenuEntry(frame, formatNames, tuning.menuTimeoutMs))) {
      await hoverAllowedByName(frame, 'menuitem', SHEETS_DOWNLOAD_MENU_NAME, tuning.menuTimeoutMs);
    }
  }
  if (await waitForMenuEntry(frame, [formatName], tuning.menuTimeoutMs)) return true;
  if (await anyMenuEntryVisible(frame, formatNames)) return false;
  throw new EditorStepError(
    `the Sheets "${SHEETS_FILE_MENU_NAME} > ${SHEETS_DOWNLOAD_MENU_NAME}" submenu did not open`,
  );
}

/**
 * Opens the menu that offers `format` and returns the click that starts its download, or null
 * when the menu does not offer it. Doc: the host's title dropdown (test ids). Sheet: the editor
 * iframe's File > Download menu (accessible names).
 */
async function prepareFormatClick(
  page: Page,
  kind: EditorKind,
  format: ExportFormat,
  tuning: ExportTuning,
): Promise<(() => Promise<void>) | null> {
  if (kind === 'doc') {
    const testId = formatTestId(kind, format);
    if (!(await openDownloadMenu(page, tuning, testId))) return null;
    return () => clickAllowed(page, testId, tuning.menuTimeoutMs);
  }
  const name = sheetsFormatMenuName(format);
  const frame = await findSheetsEditorFrame(page, tuning);
  if (!(await openSheetsDownloadMenu(frame, tuning, name))) return null;
  return () => clickAllowedByName(frame, 'menuitem', name, tuning.menuTimeoutMs);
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
  previous: ExistingExport | undefined,
): Promise<FormatOutcome> {
  const base = baseTargetPath(options.outDir, doc, format);
  const choose = await prepareFormatClick(page, kind, format, tuning);
  if (choose === null) {
    return { status: 'skipped', format, reason: 'format-unavailable' };
  }

  // The Sheets editor asks the host page to download, so the event fires on the page either way.
  const downloadEvent = page.waitForEvent('download', { timeout: tuning.downloadTimeoutMs });
  downloadEvent.catch(() => undefined);
  await choose();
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
  const fingerprint = await contentFingerprint(file);
  const now = (options.now ?? (() => new Date()))();
  // The stored fingerprint only when it was made by the same algorithm; otherwise recomputed from
  // the earlier file, so an algorithm change never reads as a change of the document.
  const stored = previous?.sidecar.contentFingerprint;
  const earlier =
    previous === undefined
      ? undefined
      : stored !== undefined && fingerprintAlgorithm(stored) === fingerprintAlgorithm(fingerprint)
        ? stored
        : await contentFingerprint(previous.file).catch(() => undefined);
  if (
    previous !== undefined &&
    earlier !== undefined &&
    reexportResult(earlier, fingerprint) === 'duplicate'
  ) {
    // Only the times moved (Proton's, and the export time inside the file): no second copy; the
    // earlier sidecar takes the new time.
    await discardDuplicateExport(file, previous, doc.modifiedAt, now, earlier);
    options.logger?.debug(
      { uid: doc.uid, file: previous.file },
      'content unchanged; duplicate removed',
    );
    return { status: 'skipped', format, reason: 'content-unchanged', file: previous.file };
  }
  const previousFile = previous?.file;
  await writeSidecar(
    file,
    buildSidecar({
      doc,
      kind,
      format,
      bytes,
      sha256,
      exportedAt: now,
      editorUrl,
      toolVersion: options.toolVersion,
      contentFingerprint: fingerprint,
    }),
  );
  options.logger?.debug(
    { uid: doc.uid, file, bytes, reexport: previousFile !== undefined },
    'exported',
  );
  return {
    status: 'exported',
    format,
    file,
    bytes,
    sha256,
    ...(previousFile !== undefined ? { previousFile } : {}),
  };
}

export interface ResumeSplit {
  /** Formats already exported and up to date: skipped with `already-exported`. */
  done: FormatOutcome[];
  /** Formats still to export. */
  pending: ExportFormat[];
  /**
   * Pending formats whose earlier, intact export is older than the document in Proton
   * (`resumeDecision`): format → that export (file and sidecar), which is kept.
   */
  outdated: Map<ExportFormat, ExistingExport>;
}

/** Formats of `kind` already exported (resume) and the ones still to do. */
export async function splitByResume(
  outDir: string,
  doc: QueuedDocument,
  formats: readonly ExportFormat[],
): Promise<ResumeSplit> {
  const done: FormatOutcome[] = [];
  const pending: ExportFormat[] = [];
  const outdated = new Map<ExportFormat, ExistingExport>();
  for (const format of formats) {
    const scan = await scanExistingExports(outDir, doc, format);
    if (scan.current !== null) {
      done.push({ status: 'skipped', format, reason: 'already-exported', file: scan.current.file });
      continue;
    }
    pending.push(format);
    if (scan.outdated !== null) outdated.set(format, scan.outdated);
  }
  return { done, pending, outdated };
}

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message.split('\n')[0] ?? ''}`;
  return String(error);
}

/**
 * Exports one queued Doc or Sheet in every requested format through the real editor
 * (docs/history/PLAN.md 3.2). Read-only: navigation plus clicks on allowlisted test ids (Doc: the host's title
 * dropdown) or allowlisted menu names (Sheet: File > Download in the editor iframe), no keyboard.
 *
 * - Resume: a format whose sidecar exists and whose file still matches its sha256 is skipped
 *   with `already-exported`, unless the document changed in Proton after that export
 *   (`resumeDecision`): then it is exported again beside it (collision suffix) and the outcome
 *   carries `previousFile`. A re-export with the same size and SHA-256 as the earlier file is
 *   removed again and skipped as `content-unchanged` (the earlier sidecar takes the new time).
 * - `unknown` kind: opened with `type=doc`, kind read from the header (`sheet-name-input` or
 *   `document-name-dropdown`, see `detectKind`), and reloaded with `type=sheet` if it is a Sheet
 *   (ASSUMPTION: a Sheet opened with `type=doc` still renders its header).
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
  let outdated = new Map<ExportFormat, ExistingExport>();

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
      outdated = split.outdated;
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
        throw new EditorStepError('could not tell from the editor header whether this is a Doc');
      }
      kind = detected;
      result.kind = detected;
      options.logger?.debug({ uid: doc.uid, kind }, 'kind detected from the editor header');
      const split = await splitByResume(options.outDir, doc, formatsFor(kind, formats));
      result.outcomes.push(...split.done);
      if (split.pending.length === 0) return result;
      pending = split.pending;
      outdated = split.outdated;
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
        result.outcomes.push(
          await downloadFormat(page, doc, kind, format, url, options, tuning, outdated.get(format)),
        );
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
