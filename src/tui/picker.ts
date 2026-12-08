import {
  DEFAULT_SECTIONS,
  SECTIONS,
  dedupeScopePaths,
  parseScopePath,
  type ExportConfig,
  type Section,
} from '../config.js';
import { NodeEntitySchema } from '../protonCli/manifest.js';
import { isCliNodeUid, joinRemotePath } from '../protonCli/paths.js';
import { deviceName } from '../takeout/dryRun.js';

/**
 * Interactive folder picker (no `--path`, no `--include`): one `filesystem list /my-files` and one
 * `filesystem list /devices`, then a multi-select of the top-level folders and devices plus the
 * whole sections. Individual folders become repeated `--path`, whole sections `--include`. These
 * are the pure parts; run.ts does the listing and the prompt.
 */

/** Sections the picker offers as a whole, in this order. Revisions stay a flag. */
export const PICKER_SECTIONS: readonly { section: Section; label: string; hint?: string }[] = [
  { section: 'my-files', label: 'Everything in My files' },
  { section: 'devices', label: 'Devices (all)' },
  { section: 'photos', label: 'Photos (takeout)' },
  { section: 'shared-with-me', label: 'Shared with me' },
  { section: 'trash', label: 'Trash inventory', hint: 'listed only, nothing downloaded' },
];

/** `section:<name>` for a whole section, `path:<remote path>` for one folder or device. */
export type PickerValue = `section:${Section}` | `path:${string}`;

export interface PickerOption {
  value: PickerValue;
  label: string;
  hint?: string;
}

export interface PickerFolder {
  /** `/my-files/<name>` or `/devices/<name>`, escaped the way the official CLI reads paths. */
  remotePath: string;
  name: string;
}

export interface PickerListing {
  myFiles: PickerFolder[];
  devices: PickerFolder[];
  /** Entries not offered: unreadable or unusable names, UID-like names, duplicate devices. */
  skipped: number;
}

function folderPath(section: 'my-files' | 'devices', name: string): string | null {
  if (name === '.' || name === '..' || isCliNodeUid(name)) return null;
  const remotePath = joinRemotePath([section, name]);
  if (remotePath === null) return null;
  try {
    return parseScopePath(remotePath);
  } catch {
    return null;
  }
}

const byName = (a: PickerFolder, b: PickerFolder) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });

/**
 * The folders the picker offers, from the raw `filesystem list /my-files` and `/devices` output:
 * folders only at the top of My files (files there come with "Everything in My files"), every
 * device with a usable, unique name. Sorted by name. Pure.
 */
export function pickerListing(
  myFiles: readonly unknown[],
  devices: readonly unknown[],
): PickerListing {
  const result: PickerListing = { myFiles: [], devices: [], skipped: 0 };
  for (const raw of myFiles) {
    const parsed = NodeEntitySchema.safeParse(raw);
    if (!parsed.success || parsed.data.type !== 'folder') {
      if (!parsed.success) result.skipped += 1;
      continue;
    }
    const name = parsed.data.name.ok ? parsed.data.name.value : '';
    const remotePath = name.length > 0 ? folderPath('my-files', name) : null;
    if (remotePath === null) {
      result.skipped += 1;
      continue;
    }
    result.myFiles.push({ remotePath, name });
  }
  const seen = new Set<string>();
  for (const raw of devices) {
    const name = deviceName(raw);
    const remotePath = name !== undefined && name.length > 0 ? folderPath('devices', name) : null;
    if (name === undefined || remotePath === null || seen.has(name)) {
      result.skipped += 1;
      continue;
    }
    seen.add(name);
    result.devices.push({ remotePath, name });
  }
  result.myFiles.sort(byName);
  result.devices.sort(byName);
  return result;
}

/**
 * The multi-select options: each whole section, with the top-level folders of My files after
 * "Everything in My files" and the devices after "Devices (all)". Pure.
 */
export function pickerOptions(listing: Readonly<PickerListing>): PickerOption[] {
  const options: PickerOption[] = [];
  for (const { section, label, hint } of PICKER_SECTIONS) {
    options.push({ value: `section:${section}`, label, ...(hint !== undefined ? { hint } : {}) });
    if (section === 'my-files') {
      for (const folder of listing.myFiles) {
        options.push({ value: `path:${folder.remotePath}`, label: `My files / ${folder.name}` });
      }
    } else if (section === 'devices') {
      for (const device of listing.devices) {
        options.push({ value: `path:${device.remotePath}`, label: `Devices / ${device.name}` });
      }
    }
  }
  return options;
}

/**
 * What is ticked when the picker opens: the folders of the previous run's scope that are still
 * offered, otherwise the default sections (what a run without flags exports). Pure.
 */
export function initialPickerSelection(
  options: readonly PickerOption[],
  previousScope: readonly string[] | undefined,
): PickerValue[] {
  const offered = new Set(options.map((option) => option.value));
  const previous = (previousScope ?? [])
    .map((remotePath): PickerValue => `path:${remotePath}`)
    .filter((value) => offered.has(value));
  if (previous.length > 0) return previous;
  return DEFAULT_SECTIONS.map((section): PickerValue => `section:${section}`);
}

export type PickerResult = { ok: true; config: ExportConfig } | { ok: false; error: string };

/** `a`, `a and b`, `a, b and c`. Pure. */
function joinWords(words: readonly string[]): string {
  if (words.length <= 1) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words.at(-1) ?? ''}`;
}

/** Sections that a run with `--path` would ignore (all but trash). */
const SCOPE_IGNORES: readonly Section[] = ['my-files', 'devices', 'photos', 'shared-with-me'];

/**
 * Maps the ticked options to the run's configuration. Pure.
 * - Only whole sections: `include` = those sections (in the usual order), no `paths`.
 * - Folders or devices: `paths` = them (repeated `--path`); "Trash inventory" may be added
 *   (`--include trash`). A folder inside a ticked whole section is dropped (the section covers
 *   it). Folders together with another whole section are refused: a `--path` run downloads only
 *   the given folders, so the two cannot be one run.
 */
export function selectionToConfig(
  selection: readonly PickerValue[],
  config: Readonly<ExportConfig>,
): PickerResult {
  const sections = SECTIONS.filter((section) => selection.includes(`section:${section}`));
  const paths = selection
    .filter((value) => value.startsWith('path:'))
    .map((value) => value.slice('path:'.length))
    .filter(
      (remotePath) =>
        !(sections.includes('my-files') && remotePath.startsWith('/my-files/')) &&
        !(sections.includes('devices') && remotePath.startsWith('/devices/')),
    );
  if (sections.length === 0 && paths.length === 0) {
    return { ok: false, error: 'Select at least one item.' };
  }
  if (paths.length === 0) {
    const sameAsDefault =
      sections.length === DEFAULT_SECTIONS.length &&
      sections.every((section, index) => section === DEFAULT_SECTIONS[index]);
    return {
      ok: true,
      config: { ...config, paths: [], include: sections, includeExplicit: !sameAsDefault },
    };
  }
  const clash = sections.filter((section) => SCOPE_IGNORES.includes(section));
  if (clash.length > 0) {
    const labels = PICKER_SECTIONS.filter((entry) => clash.includes(entry.section)).map(
      (entry) => `"${entry.label}"`,
    );
    return {
      ok: false,
      error:
        `Single folders cannot be combined with ${joinWords(labels)} in one run: a run with ` +
        'folders downloads only those folders. Tick either folders (and, if wanted, "Trash ' +
        'inventory") or whole sections, and run again for the rest.',
    };
  }
  let scope: string[];
  try {
    scope = dedupeScopePaths(paths.map((remotePath) => parseScopePath(remotePath)));
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
  const trash = sections.includes('trash');
  return {
    ok: true,
    config: {
      ...config,
      paths: scope,
      include: trash ? ['trash'] : [...DEFAULT_SECTIONS],
      includeExplicit: trash,
    },
  };
}

/** The picker runs only interactively, without `--path` and `--include`, before phase 1. Pure. */
export function shouldOfferPicker(
  config: Readonly<Pick<ExportConfig, 'paths' | 'includeExplicit' | 'verify' | 'onlyDocs'>>,
  interactive: boolean,
): boolean {
  return (
    interactive &&
    config.paths.length === 0 &&
    !config.includeExplicit &&
    !config.verify &&
    !config.onlyDocs
  );
}
