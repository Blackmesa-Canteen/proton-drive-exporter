import type { RunProtonCli } from '../preflight/probes.js';
import { NodeEntitySchema } from '../protonCli/manifest.js';
import { parseStreamedJsonArray, runProtonCli } from '../protonCli/spawn.js';
import { sleep as defaultSleep, type Sleep } from '../util/sleep.js';
import { CLI_CALL_DELAY_MS } from './docsQueue.js';

/** Lists the direct children of a remote path. Returns the raw JSON elements. */
export type ListChildren = (remotePath: string) => Promise<unknown[]>;

export class ListError extends Error {
  override readonly name = 'ListError';
  readonly code: number | null;
  constructor(code: number | null) {
    // The remote path is not included: it can contain private folder names.
    super(`"proton-drive filesystem list" failed with exit code ${String(code)}`);
    this.code = code;
  }
}

/** Default lister: `proton-drive filesystem list <path> --json`. */
export function createCliLister(binary: string, run: RunProtonCli = runProtonCli): ListChildren {
  return async (remotePath) => {
    const result = await run(binary, ['filesystem', 'list', remotePath], {
      signal: AbortSignal.timeout(120_000),
    });
    if (result.code !== 0) throw new ListError(result.code);
    return parseStreamedJsonArray(result.stdout);
  };
}

/** Returns the uid a remote path resolves to, or null when it does not resolve. */
export type ResolveUid = (remotePath: string) => Promise<string | null>;

/**
 * Default resolver: `proton-drive filesystem info <path> --json`, which prints one node object
 * (verified shape, 0.9.0). Any failure gives null.
 */
export function createCliUidResolver(binary: string, run: RunProtonCli = runProtonCli): ResolveUid {
  return async (remotePath) => {
    try {
      const result = await run(binary, ['filesystem', 'info', remotePath], {
        signal: AbortSignal.timeout(60_000),
      });
      if (result.code !== 0) return null;
      const parsed = NodeEntitySchema.safeParse(JSON.parse(result.stdout.trim()));
      return parsed.success ? parsed.data.uid : null;
    } catch {
      return null;
    }
  };
}

export interface PacedListerOptions {
  sleep?: Sleep;
  /** Pause before every call but the first. Default `CLI_CALL_DELAY_MS`. */
  delayMs?: number;
  /** Called after every list call (also a failed one) with the number of calls so far. */
  onCall?: (calls: number) => void;
}

export interface PacedLister {
  list: ListChildren;
  /** Calls made so far. */
  readonly calls: number;
}

/** Wraps a lister with a pause between calls. Callers must await each call (one in flight). */
export function pacedLister(list: ListChildren, options: PacedListerOptions = {}): PacedLister {
  const pause = options.sleep ?? defaultSleep;
  const delayMs = options.delayMs ?? CLI_CALL_DELAY_MS;
  let calls = 0;
  return {
    async list(remotePath) {
      if (calls > 0) await pause(delayMs);
      calls += 1;
      try {
        return await list(remotePath);
      } finally {
        options.onCall?.(calls);
      }
    },
    get calls() {
      return calls;
    },
  };
}

/**
 * Size of a file node, if the output carries one: the first finite non-negative number among
 * `activeRevision.claimedSize` (the plaintext size the uploading app declared), then
 * `activeRevision.storageSize` and `totalStorageSize` (encrypted sizes, slightly larger), then
 * `size`. For totals and estimates only; the integrity checks use `claimedContent` instead.
 */
export function nodeSize(raw: unknown): number | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  const revision =
    typeof record.activeRevision === 'object' && record.activeRevision !== null
      ? (record.activeRevision as Record<string, unknown>)
      : {};
  for (const value of [
    revision.claimedSize,
    revision.storageSize,
    record.totalStorageSize,
    record.size,
  ]) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
}

/** What the uploading app declared about a file's content (`activeRevision`), as far as known. */
export interface ClaimedContent {
  /** `activeRevision.claimedSize`: plaintext size in bytes. */
  claimedSize?: number;
  /** `activeRevision.claimedDigests.sha1`: SHA-1 of the plaintext, lowercase hex. */
  claimedSha1?: string;
  /** `activeRevision.uid`: the revision the two values above belong to. */
  revisionUid?: string;
}

const SHA1_HEX = /^[0-9a-f]{40}$/i;

/** A SHA-1 as 40 lowercase hex characters, or undefined for anything else. Pure. */
export function normaliseSha1(value: unknown): string | undefined {
  return typeof value === 'string' && SHA1_HEX.test(value) ? value.toLowerCase() : undefined;
}

/** A whole number of bytes, or undefined. Pure. */
export function byteCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * The claimed size and SHA-1 of a file node's active revision (official CLI 0.9.0, verified on
 * 2026-12-08 with `filesystem list` and `filesystem info` on /my-files/pde-test:
 * `activeRevision.claimedSize` and `activeRevision.claimedDigests.sha1`, next to
 * `claimedDigests.sha1Verified`). Proton Docs/Sheets have neither. Only valid values are
 * returned; nothing is guessed from the encrypted `storageSize`. Pure.
 */
export function claimedContent(raw: unknown): ClaimedContent {
  if (typeof raw !== 'object' || raw === null) return {};
  const revision = (raw as Record<string, unknown>).activeRevision;
  if (typeof revision !== 'object' || revision === null) return {};
  const record = revision as Record<string, unknown>;
  const digests =
    typeof record.claimedDigests === 'object' && record.claimedDigests !== null
      ? (record.claimedDigests as Record<string, unknown>)
      : {};
  const claimedSize = byteCount(record.claimedSize);
  const claimedSha1 = normaliseSha1(digests.sha1);
  const revisionUid =
    typeof record.uid === 'string' && record.uid.length > 0 ? record.uid : undefined;
  return {
    ...(claimedSize !== undefined ? { claimedSize } : {}),
    ...(claimedSha1 !== undefined ? { claimedSha1 } : {}),
    ...(revisionUid !== undefined && (claimedSize !== undefined || claimedSha1 !== undefined)
      ? { revisionUid }
      : {}),
  };
}
