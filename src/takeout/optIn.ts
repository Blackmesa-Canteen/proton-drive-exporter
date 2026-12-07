/**
 * Opt-in sections that `takeout run` does not cover (PLAN.md 3.1b). Milestone M3.
 *
 * TODO(M3, PLAN.md 3.1b): shared-with-me. Enumerate `/shared-with-me` with
 * `filesystem list --json` (sequential, paced), build `shared-with-me/manifest.json` with the
 * owner of each root, queue shared Docs/Sheets for phase 2, then
 * `filesystem download --recursive --preserve=timestamps` each root into `shared-with-me/`.
 * Duplicate root names: export the first, report the others with their UIDs, never guess.
 *
 * TODO(M3, PLAN.md 3.1b): trash inventory. `filesystem list /trash --json` (top level only),
 * write `trash/inventory.json` (name, uid, type, size, trash time). Never download or restore.
 */

/** Sections accepted by `--include` that are not implemented yet. */
export const NOT_YET_IMPLEMENTED_SECTIONS = ['shared-with-me', 'trash'] as const;

export class NotImplementedError extends Error {
  override readonly name = 'NotImplementedError';
}

/** TODO(M3, PLAN.md 3.1b): shared-with-me enumeration and download. */
export function exportSharedWithMe(): Promise<never> {
  return Promise.reject(
    new NotImplementedError('shared-with-me export arrives in milestone M3 (PLAN.md 3.1b)'),
  );
}

/** TODO(M3, PLAN.md 3.1b): trash inventory (never downloaded, never restored). */
export function inventoryTrash(): Promise<never> {
  return Promise.reject(
    new NotImplementedError('trash inventory arrives in milestone M3 (PLAN.md 3.1b)'),
  );
}
