import { intro, note } from '@clack/prompts';

import { getSymbols, type Symbols } from './symbols.js';

export const TOOL_DOES: readonly string[] = [
  "Exports files, device backups and photos with Proton's official proton-drive CLI.",
  'Exports Proton Docs and Sheets as office files through the real Proton web editor.',
  'Works one document at a time, at a human pace, in a browser window you can watch.',
];

export const TOOL_NEVER: readonly string[] = [
  'Never changes anything in your Proton account: no uploads, renames, moves, trash or edits.',
  'Never asks for, reads or stores your Proton password, tokens or cookies.',
  'Never sends telemetry or contacts anything other than Proton.',
];

export const TOS_NOTE =
  'Automation follows Proton Terms clause 2.10: traffic stays indistinguishable from a person ' +
  'using the official apps. Exported files are plaintext; store them somewhere encrypted.';

export function formatWelcome(symbols: Readonly<Symbols>): string {
  return [
    'What it does:',
    ...TOOL_DOES.map((line) => `  ${symbols.bullet} ${line}`),
    '',
    'What it never does:',
    ...TOOL_NEVER.map((line) => `  ${symbols.bullet} ${line}`),
    '',
    TOS_NOTE,
  ].join('\n');
}

export function renderWelcome(): void {
  intro('proton-drive-exporter');
  note(formatWelcome(getSymbols()), 'Read-only export of your Proton Drive');
}
