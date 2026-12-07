import { chmod, lstat, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import envPaths from 'env-paths';

import type { ExportConfig } from '../config.js';

export const APP_NAME = 'proton-drive-exporter';
export const PROFILE_DIR_NAME = 'browser-profile';

/**
 * Default persistent Playwright profile: `<data dir>/proton-drive-exporter/browser-profile`, for
 * example `~/.local/share/proton-drive-exporter/browser-profile` on Linux. `suffix: ''` drops
 * env-paths' default `-nodejs` suffix.
 */
export function defaultProfileDir(): string {
  return path.join(envPaths(APP_NAME, { suffix: '' }).data, PROFILE_DIR_NAME);
}

export interface BrowserProfile {
  dir: string;
  ephemeral: boolean;
  /** Removes the directory if it is ephemeral; a no-op otherwise. Safe to call twice. */
  dispose(): Promise<void>;
}

export class ProfileError extends Error {
  override readonly name = 'ProfileError';
}

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** PLAN.md section 4: the export never goes into the browser profile, and vice versa. */
export function assertSeparate(outDir: string, profileDir: string): void {
  const out = path.resolve(outDir);
  const profile = path.resolve(profileDir);
  if (isInside(out, profile) || isInside(profile, out)) {
    throw new ProfileError(
      'The output folder and the browser profile must not contain each other; choose another --out.',
    );
  }
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new ProfileError(`The browser profile path is not a plain directory: ${dir}`);
  }
  // mkdir's mode does not apply to a directory that already existed.
  if (process.platform !== 'win32' && (info.mode & 0o777) !== 0o700) await chmod(dir, 0o700);
}

export interface ProfileOptions {
  /** Overrides the persistent location (tests). */
  persistentDir?: string;
  tmpDir?: string;
}

/**
 * Persistent profile (mode 0700) or, with `--ephemeral-profile`, a fresh temporary directory
 * that `dispose()` removes. The profile directory is the only browser state; this tool never
 * reads cookies or tokens from it.
 */
export async function resolveProfile(
  config: Pick<ExportConfig, 'ephemeralProfile' | 'outDir'>,
  options: ProfileOptions = {},
): Promise<BrowserProfile> {
  if (config.ephemeralProfile) {
    const dir = await mkdtemp(path.join(options.tmpDir ?? os.tmpdir(), `${APP_NAME}-profile-`));
    await chmod(dir, 0o700);
    return {
      dir,
      ephemeral: true,
      dispose: () => rm(dir, { recursive: true, force: true }),
    };
  }
  const dir = options.persistentDir ?? defaultProfileDir();
  assertSeparate(config.outDir, dir);
  await ensurePrivateDir(dir);
  return { dir, ephemeral: false, dispose: () => Promise.resolve() };
}

/**
 * `--logout-after`: deletes the persistent profile directory. Returns the removed path, or null
 * when there was nothing to remove.
 */
export async function removeProfileDir(dir: string = defaultProfileDir()): Promise<string | null> {
  try {
    await lstat(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  await rm(dir, { recursive: true, force: true });
  return dir;
}
