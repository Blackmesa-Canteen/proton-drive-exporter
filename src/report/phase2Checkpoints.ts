import { emptyPhase2Report, type Phase2Report } from '../docsExport/run.js';
import type { Logger } from '../util/logger.js';
import {
  withPhase2,
  writeExporterManifest,
  writeExporterManifestSync,
  type ExporterManifest,
} from './exporterManifest.js';

/** `report.aborted.reason` after Ctrl-C. */
export const INTERRUPTED_REASON = 'interrupted by the user';

/** Exit code after Ctrl-C (128 + SIGINT). */
export const INTERRUPTED_EXIT_CODE = 130;

/** How long a clean browser close may take after Ctrl-C before the process exits anyway. */
const CLOSE_TIMEOUT_MS = 10_000;

export interface Phase2CheckpointOptions {
  outDir: string;
  /** The manifest phase 2 started from; every write is this with the phase 2 fields replaced. */
  manifest: ExporterManifest;
  /** Documents selected for this run. */
  total: number;
  now: () => Date;
  logger?: Logger;
  /** Prints the one line shown when Ctrl-C stops phase 2. */
  onInterrupt: (message: string) => void;
  /** Closes the browser cleanly (no-op when none is open). */
  closeBrowser: () => Promise<void>;
  /** Default `process.exit`. */
  exit?: (code: number) => void;
}

export interface Phase2Checkpoints {
  /** Writes `in-progress` with an empty report. Throws when the manifest cannot be written. */
  start(): Promise<void>;
  /** Writes `in-progress` with `report` (a snapshot is taken). Writes are serialized. */
  checkpoint(report: Readonly<Phase2Report>): Promise<void>;
  /** Removes the handlers. After an interrupt, returns a promise that settles at the exit. */
  stop(): Promise<void> | undefined;
  readonly interrupted: boolean;
}

/**
 * Keeps `exporter-manifest.json` current while phase 2 runs, so it never claims less (or more)
 * than what is on disk:
 *
 * - `in-progress` before the first document and after each one (`checkpoint`);
 * - Ctrl-C (SIGINT, a handler installed until `stop`): one line, `aborted` with
 *   `interrupted by the user` and the documents finished so far, the browser closed cleanly,
 *   then exit code 130. Nothing else is written after that;
 * - `process.exit` from elsewhere during phase 2 (the interactive spinner of @clack/prompts reads
 *   Ctrl-C as a key in raw mode and calls `process.exit(0)`, so no SIGINT arrives; Playwright's
 *   own SIGINT handler may exit first): an `exit` listener writes `aborted` synchronously if
 *   that has not happened yet, and turns exit code 0 into 130.
 */
export function startPhase2Checkpoints(options: Phase2CheckpointOptions): Phase2Checkpoints {
  const { outDir, manifest, logger } = options;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  let latest: Phase2Report = emptyPhase2Report(options.total, options.now());
  let writes: Promise<unknown> = Promise.resolve();
  let interrupted = false;
  let abortedWritten = false;
  let exiting: Promise<void> | undefined;

  const abortedManifest = (reason: string) =>
    withPhase2(manifest, 'aborted', {
      ...latest,
      aborted: { reason },
      finishedAt: options.now().toISOString(),
    });

  const writeInProgress = (report: Readonly<Phase2Report>): Promise<void> => {
    latest = structuredClone(report);
    const snapshot = latest;
    const write = writes
      .catch(() => undefined)
      .then(async () => {
        if (interrupted) return;
        await writeExporterManifest(outDir, withPhase2(manifest, 'in-progress', snapshot));
      });
    writes = write;
    return write;
  };

  const onExit = (code: number) => {
    if (abortedWritten) return;
    const reason =
      interrupted || code === 0 || code === INTERRUPTED_EXIT_CODE
        ? INTERRUPTED_REASON
        : `the process exited during phase 2 (exit code ${code})`;
    try {
      writeExporterManifestSync(outDir, abortedManifest(reason));
      abortedWritten = true;
    } catch {
      // Nothing left to report to: the process is exiting.
    }
    if (reason === INTERRUPTED_REASON && !process.exitCode) {
      process.exitCode = INTERRUPTED_EXIT_CODE;
    }
  };

  const onSigint = () => {
    if (interrupted) {
      // A second Ctrl-C: stop waiting for the browser.
      if (!abortedWritten) onExit(INTERRUPTED_EXIT_CODE);
      exit(INTERRUPTED_EXIT_CODE);
      return;
    }
    interrupted = true;
    options.onInterrupt(
      'Interrupted: phase 2 stopped; exporter-manifest.json records the documents finished so far.',
    );
    exiting = (async () => {
      // An in-flight checkpoint lands first, so it cannot overwrite the aborted state.
      await writes.catch(() => undefined);
      try {
        await writeExporterManifest(outDir, abortedManifest(INTERRUPTED_REASON));
        abortedWritten = true;
      } catch (error) {
        logger?.debug({ error: String(error) }, 'could not write the interrupted manifest');
      }
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        options.closeBrowser().catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timer);
      exit(INTERRUPTED_EXIT_CODE);
    })();
  };

  process.on('SIGINT', onSigint);
  process.on('exit', onExit);

  return {
    start: () => writeInProgress(latest),
    checkpoint: (report) => writeInProgress(report),
    stop() {
      process.removeListener('SIGINT', onSigint);
      if (!interrupted) {
        process.removeListener('exit', onExit);
        return undefined;
      }
      // The exit listener stays as the fallback until the process exits.
      return exiting;
    },
    get interrupted() {
      return interrupted;
    },
  };
}
