import { describe, expect, it } from 'vitest';

import { isInteractive } from '../../src/tui/interactive.js';
import { formatDocumentProgress } from '../../src/tui/phase2.js';
import { PLACEHOLDER_PREFLIGHT, formatPreflight } from '../../src/tui/preflight.js';
import {
  ASCII_SYMBOLS,
  UNICODE_SYMBOLS,
  getSymbols,
  supportsUnicode,
} from '../../src/tui/symbols.js';
import {
  VIEWER_SAFETY_LINES,
  browserWindowHint,
  loginPrompt,
  phase2BrowserNotes,
} from '../../src/tui/phase2.js';
import { formatWelcome } from '../../src/tui/welcome.js';

describe('isInteractive', () => {
  it('requires a TTY on stdin and no --non-interactive', () => {
    expect(isInteractive({ nonInteractive: false, stdinIsTTY: true })).toBe(true);
    expect(isInteractive({ nonInteractive: true, stdinIsTTY: true })).toBe(false);
    expect(isInteractive({ nonInteractive: false, stdinIsTTY: false })).toBe(false);
  });
});

describe('symbols', () => {
  it('falls back to ASCII on dumb and Linux console terminals', () => {
    expect(supportsUnicode({ TERM: 'dumb' }, 'linux')).toBe(false);
    expect(supportsUnicode({ TERM: 'linux' }, 'linux')).toBe(false);
    expect(supportsUnicode({ TERM: 'xterm-256color' }, 'linux')).toBe(true);
    expect(supportsUnicode({}, 'win32')).toBe(false);
    expect(supportsUnicode({ WT_SESSION: '1' }, 'win32')).toBe(true);
    expect(getSymbols(false)).toBe(ASCII_SYMBOLS);
    expect(getSymbols(true)).toBe(UNICODE_SYMBOLS);
  });

  it('uses only ASCII characters in the fallback set', () => {
    for (const symbol of Object.values(ASCII_SYMBOLS)) {
      expect(symbol).toMatch(/^[\x20-\x7e]+$/);
    }
  });
});

describe('welcome', () => {
  it('is a single short line without disclaimers', () => {
    const text = formatWelcome();
    expect(text.split('\n')).toHaveLength(1);
    expect(text).toContain('Read-only export');
    expect(text).not.toMatch(/never|terms|2\.10/i);
  });
});

describe('login prompt', () => {
  it('names the viewer address when the container provides one', () => {
    expect(loginPrompt({})).toBe('Log in in the browser window, then press Enter');
    expect(browserWindowHint({ PDE_BROWSER_HINT: '  ' })).toBeUndefined();
    const env = { PDE_BROWSER_HINT: 'http://127.0.0.1:6080/vnc.html (password: abc)' };
    expect(loginPrompt(env)).toBe(
      'Log in in the browser window at http://127.0.0.1:6080/vnc.html (password: abc), then press Enter',
    );
  });

  it('points at the tab ./pde just opened when it opens the viewer by itself', () => {
    const env = {
      PDE_BROWSER_HINT: 'http://127.0.0.1:6080/vnc.html (password: abc)',
      PDE_VIEWER_AUTO_OPEN: '1',
    };
    expect(loginPrompt(env)).toBe(
      'Sign in in the tab that just opened (http://127.0.0.1:6080/vnc.html (password: abc) if it did not), then press Enter',
    );
    // Without a viewer there is no tab to point at.
    expect(loginPrompt({ PDE_VIEWER_AUTO_OPEN: '1' })).toBe(
      'Log in in the browser window, then press Enter',
    );
  });
});

describe('phase 2 browser notes', () => {
  const hint = { PDE_BROWSER_HINT: 'http://127.0.0.1:6080/vnc.html (password: abc)' };

  it('native headed run: one line about the desktop window', () => {
    expect(phase2BrowserNotes(false, {})).toEqual([
      'A browser window opens on this desktop with its own profile; sign in there if Proton asks.',
    ]);
  });

  it('container: when the tab opens, then the two safety lines (no repeated sentence)', () => {
    expect(VIEWER_SAFETY_LINES).toEqual([
      'The viewer is reachable only from this machine, with a one-time password.',
      "Choosing 'remember me' keeps the login in the pde-browser volume on this disk; --logout-after removes it.",
    ]);
    expect(phase2BrowserNotes(false, { ...hint, PDE_VIEWER_AUTO_OPEN: '1' })).toEqual([
      'The browser runs inside the container on this machine. Nothing pops up unless Proton asks ' +
        'you to sign in; then a tab opens by itself. You can watch anytime at ' +
        'http://127.0.0.1:6080/vnc.html (password: abc).',
      ...VIEWER_SAFETY_LINES,
    ]);
    expect(phase2BrowserNotes(false, hint)).toEqual([
      'The browser runs inside the container on this machine. Open ' +
        'http://127.0.0.1:6080/vnc.html (password: abc) to watch it; sign in there if Proton asks.',
      ...VIEWER_SAFETY_LINES,
    ]);
    for (const env of [hint, { ...hint, PDE_VIEWER_AUTO_OPEN: '1' }]) {
      const text = phase2BrowserNotes(false, env).join('\n');
      expect(text.split('The browser runs inside the container')).toHaveLength(2);
    }
  });

  it('headless: nothing about a window', () => {
    expect(phase2BrowserNotes(true, { ...hint, PDE_VIEWER_AUTO_OPEN: '1' })).toEqual([]);
  });
});

describe('preflight panel', () => {
  it('renders the placeholder as not checked', () => {
    expect(formatPreflight(PLACEHOLDER_PREFLIGHT, ASCII_SYMBOLS)).toEqual([
      'Official CLI    [ ] not located',
      'Checksum        [ ] not checked',
      'CLI version     [ ] unknown',
      'SDK version     [ ] unknown',
      'Logged in       [ ] not checked',
    ]);
  });

  it('renders fake checked data and the login hint', () => {
    const lines = formatPreflight(
      {
        cliPath: '/usr/local/bin/proton-drive',
        checksumVerified: true,
        cliVersion: '0.9.0',
        sdkVersion: '0.25.0',
        loggedIn: false,
      },
      ASCII_SYMBOLS,
    );
    expect(lines).toEqual([
      'Official CLI    [ok] /usr/local/bin/proton-drive',
      'Checksum        [ok] SHA-512 verified',
      'CLI version     0.9.0',
      'SDK version     0.25.0',
      'Logged in       [x] no',
      '',
      'Log in outside this tool with: proton-drive auth login',
    ]);
  });
});

describe('preflight panel (M1 fields)', () => {
  it('shows an allowed unverified binary and warnings', () => {
    const lines = formatPreflight(
      {
        cliPath: '/home/user/.local/bin/proton-drive',
        checksumVerified: false,
        unverifiedAllowed: true,
        cliVersion: '0.9.1',
        sdkVersion: null,
        loggedIn: true,
        warnings: ['Could not read the SDK version.'],
      },
      ASCII_SYMBOLS,
    );
    expect(lines).toEqual([
      'Official CLI    [ok] /home/user/.local/bin/proton-drive',
      'Checksum        [!] not pinned (allowed by --allow-unverified-cli)',
      'CLI version     0.9.1',
      'SDK version     [ ] unknown',
      'Logged in       [ok] yes',
      '',
      '[!] Could not read the SDK version.',
    ]);
  });

  it('still shows a mismatch as a failure when not allowed', () => {
    const lines = formatPreflight(
      { ...PLACEHOLDER_PREFLIGHT, cliPath: '/x', checksumVerified: false },
      ASCII_SYMBOLS,
    );
    expect(lines[1]).toBe('Checksum        [x] MISMATCH or unknown version');
  });
});

describe('phase 2 progress', () => {
  const base = { uid: 'v~secret', kind: 'doc' as const, editorUrl: null };
  it('shows the position and the outcome, never the document', () => {
    expect(formatDocumentProgress(0, 12, null)).toBe('Document 1/12: opening in the editor');
    expect(
      formatDocumentProgress(1, 12, {
        ...base,
        outcomes: [
          { status: 'exported', format: 'docx', file: '/out/Secret.docx', bytes: 1, sha256: 'a' },
          { status: 'exported', format: 'md', file: '/out/Secret.md', bytes: 1, sha256: 'b' },
        ],
      }),
    ).toBe('Document 2/12: exported 2 files');
    expect(
      formatDocumentProgress(2, 12, {
        ...base,
        outcomes: [{ status: 'skipped', format: null, reason: 'trashed' }],
      }),
    ).toBe('Document 3/12: skipped (trashed)');
    expect(
      formatDocumentProgress(3, 12, {
        ...base,
        outcomes: [{ status: 'failed', format: 'docx', error: 'x', retryable: true }],
      }),
    ).toBe('Document 4/12: failed (1 format)');
  });
});
