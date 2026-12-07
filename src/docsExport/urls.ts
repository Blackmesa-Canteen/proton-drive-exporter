import type { EditorKind } from './selectors.js';

/** Editor entry point (SDK `getNodeUrl`, HANDOFF.md section 1). */
export const EDITOR_BASE_URL = 'https://docs.proton.me/doc';

/** The browser may only talk to these hosts and their subdomains. */
export const DEFAULT_ALLOWED_HOSTS: readonly string[] = ['proton.me'];

/** Schemes that never leave the browser; always allowed. */
const LOCAL_SCHEMES: ReadonlySet<string> = new Set(['blob:', 'data:', 'about:']);

/**
 * `https://docs.proton.me/doc?type=<doc|sheet>&mode=open&volumeId=<v>&linkId=<l>`. The URL only
 * holds node IDs, nothing secret. Existing query parameters of `base` are kept (tests use that).
 */
export function buildEditorUrl(
  ids: { volumeId: string; linkId: string },
  type: EditorKind,
  base: string = EDITOR_BASE_URL,
): string {
  const url = new URL(base);
  url.searchParams.set('type', type);
  url.searchParams.set('mode', 'open');
  url.searchParams.set('volumeId', ids.volumeId);
  url.searchParams.set('linkId', ids.linkId);
  return url.toString();
}

function hostMatches(hostname: string, host: string): boolean {
  const h = hostname.toLowerCase();
  const allowed = host.toLowerCase();
  return h === allowed || h.endsWith(`.${allowed}`);
}

/**
 * Origin allowlist for every request the page makes: `proton.me` and its subdomains, plus
 * `blob:`, `data:` and `about:`. Anything unparsable is refused.
 */
export function isAllowedRequestUrl(
  rawUrl: string,
  allowedHosts: readonly string[] = DEFAULT_ALLOWED_HOSTS,
): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (LOCAL_SCHEMES.has(url.protocol)) return true;
  if (!['https:', 'http:', 'wss:', 'ws:'].includes(url.protocol)) return false;
  return allowedHosts.some((host) => hostMatches(url.hostname, host));
}

/** A page URL that means "log in first". `hostname` is exact (string) or a pattern. */
export interface LoginRule {
  hostname: string | RegExp;
  /** When set, the path must match too. */
  pathPattern?: RegExp;
}

/**
 * ASSUMPTION (unverified against real Proton): an expired or missing session sends the editor to
 * `account.proton.me` (any path). Login/sign-in paths on other proton.me hosts count too.
 * Tests swap these rules for a path-based rule on 127.0.0.1.
 */
export const DEFAULT_LOGIN_RULES: readonly LoginRule[] = [
  { hostname: 'account.proton.me' },
  { hostname: /(^|\.)proton\.me$/i, pathPattern: /^\/(login|signin|sign-in)(\/|$)/i },
];

export function isLoginUrl(rawUrl: string, rules: readonly LoginRule[] = DEFAULT_LOGIN_RULES) {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  return rules.some((rule) => {
    const hostOk =
      typeof rule.hostname === 'string'
        ? url.hostname.toLowerCase() === rule.hostname.toLowerCase()
        : rule.hostname.test(url.hostname);
    return hostOk && (rule.pathPattern === undefined || rule.pathPattern.test(url.pathname));
  });
}
