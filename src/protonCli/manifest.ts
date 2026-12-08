import { z } from 'zod';

/**
 * Schemas for the official CLI's JSON output and takeout manifests.
 *
 * Node fields were verified against `proton-drive` 0.9.0 on 2026-12-08 (`filesystem list --json`
 * and `filesystem info --json` of folders; redacted copies in test/fixtures/real/). Manifest
 * shapes follow the upstream source at tag `cli/v0.9.0` (docs/facts.md (verified facts)). Every object
 * schema stays loose: unknown extra fields pass through, so a newer CLI that adds fields still
 * parses.
 */

/** Exact reason the official CLI records for Docs/Sheets it skips (cli exportNode.ts). */
export const DOCS_SKIP_REASON = 'Docs or Sheets are not supported in takeout.';

export const PROTON_DOC_MEDIA_TYPE = 'application/vnd.proton.doc';
export const PROTON_SHEET_MEDIA_TYPE = 'application/vnd.proton.sheet';

/** SDK `Result<string, Error>` as serialised by the CLI. */
export const NameResultSchema = z.discriminatedUnion('ok', [
  z.looseObject({ ok: z.literal(true), value: z.string() }),
  z.looseObject({ ok: z.literal(false), error: z.unknown() }),
]);
export type NameResult = z.infer<typeof NameResultSchema>;

/**
 * SDK `Author` (`Result<string | null, UnverifiedAuthorError>`): verified `{ok: true, value}`
 * where value is an e-mail address, or null for an anonymous author.
 */
export const AuthorResultSchema = z.discriminatedUnion('ok', [
  z.looseObject({ ok: z.literal(true), value: z.string().nullable() }),
  z.looseObject({ ok: z.literal(false), error: z.unknown() }),
]);
export type AuthorResult = z.infer<typeof AuthorResultSchema>;

/** Lowercase node type: `file`, `folder`, `album`, `photo` (verified lowercase for folders). */
export const NodeTypeSchema = z.string().regex(/^[a-z][a-z_-]*$/, 'expected a lowercase type');

/**
 * The SDK `NodeEntity` as printed by `filesystem list --json` and `filesystem info --json`
 * (verified shape, 0.9.0). `parentUid` is absent on section roots, `mediaType` on folders,
 * `folder` on files. Other fields (`deprecatedShareId`, `activeRevision`, `trashTime`, ...) pass
 * through.
 */
export const NodeEntitySchema = z.looseObject({
  uid: z.string().min(1),
  parentUid: z.string().min(1).optional(),
  name: NameResultSchema,
  keyAuthor: AuthorResultSchema,
  nameAuthor: AuthorResultSchema,
  directRole: z.string().min(1),
  ownedBy: z.looseObject({
    email: z.string().optional(),
    organization: z.unknown().optional(),
  }),
  type: NodeTypeSchema,
  mediaType: z.string().min(1).optional(),
  isShared: z.boolean(),
  isSharedByUrl: z.boolean(),
  creationTime: z.iso.datetime(),
  modificationTime: z.iso.datetime(),
  folder: z
    .looseObject({
      isImported: z.boolean(),
      claimedModificationTime: z.iso.datetime().optional(),
    })
    .optional(),
  treeEventScopeId: z.string().min(1).optional(),
});
export type NodeEntity = z.infer<typeof NodeEntitySchema>;

/**
 * The name the official CLI uses for a node in remote paths (cli/src/cli/node.ts `getName`): the
 * decrypted name, or the node UID when the name is empty or could not be decrypted.
 */
export function cliNodeName(node: Pick<NodeEntity, 'uid' | 'name'>): string {
  const name = node.name.ok ? node.name.value : '';
  return name.length > 0 ? name : node.uid;
}

/** `{originalName, error?}` as written by takeout (transferManifest.ts `SerializedName`). */
const SerializedName = {
  /** null when the name could not be decrypted. */
  originalName: z.string().nullable(),
  error: z.unknown().optional(),
};

/** Upstream `TransferManifestSkippedItem`: `path` is relative to the section root (POSIX). */
export const SkippedItemSchema = z.looseObject({
  ...SerializedName,
  path: z.string(),
  uid: z.string().min(1),
  reason: z.string(),
});
export type SkippedItem = z.infer<typeof SkippedItemSchema>;

/**
 * Upstream `TransferManifestItem` (source-verified; takeout records no size and no digest). Kept
 * tolerant. This tool adds optional fields: `claimedSize`, `claimedSha1` and `revisionUid` (what
 * the uploading app declared for the active revision, from the listing of a `--path` or
 * shared-with-me run, or fetched by `--verify --fetch-digests`), and `claimedDigestsFetchedAt`
 * (when `--fetch-digests` asked the CLI). They are typed loosely here so that one odd value never
 * makes a whole section manifest unreadable; `--verify` validates each value before use.
 */
export const TakeoutItemSchema = z.looseObject({
  originalName: z.string().nullable().optional(),
  path: z.string().optional(),
  uid: z.string().optional(),
  claimedSize: z.unknown().optional(),
  claimedSha1: z.unknown().optional(),
  revisionUid: z.unknown().optional(),
  claimedDigestsFetchedAt: z.unknown().optional(),
});
export type TakeoutItem = z.infer<typeof TakeoutItemSchema>;

/** Upstream `TransferManifestError`: `{path?, uid?, error: string}`; `error` kept tolerant. */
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

/** One exported version in a takeout per-file manifest; `path` is relative to the manifest. */
export const TakeoutRevisionSchema = z.looseObject({
  uid: z.string().optional(),
  creationTime: z.string().optional(),
  path: z.string().min(1),
});

/**
 * Takeout per-file manifest `<file>.manifest.json` (or `manifest.json` inside a revisions folder),
 * upstream `TakeoutManifestNode` at cli/v0.9.0 (exportNode.ts). Source-verified only; no real
 * takeout has been run yet. It records no size and no checksum, only where each version was
 * written, so phase 1 can be verified for existence only.
 */
export const TakeoutNodeManifestSchema = z.looseObject({
  ...SerializedName,
  uid: z.string().min(1),
  mediaType: z.string().optional(),
  latestRevision: TakeoutRevisionSchema.optional(),
  previousRevisions: z.array(TakeoutRevisionSchema).optional(),
  failedRevisions: z.array(z.unknown()).optional(),
});
export type TakeoutNodeManifest = z.infer<typeof TakeoutNodeManifestSchema>;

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
