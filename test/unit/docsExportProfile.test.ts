import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CHROMIUM_ARGS,
  launchErrorMessage,
  launchErrorSummary,
} from '../../src/docsExport/browser.js';
import {
  PROFILE_LOCK_FILES,
  ProfileError,
  assertSeparate,
  clearStaleProfileLocks,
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

const exists = async (file: string) =>
  lstat(file).then(
    () => true,
    () => false,
  );

/** The three lock files as Chromium leaves them: two symlinks and a socket. */
async function fakeLocks(dir: string, owner: string): Promise<() => Promise<void>> {
  await mkdir(dir, { recursive: true });
  // Dangling targets, as in a new container: following them would fail.
  await symlink(owner, path.join(dir, 'SingletonLock'));
  await symlink('8126743286539583264', path.join(dir, 'SingletonCookie'));
  const server = net.createServer();
  const socketPath = path.join(dir, 'SingletonSocket');
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return () => new Promise<void>((resolve) => server.close(() => resolve()));
}

describe('stale profile locks', () => {
  it('removes a lock left by another host (a killed container run), without following links', async () => {
    const dir = path.join(tmp, 'browser-profile');
    const outside = path.join(tmp, 'outside');
    await writeFile(outside, 'keep');
    const close = await fakeLocks(dir, 'c5421ad6f869-51');
    await writeFile(path.join(dir, 'Preferences'), '{}');
    // A lock file pointing at a real file elsewhere: the link goes, the file stays.
    await rm(path.join(dir, 'SingletonCookie'));
    await symlink(outside, path.join(dir, 'SingletonCookie'));

    const removed = await clearStaleProfileLocks(dir, {
      hostname: 'e0b1f2a3c4d5',
      isAlive: () => true,
    });

    expect(removed).toEqual([...PROFILE_LOCK_FILES]);
    // Checked before close(): the server would unlink its socket itself.
    for (const name of PROFILE_LOCK_FILES) expect(await exists(path.join(dir, name))).toBe(false);
    await close();
    expect(await exists(path.join(dir, 'Preferences'))).toBe(true);
    expect(await exists(outside)).toBe(true);
  });

  it('removes a lock of this host whose process is gone, and partial leftovers', async () => {
    const dir = path.join(tmp, 'browser-profile');
    const close = await fakeLocks(dir, 'myhost-4242');
    const removed = await clearStaleProfileLocks(dir, { hostname: 'myhost', isAlive: () => false });
    expect(removed).toHaveLength(3);
    expect(await exists(path.join(dir, 'SingletonSocket'))).toBe(false);
    await close();

    await symlink('x', path.join(dir, 'SingletonCookie'));
    expect(await clearStaleProfileLocks(dir)).toEqual(['SingletonCookie']);
    expect(await clearStaleProfileLocks(dir)).toEqual([]);
  });

  it('keeps a live lock of this host (another run on this machine)', async () => {
    const dir = path.join(tmp, 'browser-profile');
    const close = await fakeLocks(dir, 'myhost-4242');
    const removed = await clearStaleProfileLocks(dir, {
      hostname: 'myhost',
      isAlive: (pid) => pid === 4242,
    });
    expect(removed).toEqual([]);
    for (const name of PROFILE_LOCK_FILES) expect(await exists(path.join(dir, name))).toBe(true);
    await close();
  });

  it('does nothing in a profile without locks', async () => {
    const dir = path.join(tmp, 'browser-profile');
    await mkdir(dir);
    expect(await clearStaleProfileLocks(dir)).toEqual([]);
  });
});

describe('browser launch arguments', () => {
  it('hides the crash-restore bubble ("Restore pages?") after a hard kill', () => {
    expect(CHROMIUM_ARGS).toEqual(['--hide-crash-restore-bubble']);
  });
});

describe('browser launch errors', () => {
  it('says "not installed" only for Playwright\'s missing-executable wording', () => {
    const missing = launchErrorMessage(
      'chromium',
      "browserType.launchPersistentContext: Executable doesn't exist at /x/chrome",
    );
    expect(missing).toContain('browser not installed');
    expect(missing).toContain('pnpm exec playwright install chromium');
    expect(missing).toContain('--browser-channel chrome');
    const channel = launchErrorMessage(
      'chrome',
      "browserType.launchPersistentContext: Chromium distribution 'chrome' is not found at /opt/google/chrome/chrome",
    );
    expect(channel).toContain('browser not installed');
    expect(channel).toContain('Google Chrome is installed');
  });

  it('explains a locked profile instead of blaming the installation', () => {
    const detail = [
      'browserType.launchPersistentContext: Target page, context or browser has been closed',
      'Browser logs:',
      '',
      '<launching> /ms-playwright/chromium-1200/chrome-linux/chrome --user-data-dir=/data/browser/x',
      '[pid=51][err] The profile appears to be in use by another Chromium process (51) on another',
      '[pid=51][err] computer (c5421ad6f869). Chromium has locked the profile so that it does not',
      '[pid=51][err] get corrupted. If you are sure no other processes are using this profile, you',
      '[pid=51][err] can unlock the profile and relaunch Chromium.',
      'Call log:',
      '  - <launching> run "npx playwright install" if this fails',
    ].join('\n');
    const message = launchErrorMessage('chromium', detail);
    expect(message).not.toContain('not installed');
    expect(message).not.toContain('playwright install');
    expect(message).toContain('profile is locked');
    expect(message).toContain('clears stale locks by itself');
    expect(message).toContain('no other run of proton-drive-exporter is active');
  });

  it('shows the first meaningful line of any other error, without the call log', () => {
    const detail = [
      'browserType.launchPersistentContext: \u001b[31mFailed to launch: Error: spawn EACCES\u001b[39m',
      'Call log:',
      '  - <launching> /x/chrome --no-sandbox',
      '  - please run "playwright install" to install browsers',
    ].join('\n');
    const message = launchErrorMessage('chromium', detail);
    expect(message).toBe('Could not start the browser: Failed to launch: Error: spawn EACCES');
    expect(launchErrorSummary('\n\n  ╔══════╗\n  ║ Boom ║\n')).toBe('Boom');
    const long = launchErrorSummary(`browserType.launch: ${'x'.repeat(500)}\nmore`);
    expect(long.length).toBe(200);
    expect(long.endsWith('...')).toBe(true);
    expect(launchErrorMessage('chromium', '')).toBe('Could not start the browser.');
  });
});
