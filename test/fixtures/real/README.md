# Real-shape fixtures (redacted)

Recorded on 2026-12-08 from the official `proton-drive` CLI 0.9.0 (linux-x64, checksum pinned,
SDK js@0.22.2) against the maintainer's own account with read-only commands. **These are the
real field shapes**; the values are redacted:

- every `name.value`, `keyAuthor.value`, `nameAuthor.value`, `ownedBy.email` and
  `deprecatedShareId` is replaced by `"<redacted>"`;
- volume and link IDs are replaced by synthetic IDs of the same format (22 characters,
  `volumeId~linkId`), consistently, so `uid` / `parentUid` relations are preserved;
- timestamps, booleans, `type` and `directRole` are as printed.

| File                                       | Command                                                             | Notes                                                                                                                                                          |
| ------------------------------------------ | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `filesystem-info-my-files.json`            | `filesystem info /my-files --json`                                  | One object (not an array, no wrapper). The section root has no `parentUid`. Indentation is ours.                                                               |
| `filesystem-list-my-files.stdout.txt`      | `filesystem list /my-files --json`                                  | Streamed array, one element per line. The account has one top-level folder.                                                                                    |
| `filesystem-list-folder-by-uid.stdout.txt` | `filesystem list /my-files/<FOLDER-UID> --json`                     | 3 of 15 children. Shows that a UID segment addresses a folder below a section root, and the optional `deprecatedShareId` and `folder.claimedModificationTime`. |
| `filesystem-list-empty.stdout.txt`         | `filesystem list /shared-with-me --json`, `/trash`, `/photos-trash` | All three were empty on this account (exit 0). Exact whitespace of an empty array was not preserved.                                                           |

Not recorded yet (no such node on the account, or the command was not run): file nodes
(`mediaType`, `activeRevision`, sizes), Docs/Sheets nodes, shared-with-me roots, trashed nodes,
`/devices` entries, takeout manifests and `takeout run --json` stdout.
