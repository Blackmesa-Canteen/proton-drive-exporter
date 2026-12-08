import { pino, type DestinationStream, type Logger } from 'pino';

export type { Logger } from 'pino';

export interface LoggerOptions {
  verbose: boolean;
}

/**
 * Structured logger, written to stderr so stdout stays free for machine-readable output.
 *
 * Logging policy (docs/history/PLAN.md section 4): at `info` and above, never log volume or link IDs, node
 * UIDs, document names or local paths of content. Such details may be logged at `debug` only,
 * which is enabled by `--verbose`. Nothing is redacted automatically yet, so this rule is
 * enforced by review.
 */
export function createLogger(
  options: LoggerOptions,
  destination: DestinationStream = pino.destination({ fd: 2, sync: true }),
): Logger {
  return pino(
    {
      name: 'proton-drive-exporter',
      level: options.verbose ? 'debug' : 'info',
      base: null,
      timestamp: pino.stdTimeFunctions.isoTime,
    },
    destination,
  );
}
