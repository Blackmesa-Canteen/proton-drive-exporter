import { chromium, type BrowserContext, type Page } from 'playwright';

import type { ExportConfig } from '../config.js';
import type { Logger } from '../util/logger.js';
import { resolveProfile, type BrowserProfile, type ProfileOptions } from './profile.js';
import { DEFAULT_ALLOWED_HOSTS, isAllowedRequestUrl } from './urls.js';

export const VIEWPORT = { width: 1280, height: 900 } as const;

export class BrowserLaunchError extends Error {
  override readonly name = 'BrowserLaunchError';
}

export interface BrowserSession {
  /** The single tab. Phase 2 never opens another one. */
  page: Page;
  profile: BrowserProfile;
  /** Requests aborted by the origin allowlist so far. */
  readonly blockedRequests: number;
  close(): Promise<void>;
}

export interface BrowserSessionOptions {
  /** Hosts (and their subdomains) the page may reach. Default: proton.me. */
  allowedHosts?: readonly string[];
  profile?: ProfileOptions;
  logger?: Logger;
}

export type OpenBrowserSession = (
  config: Pick<
    ExportConfig,
    'headless' | 'browserChannel' | 'ephemeralProfile' | 'outDir' | 'verbose'
  >,
  options?: BrowserSessionOptions,
) => Promise<BrowserSession>;

export function launchErrorMessage(channel: ExportConfig['browserChannel'], detail: string) {
  const missing = /executable doesn't exist|browserType\.launch|install/i.test(detail);
  const hint =
    channel === 'chromium'
      ? 'Install the bundled browser once with "pnpm exec playwright install chromium", or use an ' +
        'installed Chrome with --browser-channel chrome.'
      : `Check that ${channel === 'chrome' ? 'Google Chrome' : 'Microsoft Edge'} is installed, ` +
        'or drop --browser-channel to use the bundled Chromium.';
  return `Could not start the browser${missing ? ' (browser not installed)' : ''}. ${hint}`;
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
  const profile = await resolveProfile(config, options.profile);

  let context: BrowserContext;
  try {
    context = await chromium.launchPersistentContext(profile.dir, {
      headless: config.headless,
      ...(config.browserChannel !== 'chromium' ? { channel: config.browserChannel } : {}),
      acceptDownloads: true,
      viewport: VIEWPORT,
      serviceWorkers: 'block',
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
  return {
    page,
    profile,
    get blockedRequests() {
      return blocked;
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
  };
};
