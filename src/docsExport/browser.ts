import { chromium, type BrowserContext, type Page } from 'playwright';

import type { ExportConfig } from '../config.js';
import type { Logger } from '../util/logger.js';
import {
  clearStaleProfileLocks,
  resolveProfile,
  type BrowserProfile,
  type ProfileOptions,
} from './profile.js';
import { DEFAULT_ALLOWED_HOSTS, isAllowedRequestUrl } from './urls.js';

export const VIEWPORT = { width: 1280, height: 900 } as const;

/**
 * Extra Chromium switches. `--hide-crash-restore-bubble`: no "Restore pages?" bubble after a run
 * that ended with a hard kill (the persistent profile remembers the crash).
 */
export const CHROMIUM_ARGS: readonly string[] = ['--hide-crash-restore-bubble'];

export class BrowserLaunchError extends Error {
  override readonly name = 'BrowserLaunchError';
}

export interface BrowserSession {
  /** The single tab. Phase 2 never opens another one. */
  page: Page;
  profile: BrowserProfile;
  /** Requests aborted by the origin allowlist so far. */
  readonly blockedRequests: number;
  /** True when the browser or its context closed without `close()`/`detach()` (crash, kill). */
  readonly disconnected: boolean;
  /** Closes the browser and disposes the profile (a temporary profile is deleted). */
  close(): Promise<void>;
  /**
   * Closes the browser but keeps the profile, for a relaunch with `reuseProfile` after a crash.
   * The caller then owns the profile and must dispose of it (the relaunched session does).
   */
  detach(): Promise<BrowserProfile>;
}

export interface BrowserSessionOptions {
  /** Hosts (and their subdomains) the page may reach. Default: proton.me. */
  allowedHosts?: readonly string[];
  profile?: ProfileOptions;
  /** Relaunch with this profile (from `detach()`) instead of resolving one. */
  reuseProfile?: BrowserProfile;
  logger?: Logger;
}

export type OpenBrowserSession = (
  config: Pick<
    ExportConfig,
    'headless' | 'browserChannel' | 'ephemeralProfile' | 'outDir' | 'verbose'
  >,
  options?: BrowserSessionOptions,
) => Promise<BrowserSession>;

/** Longest part of a launch error shown to the user. */
const LAUNCH_DETAIL_MAX = 200;

/**
 * The first line of a Playwright launch error that says something: without the
 * `browserType.launchPersistentContext:` prefix, the call log, colour codes and the boxes Playwright
 * draws around hints; at most `LAUNCH_DETAIL_MAX` characters. Pure.
 */
export function launchErrorSummary(detail: string): string {
  const text = detail
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split(/\n\s*Call log:/)[0] as string;
  const line =
    text
      .split('\n')
      .map((part) =>
        part
          .replace(/^\s*browserType\.\w+:\s*/, '')
          .replace(/[\u2500-\u257f]/g, '')
          .trim(),
      )
      .find((part) => /[A-Za-z0-9]/.test(part)) ?? '';
  return line.length > LAUNCH_DETAIL_MAX ? `${line.slice(0, LAUNCH_DETAIL_MAX - 3)}...` : line;
}

/**
 * What the user sees when the browser does not start. "Not installed" only for Playwright's own
 * wording (`Executable doesn't exist`, or `Chromium distribution '...' is not found` for
 * `--browser-channel`); a locked profile gets its own advice; anything else shows the error's
 * first line so the real cause is visible.
 */
export function launchErrorMessage(channel: ExportConfig['browserChannel'], detail: string) {
  if (/executable doesn't exist|chromium distribution\b.*\bnot found/i.test(detail)) {
    const hint =
      channel === 'chromium'
        ? 'Install the bundled browser once with "pnpm exec playwright install chromium", or use ' +
          'an installed Chrome with --browser-channel chrome.'
        : `Check that ${channel === 'chrome' ? 'Google Chrome' : 'Microsoft Edge'} is installed, ` +
          'or drop --browser-channel to use the bundled Chromium.';
    return `Could not start the browser (browser not installed). ${hint}`;
  }
  if (/profile appears to be in use/i.test(detail)) {
    return (
      'Could not start the browser: its profile is locked by another browser process. This tool ' +
      'clears stale locks by itself; if this persists, make sure no other run of ' +
      'proton-drive-exporter is active.'
    );
  }
  const summary = launchErrorSummary(detail);
  return summary.length > 0
    ? `Could not start the browser: ${summary}`
    : 'Could not start the browser.';
}

/**
 * Persistent Playwright context in the profile directory, one tab, downloads accepted, and an
 * origin allowlist on every request: anything not on proton.me (or a subdomain) is aborted.
 * Service workers are blocked so that no request can bypass the route (ASSUMPTION: the editor
 * works without its service worker).
 */
export const openBrowserSession: OpenBrowserSession = async (config, options = {}) => {
  const allowedHosts = options.allowedHosts ?? DEFAULT_ALLOWED_HOSTS;
  const logger = options.logger;
  const profile = options.reuseProfile ?? (await resolveProfile(config, options.profile));

  try {
    const removed = await clearStaleProfileLocks(profile.dir);
    if (removed.length > 0) logger?.debug({ removed }, 'removed stale browser profile locks');
  } catch (error) {
    // Not fatal: if a lock is still there, the launch below reports the profile as in use.
    logger?.debug({ error: String(error) }, 'could not remove the browser profile locks');
  }

  let context: BrowserContext;
  try {
    context = await chromium.launchPersistentContext(profile.dir, {
      headless: config.headless,
      ...(config.browserChannel !== 'chromium' ? { channel: config.browserChannel } : {}),
      acceptDownloads: true,
      viewport: VIEWPORT,
      serviceWorkers: 'block',
      args: [...CHROMIUM_ARGS],
    });
  } catch (error) {
    await profile.dispose();
    const detail = error instanceof Error ? error.message : String(error);
    logger?.debug({ detail }, 'browser launch failed');
    throw new BrowserLaunchError(launchErrorMessage(config.browserChannel, detail));
  }

  let blocked = 0;
  try {
    await context.route('**/*', async (route) => {
      const url = route.request().url();
      if (isAllowedRequestUrl(url, allowedHosts)) {
        await route.fallback();
        return;
      }
      blocked += 1;
      logger?.debug({ url }, 'blocked a request outside the origin allowlist');
      await route.abort('blockedbyclient');
    });
    // HTTP routes do not see WebSockets; refuse those to other hosts as well.
    await context.routeWebSocket(
      (url) => !isAllowedRequestUrl(url.toString(), allowedHosts),
      async (ws) => {
        blocked += 1;
        logger?.debug({ url: ws.url() }, 'blocked a WebSocket outside the origin allowlist');
        await ws.close();
      },
    );
  } catch (error) {
    await context.close().catch(() => undefined);
    await profile.dispose();
    throw error;
  }

  const existing = context.pages();
  const page = existing[0] ?? (await context.newPage());
  for (const extra of existing.slice(1)) await extra.close();
  // One tab only: anything the app opens on its own is closed again.
  context.on('page', (other) => {
    if (other === page) return;
    logger?.debug('closing a tab the page opened');
    void other.close().catch(() => undefined);
  });

  let closed = false;
  let disconnected = false;
  context.on('close', () => {
    if (closed) return;
    disconnected = true;
    logger?.debug('the browser closed unexpectedly');
  });
  return {
    page,
    profile,
    get blockedRequests() {
      return blocked;
    },
    get disconnected() {
      return disconnected;
    },
    async close() {
      if (closed) return;
      closed = true;
      try {
        await context.close();
      } finally {
        await profile.dispose();
      }
    },
    async detach() {
      if (!closed) {
        closed = true;
        // After a crash the context may already be gone: closing again must not fail the relaunch.
        await context.close().catch((error: unknown) => {
          logger?.debug({ error: String(error) }, 'closing the disconnected browser failed');
        });
      }
      return profile;
    },
  };
};
