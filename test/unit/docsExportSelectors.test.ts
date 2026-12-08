import { describe, expect, it } from 'vitest';

import { DOCS_FORMATS, SHEETS_FORMATS } from '../../src/config.js';
import type { Frame } from 'playwright';

import {
  CLICKABLE_MENU_NAMES,
  CLICKABLE_TEST_IDS,
  DOCS_FORMAT_TEST_IDS,
  DOWNLOAD_SUBMENU_TEST_ID,
  DisallowedClickError,
  FORBIDDEN_MENU_NAMES,
  FORBIDDEN_TEST_IDS,
  HEADER_READY_TEST_IDS,
  NAME_DROPDOWN_TEST_ID,
  OBSERVED_TEST_IDS,
  SHEETS_EDITOR_HOSTNAME,
  SHEETS_FORMAT_MENU_NAMES,
  SHEETS_FORMAT_TEST_IDS,
  SHEET_NAME_INPUT_TEST_ID,
  STATUS_TEST_IDS,
  assertClickable,
  assertClickableName,
  clickAllowedByName,
  detectKindFromHeaderTestIds,
  detectKindFromTestIds,
  formatExtension,
  formatTestId,
  hoverAllowedByName,
  pickEditorFrame,
  sheetsFormatMenuName,
  testIdSelector,
} from '../../src/docsExport/selectors.js';

describe('selectors', () => {
  it('uses the upstream test ids (DocumentTitleDropdown.tsx)', () => {
    expect(NAME_DROPDOWN_TEST_ID).toBe('document-name-dropdown');
    expect(DOWNLOAD_SUBMENU_TEST_ID).toBe('dropdown-download');
    expect(DOCS_FORMAT_TEST_IDS).toEqual({
      docx: 'download-docx',
      odt: 'download-odt',
      html: 'download-html',
      txt: 'download-txt',
      md: 'download-md',
    });
    expect(SHEETS_FORMAT_TEST_IDS).toEqual({
      xlsx: 'download-xlsx',
      csv: 'download-csv',
      tsv: 'download-tsv',
    });
  });

  it('maps every configurable format, and only those', () => {
    expect(Object.keys(DOCS_FORMAT_TEST_IDS).sort()).toEqual([...DOCS_FORMATS].sort());
    expect(Object.keys(SHEETS_FORMAT_TEST_IDS).sort()).toEqual([...SHEETS_FORMATS].sort());
    for (const format of DOCS_FORMATS) expect(formatExtension(format)).toBe(format);
  });

  it('click allowlist: the Docs menu, the submenu and the Docs format entries; never pdf', () => {
    expect([...CLICKABLE_TEST_IDS].sort()).toEqual(
      [
        'document-name-dropdown',
        'dropdown-download',
        'download-docx',
        'download-html',
        'download-md',
        'download-odt',
        'download-txt',
      ].sort(),
    );
    expect(FORBIDDEN_TEST_IDS).toEqual(['download-pdf']);
    expect(CLICKABLE_TEST_IDS.has('download-pdf')).toBe(false);
    for (const id of CLICKABLE_TEST_IDS) expect(() => assertClickable(id)).not.toThrow();
    // The Sheets test ids are unreachable in the real app (no dropdown for Sheets): not clickable.
    const refused = ['download-pdf', 'dropdown-rename', 'dropdown-move-to-trash', ''];
    for (const id of [...refused, ...Object.values(SHEETS_FORMAT_TEST_IDS)]) {
      expect(() => assertClickable(id)).toThrow(DisallowedClickError);
    }
  });

  it('menu-name allowlist: exactly File, Download and the three Sheets formats (menus.ts)', () => {
    expect([...CLICKABLE_MENU_NAMES].sort()).toEqual(
      [
        'File',
        'Download',
        'Microsoft Excel (.xlsx)',
        'Comma Separated Values (.csv)',
        'Tab Separated Values (.tsv)',
      ].sort(),
    );
    expect(SHEETS_FORMAT_MENU_NAMES).toEqual({
      xlsx: 'Microsoft Excel (.xlsx)',
      csv: 'Comma Separated Values (.csv)',
      tsv: 'Tab Separated Values (.tsv)',
    });
    expect(sheetsFormatMenuName('csv')).toBe('Comma Separated Values (.csv)');
    expect(() => sheetsFormatMenuName('docx')).toThrow(/not offered for a sheet/);
    for (const name of CLICKABLE_MENU_NAMES) {
      expect(() => assertClickableName('menuitem', name)).not.toThrow();
      expect(() => assertClickableName('button', name)).not.toThrow();
    }
  });

  it('menu-name allowlist: Print, Download logs and anything else are refused', () => {
    expect(FORBIDDEN_MENU_NAMES).toEqual(['Print', 'Download logs']);
    for (const name of FORBIDDEN_MENU_NAMES) {
      expect(CLICKABLE_MENU_NAMES.has(name)).toBe(false);
      expect(() => assertClickableName('menuitem', name)).toThrow(DisallowedClickError);
    }
    for (const name of ['file', 'download', 'Download ', 'Edit', 'Share', 'Rename', 'xlsx', '']) {
      expect(() => assertClickableName('menuitem', name)).toThrow(DisallowedClickError);
    }
    for (const role of ['link', 'menuitemcheckbox', 'textbox', '']) {
      expect(() => assertClickableName(role, 'File')).toThrow(DisallowedClickError);
    }
  });

  it('clickAllowedByName and hoverAllowedByName refuse before touching the frame', async () => {
    let touched = 0;
    const frame = {
      getByRole: () => {
        touched += 1;
        throw new Error('must not be reached');
      },
    } as unknown as Frame;
    await expect(clickAllowedByName(frame, 'menuitem', 'Print', 100)).rejects.toThrow(
      DisallowedClickError,
    );
    await expect(clickAllowedByName(frame, 'menuitem', 'Download logs', 100)).rejects.toThrow(
      DisallowedClickError,
    );
    await expect(hoverAllowedByName(frame, 'menuitem', 'Print', 100)).rejects.toThrow(
      DisallowedClickError,
    );
    expect(touched).toBe(0);
  });

  it('status indicators (ConnectionStatus.tsx) are observed only, never clickable', () => {
    expect(STATUS_TEST_IDS).toEqual({
      connecting: 'network-status-connecting',
      saving: 'changes-info-saving',
      ready: 'changes-info-e2e-encrypted',
      offline: 'network-status-offline',
      error: 'changes-info-error',
      limited: 'changes-info-limited',
    });
    expect(OBSERVED_TEST_IDS).toEqual(
      expect.arrayContaining(['status-container', 'docs-header', 'changes-info-e2e-encrypted']),
    );
    for (const id of OBSERVED_TEST_IDS) {
      expect(CLICKABLE_TEST_IDS.has(id)).toBe(false);
      expect(() => assertClickable(id)).toThrow(DisallowedClickError);
    }
  });

  it('format test id per kind; a format of the other kind is refused', () => {
    expect(formatTestId('doc', 'docx')).toBe('download-docx');
    expect(formatTestId('doc', 'md')).toBe('download-md');
    expect(formatTestId('sheet', 'xlsx')).toBe('download-xlsx');
    expect(() => formatTestId('doc', 'xlsx')).toThrow(/not offered for a doc/);
    expect(() => formatTestId('sheet', 'docx')).toThrow(/not offered for a sheet/);
  });

  it('header readiness and kind: document-name-dropdown is a Doc, sheet-name-input a Sheet', () => {
    expect(SHEET_NAME_INPUT_TEST_ID).toBe('sheet-name-input');
    expect(HEADER_READY_TEST_IDS).toEqual(['document-name-dropdown', 'sheet-name-input']);
    expect(OBSERVED_TEST_IDS).toContain('sheet-name-input');
    expect(() => assertClickable('sheet-name-input')).toThrow(DisallowedClickError);
    expect(detectKindFromHeaderTestIds(['document-name-dropdown'])).toBe('doc');
    expect(detectKindFromHeaderTestIds(['sheet-name-input'])).toBe('sheet');
    expect(detectKindFromHeaderTestIds(['sheet-name-input', 'docs-header'])).toBe('sheet');
    expect(detectKindFromHeaderTestIds(['document-name-dropdown', 'sheet-name-input'])).toBe(
      'unknown',
    );
    expect(detectKindFromHeaderTestIds([])).toBe('unknown');
    expect(detectKindFromHeaderTestIds(['download-xlsx'])).toBe('unknown');
  });

  it('picks the Sheets editor frame by host name, else the first frame with the menu', () => {
    expect(SHEETS_EDITOR_HOSTNAME).toBe('docs-editor.proton.me');
    const editor = 'https://docs-editor.proton.me/?mode=sheet';
    expect(pickEditorFrame([{ url: 'about:blank' }, { url: editor }])).toBe(1);
    // Host name wins over an earlier frame with a menu.
    expect(pickEditorFrame([{ url: 'about:blank', hasMenu: true }, { url: editor }])).toBe(1);
    // Exact host name only: no subdomain, no look-alike, no path match.
    expect(
      pickEditorFrame([
        { url: 'https://x.docs-editor.proton.me/' },
        { url: 'https://docs-editor.proton.me.evil.test/' },
        { url: 'https://evil.test/docs-editor.proton.me' },
      ]),
    ).toBe(-1);
    expect(pickEditorFrame([{ url: 'not a url' }, { url: '' }])).toBe(-1);
    expect(
      pickEditorFrame([
        { url: 'http://127.0.0.1/a', hasMenu: false },
        { url: 'http://127.0.0.1/b', hasMenu: true },
        { url: 'http://127.0.0.1/c', hasMenu: true },
      ]),
    ).toBe(1);
    expect(pickEditorFrame([{ url: 'http://127.0.0.1/a' }])).toBe(-1);
    expect(pickEditorFrame([])).toBe(-1);
    expect(pickEditorFrame([{ url: 'http://127.0.0.1:3000/x' }], '127.0.0.1')).toBe(0);
  });

  it('detects the kind from the download entries present', () => {
    expect(detectKindFromTestIds(['download-docx', 'download-pdf'])).toBe('doc');
    expect(detectKindFromTestIds(['download-md'])).toBe('doc');
    expect(detectKindFromTestIds(['download-xlsx', 'download-csv'])).toBe('sheet');
    expect(detectKindFromTestIds([])).toBe('unknown');
    expect(detectKindFromTestIds(['download-pdf'])).toBe('unknown');
    expect(detectKindFromTestIds(['download-docx', 'download-xlsx'])).toBe('unknown');
  });

  it('builds attribute selectors and refuses odd test ids', () => {
    expect(testIdSelector('download-docx')).toBe('[data-testid="download-docx"]');
    expect(() => testIdSelector('a"]')).toThrow();
    expect(() => testIdSelector('')).toThrow();
  });
});
