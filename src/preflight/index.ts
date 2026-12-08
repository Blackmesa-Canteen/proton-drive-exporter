import type { ExportConfig } from '../config.js';
import { runProtonCli } from '../protonCli/spawn.js';
import type { PreflightResult } from '../tui/preflight.js';
import { verifyCliChecksum, type ChecksumResult, type CliChecksums } from './checksums.js';
import { locateCli, type LocateCliOptions } from './locate.js';
import {
  NotLoggedInError,
  probeLogin,
  probeVersion,
  type RunProtonCli,
  type VersionInfo,
} from './probes.js';

export * from './checksums.js';
export * from './locate.js';
export * from './probes.js';

/** Everything preflight learned. It is a `PreflightResult`, so the TUI panel renders it as is. */
export interface PreflightReport extends PreflightResult {
  checksum: ChecksumResult | null;
  version: VersionInfo | null;
  /** Root sections printed by the login probe (empty unless logged in). */
  rootSections: string[];
  /** The first blocking problem. The run must stop when this is set. */
  error: Error | null;
}

export interface PreflightDeps {
  run?: RunProtonCli;
  /** Pin list; defaults to the bundled cli-checksums.json. */
  checksums?: CliChecksums;
  locate?: LocateCliOptions;
}

function emptyReport(): PreflightReport {
  return {
    cliPath: null,
    checksumVerified: null,
    cliVersion: null,
    sdkVersion: null,
    loggedIn: null,
    warnings: [],
    checksum: null,
    version: null,
    rootSections: [],
    error: null,
  };
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function versionWarnings(checksum: ChecksumResult, version: VersionInfo): string[] {
  const warnings: string[] = [];
  if (version.cliVersion === null) {
    warnings.push('Could not read the CLI version from "proton-drive version --json".');
  } else if (checksum.version !== undefined && !version.cliVersion.includes(checksum.version)) {
    warnings.push(
      `The binary matches the pinned checksum of CLI ${checksum.version}, but reports version ` +
        `${version.cliVersion}.`,
    );
  }
  return warnings;
}

/**
 * Runs the login probe and returns an updated copy of `report`. Used by `runPreflight` and to
 * re-check after the user logged in with `proton-drive auth login` in another terminal.
 */
export async function recheckLogin(
  report: Readonly<PreflightReport>,
  run: RunProtonCli = runProtonCli,
): Promise<PreflightReport> {
  if (report.cliPath === null) return { ...report };
  try {
    const login = await probeLogin(report.cliPath, run);
    return { ...report, loggedIn: true, rootSections: login.rootSections, error: null };
  } catch (error) {
    if (error instanceof NotLoggedInError) {
      return { ...report, loggedIn: false, rootSections: [], error };
    }
    return { ...report, loggedIn: null, rootSections: [], error: asError(error) };
  }
}

/**
 * Preflight (docs/history/PLAN.md 3.0), in order, stopping at the first blocking problem:
 * 1. locate the binary (`--cli-path`, PATH, `~/.local/bin`);
 * 2. SHA-512 against cli-checksums.json; an unknown binary is never executed unless
 *    `--allow-unverified-cli` is set;
 * 3. `version --json`;
 * 4. login probe `filesystem list / --json`.
 * Never throws for expected failures: they are returned in `error` so the panel can show how far
 * preflight got.
 */
export async function runPreflight(
  config: Pick<ExportConfig, 'cliPath' | 'allowUnverifiedCli'>,
  deps: PreflightDeps = {},
): Promise<PreflightReport> {
  const run = deps.run ?? runProtonCli;
  const report = emptyReport();

  try {
    report.cliPath = await locateCli(config, deps.locate);
  } catch (error) {
    return { ...report, error: asError(error) };
  }

  try {
    const checksum = await verifyCliChecksum(report.cliPath, {
      allowUnverified: config.allowUnverifiedCli,
      ...(deps.checksums !== undefined ? { checksums: deps.checksums } : {}),
    });
    report.checksum = checksum;
    report.checksumVerified = checksum.verified;
    report.unverifiedAllowed = !checksum.verified;
  } catch (error) {
    return { ...report, checksumVerified: false, error: asError(error) };
  }

  try {
    const version = await probeVersion(report.cliPath, run);
    report.version = version;
    report.cliVersion = version.cliVersion;
    report.sdkVersion = version.sdkVersion;
    if (report.checksum !== null) report.warnings = versionWarnings(report.checksum, version);
  } catch (error) {
    return { ...report, error: asError(error) };
  }

  return recheckLogin(report, run);
}
