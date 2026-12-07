import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { ExportConfig } from '../config.js';
import { CLI_DOWNLOAD_PAGE } from './checksums.js';

export class CliNotFoundError extends Error {
  override readonly name = 'CliNotFoundError';
}

export interface LocateCliOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homedir?: string;
}

/** File names of the official binary on this platform. */
export function cliFileNames(platform: NodeJS.Platform): string[] {
  return platform === 'win32' ? ['proton-drive.exe'] : ['proton-drive'];
}

async function isExecutableFile(file: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const info = await stat(file);
    if (!info.isFile()) return false;
    if (platform !== 'win32') await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Directories searched for the binary: every absolute PATH entry, then `~/.local/bin` on POSIX
 * (where Proton's install instructions put it). Relative PATH entries such as `.` are ignored, so
 * a `proton-drive` in the current directory is never picked up by accident.
 */
export function searchDirs(options: LocateCliOptions = {}): string[] {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const rawPath = (platform === 'win32' ? (env.Path ?? env.PATH) : env.PATH) ?? '';
  const dirs = rawPath
    .split(pathApi.delimiter)
    .map((dir) => dir.trim())
    .filter((dir) => dir.length > 0 && pathApi.isAbsolute(dir));
  if (platform !== 'win32') {
    dirs.push(pathApi.join(options.homedir ?? os.homedir(), '.local', 'bin'));
  }
  return [...new Set(dirs)];
}

/**
 * Finds the official `proton-drive` binary: `--cli-path` if given (it must exist and be
 * executable), otherwise the first match in `searchDirs()`. Only the file system is inspected;
 * nothing is executed and no shell is involved.
 */
export async function locateCli(
  config: Pick<ExportConfig, 'cliPath'>,
  options: LocateCliOptions = {},
): Promise<string> {
  const platform = options.platform ?? process.platform;
  if (config.cliPath !== undefined) {
    if (await isExecutableFile(config.cliPath, platform)) return config.cliPath;
    throw new CliNotFoundError(
      `--cli-path ${config.cliPath} is not an executable file. Point it at the official ` +
        'proton-drive binary.',
    );
  }
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  for (const dir of searchDirs(options)) {
    for (const name of cliFileNames(platform)) {
      const candidate = pathApi.join(dir, name);
      if (await isExecutableFile(candidate, platform)) return candidate;
    }
  }
  throw new CliNotFoundError(
    `The official proton-drive CLI was not found on PATH${platform === 'win32' ? '' : ' or in ~/.local/bin'}. ` +
      `Download it from ${CLI_DOWNLOAD_PAGE}, check its SHA-512 against that page, then put it ` +
      'on PATH or pass --cli-path <path>.',
  );
}
