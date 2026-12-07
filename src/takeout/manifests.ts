import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import {
  SectionManifestSchema,
  type RunManifest,
  type SectionManifest,
} from '../protonCli/manifest.js';

export interface SectionManifestEntry {
  /** Section name as in the run manifest, e.g. `my-files`. */
  section: string;
  /** Manifest path relative to the output folder, e.g. `my-files/manifest.json`. */
  manifestPath: string;
  manifest: SectionManifest;
}

export interface SectionManifests {
  sections: SectionManifestEntry[];
  /** Sections named by the run manifest whose `<section>/manifest.json` does not exist. */
  missing: string[];
}

export class SectionManifestError extends Error {
  override readonly name = 'SectionManifestError';
}

/**
 * `revisions` is a takeout option that adds file revisions to the other sections; upstream
 * writes manifests only for my-files, devices and photos (HANDOFF.md section 1).
 */
const SECTIONS_WITHOUT_MANIFEST: ReadonlySet<string> = new Set(['revisions']);

/** Section names come from the CLI's output; keep them to a plain folder name. */
const SECTION_NAME = /^[a-z][a-z0-9-]*$/;

/**
 * Reads and validates `<outDir>/<section>/manifest.json` for every section the run manifest
 * names (`included` plus the keys of `sections`). A missing file is reported in `missing`; a file
 * that is not valid JSON or does not match the schema throws `SectionManifestError`.
 */
export async function readSectionManifests(
  outDir: string,
  runManifest: Pick<RunManifest, 'included' | 'sections'>,
): Promise<SectionManifests> {
  const names = [...new Set([...runManifest.included, ...Object.keys(runManifest.sections)])];
  const result: SectionManifests = { sections: [], missing: [] };
  for (const section of names) {
    if (SECTIONS_WITHOUT_MANIFEST.has(section)) continue;
    if (!SECTION_NAME.test(section)) {
      throw new SectionManifestError(`run manifest names an invalid section "${section}"`);
    }
    const manifestPath = `${section}/manifest.json`;
    let text: string;
    try {
      text = await readFile(path.join(outDir, section, 'manifest.json'), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        result.missing.push(section);
        continue;
      }
      throw error;
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new SectionManifestError(`${manifestPath} is not valid JSON`);
    }
    const parsed = SectionManifestSchema.safeParse(json);
    if (!parsed.success) {
      throw new SectionManifestError(
        `${manifestPath} does not match the expected shape: ${z.prettifyError(parsed.error)}`,
      );
    }
    result.sections.push({ section, manifestPath, manifest: parsed.data });
  }
  return result;
}
