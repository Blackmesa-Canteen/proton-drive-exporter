import type { Frame, Locator, Page } from 'playwright';

import type { DocsFormat, SheetsFormat } from '../config.js';

/**
 * Every selector phase 2 uses, in one place (docs/history/PLAN.md section 8: selector drift).
 *
 * Source: the Docs host UI, WebClients applications/docs/src/app/components/document/
 * DocumentLayout/DocumentHeader/DocumentTitleDropdown/DocumentTitleDropdown.tsx, read on
 * 2026-12-08 (docs/facts.md). For a Doc the header renders `document-name-dropdown` with
 * the Download submenu. For a Sheet it returns early with a plain title input
 * (`sheet-name-input`): no dropdown, no download test ids. A Sheet is downloaded through the
 * Sheets editor's own File menu inside the editor iframe instead, clicked by accessible name
 * (labels from WebClients applications/docs-editor/src/app/Containers/adapters/sheets/
 * sheetsMessages/menus.ts).
 *
 * The browser may click these test ids and menu names and nothing else. `clickAllowed`,
 * `clickAllowedByName` and `hoverAllowedByName` are the only functions in src/docsExport that call
 * `.click()` or `.hover()`; ESLint enforces that (eslint.config.js).
 */

/** Opens the document menu (the document title in the editor header). Docs only. */
export const NAME_DROPDOWN_TEST_ID = 'document-name-dropdown';
/** "Download" entry of the document menu; opens the format submenu. */
export const DOWNLOAD_SUBMENU_TEST_ID = 'dropdown-download';
/**
 * The title input a Sheet's header renders instead of the dropdown. OBSERVED ONLY: a readiness
 * and kind signal, never clicked (clicking it would focus a rename field).
 */
export const SHEET_NAME_INPUT_TEST_ID = 'sheet-name-input';

export type ExportFormat = DocsFormat | SheetsFormat;
export type EditorKind = 'doc' | 'sheet';

export const DOCS_FORMAT_TEST_IDS = {
  docx: 'download-docx',
  odt: 'download-odt',
  html: 'download-html',
  txt: 'download-txt',
  md: 'download-md',
} as const satisfies Record<DocsFormat, string>;

/**
 * The Sheets entries of DocumentTitleDropdown.tsx. Unreachable in the real app (the Sheets header
 * has no dropdown), so they are NOT on the click allowlist; kept only for kind detection from an
 * open Download submenu (the fallback in `detectKind`).
 */
export const SHEETS_FORMAT_TEST_IDS = {
  xlsx: 'download-xlsx',
  csv: 'download-csv',
  tsv: 'download-tsv',
} as const satisfies Record<SheetsFormat, string>;

/** Opens a print dialog in the real app. Never clicked; listed so tests can prove it. */
export const FORBIDDEN_TEST_IDS: readonly string[] = ['download-pdf'];

/** The complete test id click allowlist (Docs host menu only). */
export const CLICKABLE_TEST_IDS: ReadonlySet<string> = new Set([
  NAME_DROPDOWN_TEST_ID,
  DOWNLOAD_SUBMENU_TEST_ID,
  ...Object.values(DOCS_FORMAT_TEST_IDS),
]);

/**
 * Host name of the editor iframe (Docs and Sheets editors). The Sheets File menu is looked for in
 * the child frame on this host first.
 */
export const SHEETS_EDITOR_HOSTNAME = 'docs-editor.proton.me';

/** ARIA roles of the Sheets editor menu (ASSUMPTION: see docs/facts.md (unknowns)). */
export const SHEETS_MENUBAR_ROLE = 'menubar';
export type MenuRole = 'menuitem' | 'button';
/** Role of the menu entries; `button` is the fallback for the top-level "File" entry only. */
export const SHEETS_MENU_ROLES: readonly MenuRole[] = ['menuitem', 'button'];

/** Labels of the Sheets editor's File menu (menus.ts: `menus.file`, `fileMenu.Download`). */
export const SHEETS_FILE_MENU_NAME = 'File';
export const SHEETS_DOWNLOAD_MENU_NAME = 'Download';

/** Format entries of File > Download (menus.ts `fileMenu[...]`). English UI assumed. */
export const SHEETS_FORMAT_MENU_NAMES = {
  xlsx: 'Microsoft Excel (.xlsx)',
  csv: 'Comma Separated Values (.csv)',
  tsv: 'Tab Separated Values (.tsv)',
} as const satisfies Record<SheetsFormat, string>;

/** Entries of the same File menu that must never be clicked. */
export const FORBIDDEN_MENU_NAMES: readonly string[] = ['Print', 'Download logs'];

/** The complete accessible-name click allowlist: exactly these five names. */
export const CLICKABLE_MENU_NAMES: ReadonlySet<string> = new Set([
  SHEETS_FILE_MENU_NAME,
  SHEETS_DOWNLOAD_MENU_NAME,
  ...Object.values(SHEETS_FORMAT_MENU_NAMES),
]);

/**
 * Status indicators in the editor header. OBSERVED ONLY: never clicked, never on the click
 * allowlist. Source: WebClients applications/docs ConnectionStatus.tsx and websocket-status.tsx,
 * read on 2026-12-08 (docs/facts.md). Rendered for Sheets too.
 */
export const STATUS_TEST_IDS = {
  /** Spinner while the realtime connection is being established. */
  connecting: 'network-status-connecting',
  /** Spinner while changes are being saved. */
  saving: 'changes-info-saving',
  /** Realtime connection ConnectedAndReady / Saved: pending updates are applied. */
  ready: 'changes-info-e2e-encrypted',
  offline: 'network-status-offline',
  error: 'changes-info-error',
  limited: 'changes-info-limited',
} as const;
/** Container of the status indicators, and the editor header (observed only, not used yet). */
export const STATUS_CONTAINER_TEST_ID = 'status-container';
export const DOCS_HEADER_TEST_ID = 'docs-header';

/** Every observed-only test id; tests prove none of them is clickable. */
export const OBSERVED_TEST_IDS: readonly string[] = [
  ...Object.values(STATUS_TEST_IDS),
  STATUS_CONTAINER_TEST_ID,
  DOCS_HEADER_TEST_ID,
  SHEET_NAME_INPUT_TEST_ID,
];

/**
 * Any visible element with this role before the menu is opened counts as a blocking modal.
 * Proton's own dropdown menus render with `role="dialog"` too (ASSUMPTION, from the shared
 * Dropdown component), so the check is only meaningful before the first click.
 */
export const DIALOG_SELECTOR = '[role="dialog"]';

/** Text of the uncloseable trashed-document modal ("<name> is in trash"). English UI assumed. */
export const TRASHED_TEXT = /is in trash/i;

export function testIdSelector(testId: string): string {
  if (!/^[a-z0-9-]+$/.test(testId)) throw new Error(`invalid test id "${testId}"`);
  return `[data-testid="${testId}"]`;
}

export function byTestId(page: Page, testId: string): Locator {
  return page.locator(testIdSelector(testId));
}

export class DisallowedClickError extends Error {
  override readonly name = 'DisallowedClickError';
  constructor(target: string) {
    super(`Refusing to click "${target}": not on the click allowlist`);
  }
}

/** Throws unless `testId` is on the click allowlist (and never for `download-pdf`). */
export function assertClickable(testId: string): void {
  if (FORBIDDEN_TEST_IDS.includes(testId) || !CLICKABLE_TEST_IDS.has(testId)) {
    throw new DisallowedClickError(testId);
  }
}

/**
 * Throws unless `name` is one of the five allowlisted menu names and `role` is `menuitem` or
 * `button`. "Print" and "Download logs" are refused explicitly.
 */
export function assertClickableName(role: string, name: string): void {
  if (FORBIDDEN_MENU_NAMES.includes(name) || !CLICKABLE_MENU_NAMES.has(name)) {
    throw new DisallowedClickError(name);
  }
  if (!(SHEETS_MENU_ROLES as readonly string[]).includes(role)) {
    throw new DisallowedClickError(`${role} "${name}"`);
  }
}

/** Exact-name role locator for a menu entry (`exact`: "Download" never matches "Download logs"). */
export function byRoleName(frameOrPage: Page | Frame, role: MenuRole, name: string): Locator {
  return frameOrPage.getByRole(role, { name, exact: true });
}

/**
 * A mouse click on the first element with an allowlisted test id. No keyboard input is ever sent.
 */
export async function clickAllowed(page: Page, testId: string, timeoutMs: number): Promise<void> {
  assertClickable(testId);
  await byTestId(page, testId).first().click({ timeout: timeoutMs });
}

/**
 * A mouse click on the first visible element with `role` and exactly the accessible name `name`,
 * which must be on the menu-name allowlist. No keyboard input is ever sent.
 */
export async function clickAllowedByName(
  frameOrPage: Page | Frame,
  role: MenuRole,
  name: string,
  timeoutMs: number,
): Promise<void> {
  assertClickableName(role, name);
  await byRoleName(frameOrPage, role, name)
    .filter({ visible: true })
    .first()
    .click({ timeout: timeoutMs });
}

/**
 * Moves the mouse over an allowlisted menu entry (for a submenu that opens on hover only). Same
 * allowlist as `clickAllowedByName`; hovering is not typing.
 */
export async function hoverAllowedByName(
  frameOrPage: Page | Frame,
  role: MenuRole,
  name: string,
  timeoutMs: number,
): Promise<void> {
  assertClickableName(role, name);
  await byRoleName(frameOrPage, role, name)
    .filter({ visible: true })
    .first()
    .hover({ timeout: timeoutMs });
}

export function isDocsFormat(format: string): format is DocsFormat {
  return Object.hasOwn(DOCS_FORMAT_TEST_IDS, format);
}

export function isSheetsFormat(format: string): format is SheetsFormat {
  return Object.hasOwn(SHEETS_FORMAT_TEST_IDS, format);
}

/** Test id of the Docs menu entry that downloads `format`. Sheets have no such test id. */
export function formatTestId(kind: EditorKind, format: ExportFormat): string {
  if (kind === 'doc' && isDocsFormat(format)) return DOCS_FORMAT_TEST_IDS[format];
  if (kind === 'sheet' && isSheetsFormat(format)) return SHEETS_FORMAT_TEST_IDS[format];
  throw new Error(`format "${format}" is not offered for a ${kind}`);
}

/** Accessible name of the Sheets File > Download entry for `format`. */
export function sheetsFormatMenuName(format: ExportFormat): string {
  if (isSheetsFormat(format)) return SHEETS_FORMAT_MENU_NAMES[format];
  throw new Error(`format "${format}" is not offered for a sheet`);
}

/** File extension the app gives an export in `format` (the format names are the extensions). */
export function formatExtension(format: ExportFormat): string {
  return format;
}

/**
 * Decides the kind from the download test ids that are present in the open submenu. A Docs
 * menu has `download-docx`/`-md`/..., a Sheets menu `download-xlsx`/`-csv`/`-tsv`. Both or
 * neither: `unknown`. Only the fallback of `detectKind` uses this.
 */
export function detectKindFromTestIds(present: Iterable<string>): EditorKind | 'unknown' {
  const ids = new Set(present);
  const doc = Object.values(DOCS_FORMAT_TEST_IDS).some((id) => ids.has(id));
  const sheet = Object.values(SHEETS_FORMAT_TEST_IDS).some((id) => ids.has(id));
  if (doc && !sheet) return 'doc';
  if (sheet && !doc) return 'sheet';
  return 'unknown';
}

/**
 * Decides the kind from the header test ids that are visible: `document-name-dropdown` alone is
 * a Doc, `sheet-name-input` alone a Sheet. Both or neither: `unknown`.
 */
export function detectKindFromHeaderTestIds(present: Iterable<string>): EditorKind | 'unknown' {
  const ids = new Set(present);
  const doc = ids.has(NAME_DROPDOWN_TEST_ID);
  const sheet = ids.has(SHEET_NAME_INPUT_TEST_ID);
  if (doc && !sheet) return 'doc';
  if (sheet && !doc) return 'sheet';
  return 'unknown';
}

/** Header test ids that mean "the editor header is rendered" (either kind). */
export const HEADER_READY_TEST_IDS: readonly string[] = [
  NAME_DROPDOWN_TEST_ID,
  SHEET_NAME_INPUT_TEST_ID,
];

/** Every format test id, for kind detection. */
export const ALL_FORMAT_TEST_IDS: readonly string[] = [
  ...Object.values(DOCS_FORMAT_TEST_IDS),
  ...Object.values(SHEETS_FORMAT_TEST_IDS),
];

export interface FrameCandidate {
  /** The frame's URL. */
  url: string;
  /** Whether the frame has a `menubar` or a "File" menu entry; unset when not checked yet. */
  hasMenu?: boolean;
}

function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/**
 * Index of the Sheets editor frame among the page's child frames: the first one on `hostname`,
 * otherwise the first one known to have the menu (`hasMenu`), otherwise -1. Pure; the caller
 * checks `hasMenu` only when no frame matches by host name.
 */
export function pickEditorFrame(
  candidates: readonly FrameCandidate[],
  hostname: string = SHEETS_EDITOR_HOSTNAME,
): number {
  const byHost = candidates.findIndex((candidate) => hostnameOf(candidate.url) === hostname);
  if (byHost !== -1) return byHost;
  return candidates.findIndex((candidate) => candidate.hasMenu === true);
}
