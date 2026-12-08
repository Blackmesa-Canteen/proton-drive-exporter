/**
 * Remote and local path rules of the official CLI, mirrored from its source at tag `cli/v0.9.0`
 * (cli/src/cli/paths.ts and cli/src/commands/fileSystem/downloadPathValidation.ts). Used to build
 * remote paths for `filesystem list|info|download` and to predict where `filesystem download`
 * places a node, so phase 2 can put shared Docs and Sheets next to the downloaded files.
 */

/** Node UID as the CLI recognises it in a remote path (paths.ts `isNodeUid`). */
const CLI_NODE_UID =
  /^([a-zA-Z0-9=_-]{88,108}|[a-zA-Z0-9_-]{22})~([a-zA-Z0-9=_-]{88,108}|[a-zA-Z0-9_-]{22})$/;

/** True when the CLI would treat `segment` as a node UID rather than a name. */
export function isCliNodeUid(segment: string): boolean {
  return CLI_NODE_UID.test(segment);
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * One remote path segment for a node name: `/` is escaped as `\/` (paths.ts `joinPathSegments`).
 * Returns null for names the CLI's parser cannot round-trip (a trailing backslash would escape
 * the following separator) or that contain control characters (refused by the allowlist).
 */
export function escapeRemoteSegment(name: string): string | null {
  if (name.length === 0 || name.endsWith('\\') || CONTROL_CHARS.test(name)) return null;
  return name.replaceAll('/', '\\/');
}

/** Characters the CLI replaces with `_` in local names (downloadPathValidation.ts). */
// eslint-disable-next-line no-control-regex
const ILLEGAL_SEGMENT_CHARS = /[\x00-\x1f\x7f<>:"|?*\\/]/g;

/**
 * The local name `filesystem download` gives a node (`sanitizePathSegmentForLocalFilesystem`,
 * Linux and macOS branch): illegal characters become `_`, `.` becomes `_`, `..` becomes `__`.
 */
export function cliLocalSegment(name: string): string {
  const segment = name.replace(ILLEGAL_SEGMENT_CHARS, '_');
  if (segment.length === 0 || segment === '.') return '_';
  if (segment === '..') return '__';
  return segment;
}

/** Characters that make the CLI expand a local path as a glob (localPath.ts). */
const LOCAL_GLOB_CHARS = /[*?[{]/;

/** True when the CLI would treat `localPath` as a glob pattern instead of a folder. */
export function looksGlobbed(localPath: string): boolean {
  return LOCAL_GLOB_CHARS.test(localPath);
}
