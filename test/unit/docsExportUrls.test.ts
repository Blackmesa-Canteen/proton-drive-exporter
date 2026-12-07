import { describe, expect, it } from 'vitest';

import {
  DEFAULT_LOGIN_RULES,
  EDITOR_BASE_URL,
  buildEditorUrl,
  isAllowedRequestUrl,
  isLoginUrl,
} from '../../src/docsExport/urls.js';

describe('editor URL', () => {
  it('matches the SDK getNodeUrl format', () => {
    expect(EDITOR_BASE_URL).toBe('https://docs.proton.me/doc');
    expect(buildEditorUrl({ volumeId: 'vol==', linkId: 'link-1' }, 'doc')).toBe(
      'https://docs.proton.me/doc?type=doc&mode=open&volumeId=vol%3D%3D&linkId=link-1',
    );
    expect(buildEditorUrl({ volumeId: 'v', linkId: 'l' }, 'sheet')).toBe(
      'https://docs.proton.me/doc?type=sheet&mode=open&volumeId=v&linkId=l',
    );
  });

  it('keeps existing query parameters of the base (mock page variants)', () => {
    expect(
      buildEditorUrl({ volumeId: 'v', linkId: 'l' }, 'doc', 'http://127.0.0.1:1/doc?kind=sheet'),
    ).toBe('http://127.0.0.1:1/doc?kind=sheet&type=doc&mode=open&volumeId=v&linkId=l');
  });
});

describe('origin allowlist', () => {
  it.each([
    ['https://docs.proton.me/doc?x=1', true],
    ['https://proton.me/', true],
    ['https://account.proton.me/login', true],
    ['wss://docs-rts.proton.me/ws', true],
    ['https://DOCS.PROTON.ME/', true],
    ['blob:https://docs.proton.me/0b9c', true],
    ['data:image/png;base64,AAAA', true],
    ['about:blank', true],
    ['https://evilproton.me/', false],
    ['https://proton.me.evil.example/', false],
    ['https://example.com/?proton.me', false],
    ['https://fonts.googleapis.com/css', false],
    ['ftp://proton.me/file', false],
    ['file:///etc/passwd', false],
    ['chrome-extension://abc/x.js', false],
    ['not a url', false],
  ])('%s -> %s', (url, allowed) => {
    expect(isAllowedRequestUrl(url)).toBe(allowed);
  });

  it('accepts a custom host list (tests)', () => {
    expect(isAllowedRequestUrl('http://127.0.0.1:4000/doc', ['127.0.0.1'])).toBe(true);
    expect(isAllowedRequestUrl('http://127.0.0.2:4000/doc', ['127.0.0.1'])).toBe(false);
    expect(isAllowedRequestUrl('https://docs.proton.me/', ['127.0.0.1'])).toBe(false);
  });
});

describe('login detection', () => {
  it.each([
    ['https://account.proton.me/login', true],
    ['https://account.proton.me/docs?product=docs', true],
    ['https://proton.me/login', true],
    ['https://docs.proton.me/sign-in', true],
    ['https://docs.proton.me/doc?type=doc&mode=open', false],
    ['https://docs.proton.me/login-help', false],
    ['https://account.proton.me.evil.example/login', false],
    ['https://example.com/login', false],
    ['garbage', false],
  ])('%s -> %s', (url, login) => {
    expect(isLoginUrl(url, DEFAULT_LOGIN_RULES)).toBe(login);
  });

  it('supports a host plus path rule (mock on 127.0.0.1)', () => {
    const rules = [{ hostname: '127.0.0.1', pathPattern: /^\/account\.proton\.me(\/|$)/ }];
    expect(isLoginUrl('http://127.0.0.1:9/account.proton.me/login', rules)).toBe(true);
    expect(isLoginUrl('http://127.0.0.1:9/doc?type=doc', rules)).toBe(false);
    expect(isLoginUrl('http://127.0.0.2:9/account.proton.me/login', rules)).toBe(false);
  });
});
