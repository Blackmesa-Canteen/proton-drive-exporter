import { rm, writeFile } from 'node:fs/promises';

/**
 * The container entrypoint sets `PDE_VIEWER_FLAG_FILE` to `open.flag` in the folder the viewer
 * serves. While the file exists, `http://127.0.0.1:6080/open.flag` answers 200 and the
 * `scripts/pde` watcher on the host opens the viewer tab; it opens it again only for a new flag
 * after the old one was removed. So the tab opens only when the user is needed (a login), never
 * just because the browser started.
 */
export function viewerFlagFile(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = env.PDE_VIEWER_FLAG_FILE?.trim();
  return file !== undefined && file.length > 0 ? file : undefined;
}

/** Writes the flag (content: an ISO timestamp, nothing else). */
export async function raiseViewerFlag(file: string, now: Date = new Date()): Promise<void> {
  await writeFile(file, `${now.toISOString()}\n`, { mode: 0o600 });
}

/** Removes the flag; nothing happens if it is already gone. */
export async function lowerViewerFlag(file: string): Promise<void> {
  await rm(file, { force: true });
}

/**
 * Runs `ask` (the login prompt) with the flag raised, and removes the flag when `ask` settles, so
 * a later login request opens the tab again. Without `PDE_VIEWER_FLAG_FILE` it only runs `ask`.
 * A flag that cannot be written or removed never stops the run: `onError` hears about it.
 */
export async function withViewerFlag<T>(
  ask: () => Promise<T>,
  options: {
    env?: NodeJS.ProcessEnv;
    now?: () => Date;
    onError?: (error: unknown) => void;
  } = {},
): Promise<T> {
  const file = viewerFlagFile(options.env);
  if (file === undefined) return ask();
  const onError = options.onError ?? (() => undefined);
  try {
    await raiseViewerFlag(file, options.now?.());
  } catch (error) {
    onError(error);
  }
  try {
    return await ask();
  } finally {
    await lowerViewerFlag(file).catch(onError);
  }
}
