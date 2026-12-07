import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { launchErrorMessage } from '../../src/docsExport/browser.js';
import {
  ProfileError,
  assertSeparate,
  defaultProfileDir,
  removeProfileDir,
  resolveProfile,
} from '../../src/docsExport/profile.js';

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'pde-profile-'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const mode = async (dir: string) => (await stat(dir)).mode & 0o777;

describe('browser profile', () => {
  it('defaults to <data dir>/proton-drive-exporter/browser-profile', () => {
    const dir = defaultProfileDir();
    expect(dir.endsWith(path.join('proton-drive-exporter', 'browser-profile'))).toBe(true);
    expect(dir).not.toContain('nodejs');
    if (process.platform === 'linux' && process.env.XDG_DATA_HOME === undefined) {
      expect(dir).toBe(
        path.join(os.homedir(), '.local', 'share', 'proton-drive-exporter', 'browser-profile'),
      );
    }
  });

  it('creates the persistent profile with mode 0700, tightening an existing one', async () => {
    const dir = path.join(tmp, 'data', 'browser-profile');
    const profile = await resolveProfile(
      { ephemeralProfile: false, outDir: path.join(tmp, 'out') },
      { persistentDir: dir },
    );
    expect(profile).toMatchObject({ dir, ephemeral: false });
    expect(await mode(dir)).toBe(0o700);
    await chmod(dir, 0o755);
    await resolveProfile(
      { ephemeralProfile: false, outDir: path.join(tmp, 'out') },
      { persistentDir: dir },
    );
    expect(await mode(dir)).toBe(0o700);
    await profile.dispose();
    expect(existsSync(dir)).toBe(true);
  });

  it('refuses a symlinked profile directory', async () => {
    const real = path.join(tmp, 'real');
    await mkdir(real);
    const link = path.join(tmp, 'link');
    await symlink(real, link);
    await expect(
      resolveProfile(
        { ephemeralProfile: false, outDir: path.join(tmp, 'out') },
        { persistentDir: link },
      ),
    ).rejects.toThrow(ProfileError);
  });

  it('--ephemeral-profile: a temporary 0700 directory removed by dispose()', async () => {
    const profile = await resolveProfile(
      { ephemeralProfile: true, outDir: path.join(tmp, 'out') },
      { tmpDir: tmp },
    );
    expect(profile.ephemeral).toBe(true);
    expect(path.dirname(profile.dir)).toBe(tmp);
    expect(await mode(profile.dir)).toBe(0o700);
    await profile.dispose();
    expect(existsSync(profile.dir)).toBe(false);
    await profile.dispose();
  });

  it('keeps the export and the profile apart', () => {
    expect(() => assertSeparate('/data/profile/out', '/data/profile')).toThrow(ProfileError);
    expect(() => assertSeparate('/data', '/data/profile')).toThrow(ProfileError);
    expect(() => assertSeparate('/data/profile', '/data/profile')).toThrow(ProfileError);
    expect(() => assertSeparate('/home/u/export', '/home/u/.local/share/x/profile')).not.toThrow();
    expect(() => assertSeparate('/data/profile-export', '/data/profile')).not.toThrow();
  });

  it('--logout-after removes the profile directory and says what was removed', async () => {
    const dir = path.join(tmp, 'browser-profile');
    await mkdir(path.join(dir, 'Default'), { recursive: true });
    await writeFile(path.join(dir, 'Default', 'Cookies'), 'opaque');
    expect(await removeProfileDir(dir)).toBe(dir);
    expect(existsSync(dir)).toBe(false);
    expect(await removeProfileDir(dir)).toBeNull();
  });
});

describe('browser launch errors', () => {
  it('tells the user how to install the browser or pick a channel', () => {
    const missing = launchErrorMessage(
      'chromium',
      "browserType.launchPersistentContext: Executable doesn't exist at /x/chrome",
    );
    expect(missing).toContain('browser not installed');
    expect(missing).toContain('pnpm exec playwright install chromium');
    expect(missing).toContain('--browser-channel chrome');
    expect(launchErrorMessage('chrome', 'Chromium distribution not found')).toContain(
      'Google Chrome is installed',
    );
  });
});
