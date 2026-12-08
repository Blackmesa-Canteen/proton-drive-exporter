import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { resolveConfig } from '../../src/config.js';
import { parseStreamedJsonArray } from '../../src/protonCli/spawn.js';
import { equivalentCommand } from '../../src/tui/command.js';
import {
  initialPickerSelection,
  pickerListing,
  pickerOptions,
  selectionToConfig,
  shouldOfferPicker,
  type PickerValue,
} from '../../src/tui/picker.js';

/** The real `filesystem list /my-files` shape (redacted fixture): one folder. */
const REAL_TOP = parseStreamedJsonArray(
  readFileSync(
    new URL('../fixtures/real/filesystem-list-my-files.stdout.txt', import.meta.url),
    'utf8',
  ),
);
const TEMPLATE = REAL_TOP[0] as Record<string, unknown>;

function node(name: string | null, type = 'folder', extra: Record<string, unknown> = {}) {
  return {
    ...TEMPLATE,
    name: name === null ? { ok: false, error: 'cannot decrypt' } : { ok: true, value: name },
    type,
    ...(type === 'folder' ? {} : { folder: undefined, mediaType: 'text/plain' }),
    ...extra,
  };
}

const config = resolveConfig({ out: '/tmp/out' }, '/tmp');

describe('picker: options', () => {
  it('parses the real listing shape', () => {
    const listing = pickerListing(REAL_TOP, []);
    expect(listing.myFiles).toHaveLength(1);
    expect(listing.myFiles[0]?.remotePath).toBe(`/my-files/${listing.myFiles[0]?.name}`);
  });

  it('offers top-level folders and devices by name, skips files and unusable names', () => {
    const listing = pickerListing(
      [
        node('Photos 2024'),
        node('a/b'),
        node('notes.txt', 'file'),
        node(null),
        node('..'),
        node('AAAAAAAAAAAAAAAAAAAAAA~BBBBBBBBBBBBBBBBBBBBBB'),
        { not: 'a node' },
        node('Archive'),
      ],
      [{ name: { ok: true, value: 'Laptop' } }, { name: 'Desktop' }, { name: 'Laptop' }, {}],
    );
    expect(listing.myFiles).toEqual([
      { name: 'a/b', remotePath: '/my-files/a\\/b' },
      { name: 'Archive', remotePath: '/my-files/Archive' },
      { name: 'Photos 2024', remotePath: '/my-files/Photos 2024' },
    ]);
    expect(listing.devices).toEqual([
      { name: 'Desktop', remotePath: '/devices/Desktop' },
      { name: 'Laptop', remotePath: '/devices/Laptop' },
    ]);
    // unreadable, "..", UID-like, not a node; a duplicate and a nameless device
    expect(listing.skipped).toBe(6);

    expect(pickerOptions(listing)).toEqual([
      { value: 'section:my-files', label: 'Everything in My files' },
      { value: 'path:/my-files/a\\/b', label: 'My files / a/b' },
      { value: 'path:/my-files/Archive', label: 'My files / Archive' },
      { value: 'path:/my-files/Photos 2024', label: 'My files / Photos 2024' },
      { value: 'section:devices', label: 'Devices (all)' },
      { value: 'path:/devices/Desktop', label: 'Devices / Desktop' },
      { value: 'path:/devices/Laptop', label: 'Devices / Laptop' },
      { value: 'section:photos', label: 'Photos (takeout)' },
      { value: 'section:shared-with-me', label: 'Shared with me' },
      {
        value: 'section:trash',
        label: 'Trash inventory',
        hint: 'listed only, nothing downloaded',
      },
    ]);
  });

  it('preselects the previous scope when still offered, else the default sections', () => {
    const options = pickerOptions(pickerListing([node('Archive')], []));
    expect(initialPickerSelection(options, undefined)).toEqual([
      'section:my-files',
      'section:devices',
      'section:photos',
    ]);
    expect(initialPickerSelection(options, ['/my-files/Archive', '/my-files/Gone'])).toEqual([
      'path:/my-files/Archive',
    ]);
    expect(initialPickerSelection(options, ['/my-files/Gone'])).toHaveLength(3);
  });
});

describe('picker: selection to configuration', () => {
  const pick = (...values: PickerValue[]) => selectionToConfig(values, config);

  it('whole sections become --include', () => {
    const result = pick('section:my-files', 'section:shared-with-me', 'section:trash');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config).toMatchObject({
      paths: [],
      include: ['my-files', 'shared-with-me', 'trash'],
      includeExplicit: true,
    });
    expect(equivalentCommand(result.config)).toBe(
      'proton-drive-exporter --out /tmp/out --include my-files --include shared-with-me ' +
        '--include trash --non-interactive',
    );
  });

  it('the default sections stay implicit', () => {
    const result = pick('section:photos', 'section:my-files', 'section:devices');
    expect(result).toMatchObject({
      ok: true,
      config: { include: ['my-files', 'devices', 'photos'], includeExplicit: false },
    });
    if (result.ok) {
      expect(equivalentCommand(result.config)).toBe(
        'proton-drive-exporter --out /tmp/out --non-interactive',
      );
    }
  });

  it('single folders become repeated --path, with trash as --include trash', () => {
    const result = pick('path:/my-files/Photos 2024', 'path:/devices/Laptop', 'section:trash');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config).toMatchObject({
      paths: ['/my-files/Photos 2024', '/devices/Laptop'],
      include: ['trash'],
      includeExplicit: true,
    });
    expect(equivalentCommand(result.config)).toBe(
      "proton-drive-exporter --out /tmp/out --path '/my-files/Photos 2024' --path " +
        '/devices/Laptop --include trash --non-interactive',
    );
    const only = pick('path:/my-files/a\\/b');
    expect(only).toMatchObject({
      ok: true,
      config: { paths: ['/my-files/a\\/b'], include: ['my-files', 'devices', 'photos'] },
    });
    if (only.ok) expect(only.config.includeExplicit).toBe(false);
  });

  it('a folder inside a ticked whole section is covered by it', () => {
    const result = pick('section:my-files', 'path:/my-files/Archive', 'section:devices');
    expect(result).toMatchObject({
      ok: true,
      config: { paths: [], include: ['my-files', 'devices'] },
    });
  });

  it('refuses folders together with another whole section, and an empty selection', () => {
    const result = pick('section:photos', 'path:/my-files/Archive');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('"Photos (takeout)"');
    expect(pick('section:devices', 'path:/my-files/Archive').ok).toBe(false);
    expect(pick()).toEqual({ ok: false, error: 'Select at least one item.' });
  });

  it('runs only interactively without --path and --include', () => {
    expect(shouldOfferPicker(config, true)).toBe(true);
    expect(shouldOfferPicker(config, false)).toBe(false);
    expect(shouldOfferPicker({ ...config, paths: ['/my-files/A'] }, true)).toBe(false);
    expect(shouldOfferPicker({ ...config, includeExplicit: true }, true)).toBe(false);
    expect(shouldOfferPicker({ ...config, onlyDocs: true }, true)).toBe(false);
    expect(shouldOfferPicker({ ...config, verify: true }, true)).toBe(false);
  });
});
