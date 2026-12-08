import type { Locator, Page } from 'playwright';

import type { DocsFormat, SheetsFormat } from '../config.js';

/**
 * Every selector phase 2 uses, in one place (PLAN.md section 8: selector drift).
 *
 * Source: the Docs host UI, WebClients applications/docs/src/app/components/document/
 * DocumentLayout/DocumentHeader/DocumentTitleDropdown/DocumentTitleDropdown.tsx, read on
 * 2026-12-08 (HANDOFF.md section 1). The same dropdown serves Docs and Sheets.
 *
 * The browser may click these test ids and nothing else. `clickAllowed` is the only function in
 * src/docsExport that calls `.click()`; ESLint enforces that (eslint.config.js).
 */

/** Opens the document menu (the document title in the editor header). */
export const NAME_DROPDOWN_TEST_ID = 'document-name-dropdown';
/** "Download" entry of the document menu; opens the format submenu. */
export const DOWNLOAD_SUBMENU_TEST_ID = 'dropdown-download';

export type ExportFormat = DocsFormat | SheetsFormat;
export type EditorKind = 'doc' | 'sheet';

export const DOCS_FORMAT_TEST_IDS = {
  docx: 'download-docx',
  odt: 'download-odt',
  html: 'download-html',
  txt: 'download-txt',
  md: 'download-md',
} as const satisfies Record<DocsFormat, string>;

export const SHEETS_FORMAT_TEST_IDS = {
  xlsx: 'download-xlsx',
  csv: 'download-csv',
  tsv: 'download-tsv',
} as const satisfies Record<SheetsFormat, string>;

/** Opens a print dialog in the real app. Never clicked; listed so tests can prove it. */
export const FORBIDDEN_TEST_IDS: readonly string[] = ['download-pdf'];

/** The complete click allowlist. */
export const CLICKABLE_TEST_IDS: ReadonlySet<string> = new Set([
  NAME_DROPDOWN_TEST_ID,
  DOWNLOAD_SUBMENU_TEST_ID,
  ...Object.values(DOCS_FORMAT_TEST_IDS),
  ...Object.values(SHEETS_FORMAT_TEST_IDS),
]);

/**
 * Status indicators in the editor header. OBSERVED ONLY: never clicked, never on the click
 * allowlist. Source: WebClients applications/docs ConnectionStatus.tsx and websocket-status.tsx,
 * read on 2026-12-08 (HANDOFF.md section 1).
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
  constructor(testId: string) {
    super(`Refusing to click "${testId}": not on the click allowlist`);
  }
}

/** Throws unless `testId` is on the click allowlist (and never for `download-pdf`). */
export function assertClickable(testId: string): void {
  if (FORBIDDEN_TEST_IDS.includes(testId) || !CLICKABLE_TEST_IDS.has(testId)) {
    throw new DisallowedClickError(testId);
  }
}

/**
 * The only click in phase 2: a mouse click on the first element with an allowlisted test id.
 * No keyboard input is ever sent.
 */
export async function clickAllowed(page: Page, testId: string, timeoutMs: number): Promise<void> {
  assertClickable(testId);
  await byTestId(page, testId).first().click({ timeout: timeoutMs });
}

export function isDocsFormat(format: string): format is DocsFormat {
  return Object.hasOwn(DOCS_FORMAT_TEST_IDS, format);
}

export function isSheetsFormat(format: string): format is SheetsFormat {
  return Object.hasOwn(SHEETS_FORMAT_TEST_IDS, format);
}

/** Test id of the menu entry that downloads `format` for a document of `kind`. */
export function formatTestId(kind: EditorKind, format: ExportFormat): string {
  if (kind === 'doc' && isDocsFormat(format)) return DOCS_FORMAT_TEST_IDS[format];
  if (kind === 'sheet' && isSheetsFormat(format)) return SHEETS_FORMAT_TEST_IDS[format];
  throw new Error(`format "${format}" is not offered for a ${kind}`);
}

/** File extension the app gives an export in `format` (the format names are the extensions). */
export function formatExtension(format: ExportFormat): string {
  return format;
}

/**
 * Decides the kind from the download test ids that are present in the open submenu. A Docs
 * menu has `download-docx`/`-md`/..., a Sheets menu `download-xlsx`/`-csv`/`-tsv`. Both or
 * neither: `unknown`.
 */
export function detectKindFromTestIds(present: Iterable<string>): EditorKind | 'unknown' {
  const ids = new Set(present);
  const doc = Object.values(DOCS_FORMAT_TEST_IDS).some((id) => ids.has(id));
  const sheet = Object.values(SHEETS_FORMAT_TEST_IDS).some((id) => ids.has(id));
  if (doc && !sheet) return 'doc';
  if (sheet && !doc) return 'sheet';
  return 'unknown';
}

/** Every format test id, for kind detection. */
export const ALL_FORMAT_TEST_IDS: readonly string[] = [
  ...Object.values(DOCS_FORMAT_TEST_IDS),
  ...Object.values(SHEETS_FORMAT_TEST_IDS),
];
