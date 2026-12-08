import { intro, log } from '@clack/prompts';

/** One line: what this run does. The README carries the guarantees and the legal notes. */
export const WELCOME_LINE =
  'Read-only export of your Proton Drive: files through the official CLI, Docs and Sheets ' +
  'through the Proton web editor.';

export function formatWelcome(): string {
  return WELCOME_LINE;
}

export function renderWelcome(): void {
  intro('proton-drive-exporter');
  log.info(formatWelcome());
}
