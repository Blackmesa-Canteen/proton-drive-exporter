import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';

import { z } from 'zod';

/** Download page that publishes the official SHA-512 values (HANDOFF.md section 1). */
export const CLI_DOWNLOAD_PAGE = 'https://proton.me/download/drive/cli/index.html';

const Sha512Hex = z
  .string()
  .regex(/^[0-9a-f]{128}$/, 'expected a lowercase hex SHA-512 digest (128 characters)');

/** Schema of `cli-checksums.json` at the repository root. */
export const CliChecksumsSchema = z.object({
  $comment: z.string().optional(),
  versions: z.record(
    z.string().regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/, 'expected a semver version'),
    z.object({
      releaseDate: z.string().optional(),
      /** Target (for example `linux-x64`) to SHA-512 hex digest. */
      sha512: z.record(z.string().min(1), Sha512Hex),
    }),
  ),
});
export type CliChecksums = z.infer<typeof CliChecksumsSchema>;

/** `cli-checksums.json` sits at the package root, two levels above src/preflight and dist/preflight. */
export const DEFAULT_CHECKSUMS_URL = new URL('../../cli-checksums.json', import.meta.url);

export async function loadCliChecksums(
  source: URL | string = DEFAULT_CHECKSUMS_URL,
): Promise<CliChecksums> {
  const text = await readFile(source, 'utf8');
  return CliChecksumsSchema.parse(JSON.parse(text));
}

export interface ChecksumResult {
  verified: boolean;
  /** Lowercase hex SHA-512 of the binary. */
  sha512: string;
  /** CLI version whose pinned digest matched. */
  version?: string;
  /** Target (os-arch) whose pinned digest matched. */
  target?: string;
}

export class UnverifiedCliError extends Error {
  override readonly name = 'UnverifiedCliError';
  readonly sha512: string;

  constructor(binary: string, sha512: string) {
    super(
      [
        `The proton-drive binary at ${binary} does not match any SHA-512 pinned in cli-checksums.json.`,
        `Its SHA-512 is ${sha512}.`,
        `Verify it yourself: run "sha512sum ${binary}" and compare the result with the value for your`,
        `version and platform on ${CLI_DOWNLOAD_PAGE}.`,
        'If it matches an official release this tool does not know yet, re-run with',
        '--allow-unverified-cli. If it does not match, do not use that binary.',
      ].join('\n'),
    );
    this.sha512 = sha512;
  }
}

/** Streams the file through SHA-512 and returns the lowercase hex digest. */
export async function sha512File(file: string): Promise<string> {
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

/** Returns the pinned version and target for `sha512`, if any. */
export function findPinnedChecksum(
  checksums: CliChecksums,
  sha512: string,
): { version: string; target: string } | undefined {
  const digest = sha512.toLowerCase();
  for (const [version, entry] of Object.entries(checksums.versions)) {
    for (const [target, pinned] of Object.entries(entry.sha512)) {
      if (pinned === digest) return { version, target };
    }
  }
  return undefined;
}

export interface VerifyCliChecksumOptions {
  /** Pin list; defaults to the bundled cli-checksums.json. */
  checksums?: CliChecksums;
  /** `--allow-unverified-cli`: return `{verified: false}` instead of throwing. */
  allowUnverified?: boolean;
}

/**
 * Computes the binary's SHA-512 and looks it up in the pin list. An unknown digest throws
 * `UnverifiedCliError` unless `allowUnverified` is set, in which case `verified` is false.
 */
export async function verifyCliChecksum(
  binary: string,
  options: VerifyCliChecksumOptions = {},
): Promise<ChecksumResult> {
  const checksums = options.checksums ?? (await loadCliChecksums());
  const sha512 = await sha512File(binary);
  const pinned = findPinnedChecksum(checksums, sha512);
  if (pinned) return { verified: true, sha512, ...pinned };
  if (options.allowUnverified !== true) throw new UnverifiedCliError(binary, sha512);
  return { verified: false, sha512 };
}
