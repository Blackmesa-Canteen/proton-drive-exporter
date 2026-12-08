import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

import { formatBytes, formatElapsed } from '../tui/progress.js';

/**
 * Integrity helpers shared by `--verify`, `--verify-after` and the offer at the end of a run.
 *
 * What each check proves (shown to the user before the question and in the verify summary):
 * - Phase 1 files are compared with the SHA-1 that the uploading app declared to Proton for the
 *   file's active revision (`activeRevision.claimedDigests.sha1`). That value comes from Proton,
 *   not from the official CLI, so a match shows the bytes on disk are the bytes that were
 *   uploaded, independent of the CLI that downloaded them.
 * - Docs/Sheets exports are compared with the SHA-256 recorded when this tool saved them. They
 *   cannot be compared with anything in Proton: the editor converts the document on export.
 */

/** SHA-1 of a file as lowercase hex, streamed (the file is never read into memory at once). */
export async function sha1File(file: string): Promise<string> {
  const hash = createHash('sha1');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Two lines on what a verification proves and what it cannot prove. */
export const VERIFY_EXPLANATION: readonly string[] = [
  'Files are compared with the SHA-1 the uploading app declared to Proton (independent of the ' +
    'official CLI that downloaded them).',
  'Docs and Sheets are compared with the checksum recorded at download time; they cannot be ' +
    "compared with Proton's copy, because the editor converts them on export.",
];

/**
 * Hashing speed assumed for the time estimate: reading from an SSD and hashing in one pass. A
 * deliberately modest figure (NVMe drives are faster, hard disks and network shares slower).
 */
export const SSD_HASH_BYTES_PER_SECOND = 400 * 1024 * 1024;

export interface VerifyPlan {
  /** Files that would be hashed (phase 1 with a recorded SHA-1, phase 2 exports). */
  files: number;
  bytes: number;
}

/** Rough hashing time in milliseconds (at least 1 s). Pure. */
export function estimateHashMs(bytes: number, bytesPerSecond = SSD_HASH_BYTES_PER_SECOND): number {
  return Math.max(1_000, Math.ceil(bytes / bytesPerSecond) * 1_000);
}

/** The question at the end of a run. Pure. */
export function verifyOfferQuestion(plan: Readonly<VerifyPlan>): string {
  return (
    `Verify the export now? It hashes every downloaded file (${plan.files} ` +
    `file${plan.files === 1 ? '' : 's'}, about ${formatBytes(plan.bytes)}) and takes roughly ` +
    `${formatElapsed(estimateHashMs(plan.bytes))} on an SSD; you can also run it later with --verify.`
  );
}

export interface VerifyOfferInput {
  interactive: boolean;
  /** `--verify-after` was given. */
  verifyAfter: boolean;
  /** The run downloaded or exported at least one file. */
  exportedSomething: boolean;
}

/**
 * What to do at the end of an export run: `run` the verification (`--verify-after`), `ask` the
 * user (interactive, something was exported; the answer defaults to No), or `skip`.
 * Non-interactive runs never ask. Pure.
 */
export function verifyOfferDecision(input: Readonly<VerifyOfferInput>): 'run' | 'ask' | 'skip' {
  if (input.verifyAfter) return 'run';
  if (input.interactive && input.exportedSomething) return 'ask';
  return 'skip';
}
