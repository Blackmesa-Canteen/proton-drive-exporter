import { describe, expect, it } from 'vitest';

import { DOCS_FORMATS, SHEETS_FORMATS } from '../../src/config.js';
import {
  CLICKABLE_TEST_IDS,
  DOCS_FORMAT_TEST_IDS,
  DOWNLOAD_SUBMENU_TEST_ID,
  DisallowedClickError,
  FORBIDDEN_TEST_IDS,
  NAME_DROPDOWN_TEST_ID,
  OBSERVED_TEST_IDS,
  SHEETS_FORMAT_TEST_IDS,
  STATUS_TEST_IDS,
  assertClickable,
  detectKindFromTestIds,
  formatExtension,
  formatTestId,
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

  it('click allowlist: the menu, the submenu and the format entries; never pdf', () => {
    expect([...CLICKABLE_TEST_IDS].sort()).toEqual(
      [
        'document-name-dropdown',
        'dropdown-download',
        'download-csv',
        'download-docx',
        'download-html',
        'download-md',
        'download-odt',
        'download-tsv',
        'download-txt',
        'download-xlsx',
      ].sort(),
    );
    expect(FORBIDDEN_TEST_IDS).toEqual(['download-pdf']);
    expect(CLICKABLE_TEST_IDS.has('download-pdf')).toBe(false);
    for (const id of CLICKABLE_TEST_IDS) expect(() => assertClickable(id)).not.toThrow();
    for (const id of ['download-pdf', 'dropdown-rename', 'dropdown-move-to-trash', '']) {
      expect(() => assertClickable(id)).toThrow(DisallowedClickError);
    }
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
