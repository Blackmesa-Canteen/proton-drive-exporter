import type { DocumentExportResult } from '../docsExport/exporter.js';

/**
 * One spinner line per document for phase 2. Never includes names, IDs or paths: the spinner is
 * visible on screen and in terminal logs. Pure.
 */
export function formatDocumentProgress(
  index: number,
  total: number,
  result: Readonly<DocumentExportResult> | null,
): string {
  const prefix = `Document ${index + 1}/${total}`;
  if (result === null) return `${prefix}: opening in the editor`;
  const exported = result.outcomes.filter((o) => o.status === 'exported').length;
  const failed = result.outcomes.filter((o) => o.status === 'failed').length;
  const skipped = result.outcomes.filter((o) => o.status === 'skipped');
  if (failed > 0) return `${prefix}: failed (${failed} format${failed === 1 ? '' : 's'})`;
  if (exported > 0) return `${prefix}: exported ${exported} file${exported === 1 ? '' : 's'}`;
  const reason = skipped[0]?.status === 'skipped' ? skipped[0].reason : 'nothing to do';
  return `${prefix}: skipped (${reason})`;
}

/**
 * Where the user can see the browser window when it is not on their own screen. The container
 * entrypoint sets `PDE_BROWSER_HINT` to the viewer address and password; a native run has none.
 */
export function browserWindowHint(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const hint = env.PDE_BROWSER_HINT?.trim();
  return hint !== undefined && hint.length > 0 ? hint : undefined;
}

/**
 * Container only (viewer hint set): where the browser and its login live. The panel line before
 * these already says that the browser runs inside the container, so they do not repeat it.
 */
export const VIEWER_SAFETY_LINES: readonly string[] = [
  'The viewer is reachable only from this machine, with a one-time password.',
  "Choosing 'remember me' keeps the login in the pde-browser volume on this disk; " +
    '--logout-after removes it.',
];

/**
 * The `scripts/pde` wrapper opens the viewer in a browser tab on the host when the tool asks the
 * user to sign in (see `viewerFlag.ts`), and says so with `PDE_VIEWER_AUTO_OPEN=1` (not set with
 * `PDE_NO_AUTO_OPEN=1`).
 */
export function viewerAutoOpens(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PDE_VIEWER_AUTO_OPEN === '1';
}

/** Phase 2 panel lines about the browser window and signing in; none when headless. Pure. */
export function phase2BrowserNotes(
  headless: boolean,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (headless) return [];
  const hint = browserWindowHint(env);
  if (hint === undefined) {
    return [
      'A browser window opens on this desktop with its own profile; sign in there if Proton asks.',
    ];
  }
  return [
    viewerAutoOpens(env)
      ? 'The browser runs inside the container on this machine. Nothing pops up unless Proton ' +
        `asks you to sign in; then a tab opens by itself. You can watch anytime at ${hint}.`
      : `The browser runs inside the container on this machine. Open ${hint} to watch it; sign ` +
        'in there if Proton asks.',
    ...VIEWER_SAFETY_LINES,
  ];
}

/** Shown before phase 2 asks the user to log in (interactive, headed only). */
export function loginPrompt(env: NodeJS.ProcessEnv = process.env): string {
  const hint = browserWindowHint(env);
  if (hint === undefined) return 'Log in in the browser window, then press Enter';
  return viewerAutoOpens(env)
    ? `Sign in in the tab that just opened (${hint} if it did not), then press Enter`
    : `Log in in the browser window at ${hint}, then press Enter`;
}

/** Why phase 2 cannot continue without a person at a visible browser window. */
export const LOGIN_NEEDS_HEADED_MESSAGE =
  'The browser is not logged in to Proton. Run this tool once in a terminal without --headless ' +
  'and without --non-interactive, log in in the browser window when asked, then run again. ' +
  'The login is kept in the browser profile; this tool never handles your password.';

/** One outcome per document: failed if any format failed, exported if any was exported. Pure. */
export function documentOutcomeOf(
  result: Readonly<DocumentExportResult>,
): 'exported' | 'skipped' | 'failed' {
  if (result.outcomes.some((o) => o.status === 'failed')) return 'failed';
  if (result.outcomes.some((o) => o.status === 'exported')) return 'exported';
  return 'skipped';
}

/** Running per-document totals for the phase 2 progress line. */
export class Phase2Tally {
  exported = 0;
  skipped = 0;
  failed = 0;

  record(result: Readonly<DocumentExportResult>): void {
    this[documentOutcomeOf(result)] += 1;
  }

  get done(): number {
    return this.exported + this.skipped + this.failed;
  }
}
