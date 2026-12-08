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
 * Size of a file node, if the output carries one. UNVERIFIED (no file node has been recorded from
 * the real CLI yet; the SDK NodeEntity has `activeRevision.claimedSize` / `storageSize` and
 * `totalStorageSize`): the first finite non-negative number among those, then `size`, is used.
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
