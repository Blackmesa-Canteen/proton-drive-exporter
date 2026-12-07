import { z } from 'zod';

/**
 * Schemas for the official CLI's JSON output and takeout manifests.
 *
 * Shapes follow the upstream source as read on 2026-12-08 (see HANDOFF.md section 1). Fields not
 * yet verified against a real run are kept loose (`looseObject`, optional) on purpose; tighten
 * them once HANDOFF.md section 3 records the real output.
 */

/** Exact reason the official CLI records for Docs/Sheets it skips (cli exportNode.ts). */
export const DOCS_SKIP_REASON = 'Docs or Sheets are not supported in takeout.';

export const PROTON_DOC_MEDIA_TYPE = 'application/vnd.proton.doc';
export const PROTON_SHEET_MEDIA_TYPE = 'application/vnd.proton.sheet';

/** SDK `Result<string, Error>` as serialised by the CLI. */
export const NameResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), value: z.string() }),
  z.object({ ok: z.literal(false), error: z.unknown() }),
]);
export type NameResult = z.infer<typeof NameResultSchema>;

/** The subset of the SDK `NodeEntity` this tool relies on. Other fields pass through. */
export const NodeEntitySchema = z.looseObject({
  uid: z.string().min(1),
  parentUid: z.string().min(1).optional(),
  name: NameResultSchema,
  // Lowercase `file` / `folder` per the SDK; not yet verified against CLI output, so any string.
  type: z.string().min(1),
  mediaType: z.string().optional(),
  ownedBy: z
    .looseObject({
      email: z.string().optional(),
      organization: z.string().optional(),
    })
    .optional(),
});
export type NodeEntity = z.infer<typeof NodeEntitySchema>;

export const SkippedItemSchema = z.looseObject({
  path: z.string(),
  uid: z.string().min(1),
  originalName: z.string(),
  error: z.unknown().optional(),
  reason: z.string(),
});
export type SkippedItem = z.infer<typeof SkippedItemSchema>;

/** Exported item entry. Exact fields unverified; only `path` and `uid` are expected. */
export const TakeoutItemSchema = z.looseObject({
  path: z.string().optional(),
  uid: z.string().optional(),
});
export type TakeoutItem = z.infer<typeof TakeoutItemSchema>;

/** Error entry. Exact fields unverified. */
export const TakeoutErrorSchema = z.looseObject({
  path: z.string().optional(),
  uid: z.string().optional(),
  error: z.unknown().optional(),
});
export type TakeoutError = z.infer<typeof TakeoutErrorSchema>;

/** `<out>/<section>/manifest.json` */
export const SectionManifestSchema = z.looseObject({
  items: z.array(TakeoutItemSchema),
  skippedItems: z.array(SkippedItemSchema),
  errors: z.array(TakeoutErrorSchema),
});
export type SectionManifest = z.infer<typeof SectionManifestSchema>;

/** `<out>/manifest.json` */
export const RunManifestSchema = z.looseObject({
  version: z.literal(1),
  startedAt: z.string(),
  finishedAt: z.string(),
  cliVersion: z.string(),
  sdkVersion: z.string().optional(),
  included: z.array(z.string()),
  sections: z.record(z.string(), z.unknown()),
});
export type RunManifest = z.infer<typeof RunManifestSchema>;

export class InvalidNodeUidError extends Error {
  override readonly name = 'InvalidNodeUidError';
  constructor() {
    // The UID itself is not included: logs at info level must not contain IDs.
    super('Invalid node UID: expected "<volumeId>~<linkId>"');
  }
}

export interface SplitNodeUid {
  volumeId: string;
  linkId: string;
}

/** Splits an SDK node UID (`volumeId~linkId`). Throws `InvalidNodeUidError` otherwise. */
export function splitNodeUid(uid: string): SplitNodeUid {
  const parts = uid.split('~');
  const [volumeId, linkId] = parts;
  if (parts.length !== 2 || !volumeId || !linkId) {
    throw new InvalidNodeUidError();
  }
  return { volumeId, linkId };
}

interface HasMediaType {
  mediaType?: string | undefined;
}

export function isProtonDoc(node: HasMediaType): boolean {
  return node.mediaType === PROTON_DOC_MEDIA_TYPE;
}

export function isProtonSheet(node: HasMediaType): boolean {
  return node.mediaType === PROTON_SHEET_MEDIA_TYPE;
}

/** True for a takeout skipped item that is a Proton Doc or Sheet (to be exported in phase 2). */
export function isDocsSkippedItem(item: Pick<SkippedItem, 'reason'>): boolean {
  return item.reason === DOCS_SKIP_REASON;
}
