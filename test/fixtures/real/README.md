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

## `/my-files/pde-test` (recorded 2026-12-08 for `--path`)

`pde-test` is a throwaway test folder on the maintainer's account; the names inside it are test
data and are kept. Redaction as above, except that names are not replaced: e-mail addresses
(`keyAuthor`, `nameAuthor`, `ownedBy.email`, `activeRevision.contentAuthor`) become
`"<redacted>"`, `claimedDigests.sha1` becomes `"<redacted>"`, and IDs are synthetic
(`PdeTestVol…~PdeTestLnk…`, 22 characters each; revision UIDs `vol~link~rev` keep their three
parts). Four calls, one at a time, all exit 0, about 3 s each, nothing on stderr.

| File                                              | Command                                                        | Notes                                                                                                                                                                                                                                                                       |
| ------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `filesystem-info-pde-test.json`                   | `filesystem info /my-files/pde-test --json`                    | One folder object, same fields as a listing element, with `parentUid`. A path by name below `/my-files` resolves.                                                                                                                                                           |
| `filesystem-list-pde-test.stdout.txt`             | `filesystem list /my-files/pde-test --json`                    | 1 file, 7 folders. First real **file node**: `mediaType`, `totalStorageSize`, `activeRevision{uid, state, creationTime, contentAuthor, storageSize, isImported, claimedSize, claimedModificationTime, claimedDigests, claimedAdditionalMetadata}`, no `folder`.             |
| `filesystem-list-pde-test-office.stdout.txt`      | `filesystem list /my-files/pde-test/office --json`             | 4 files: a .docx, a .xlsx, one **Proton Doc** (`mediaType` `application/vnd.proton.doc`) and one **Proton Sheet** (`application/vnd.proton.sheet`). Docs/Sheets have `type` `"file"`, an `activeRevision` without `claimedSize` (`storageSize` 0) and a `totalStorageSize`. |
| `filesystem-list-pde-test-deep-level2.stdout.txt` | `filesystem list /my-files/pde-test/deep/level1/level2 --json` | A path four names deep resolves; 1 file and 1 folder.                                                                                                                                                                                                                       |

Not recorded yet (no such node on the account, or the command was not run): shared-with-me roots,
trashed nodes, `/devices` entries, `filesystem download` output, takeout manifests and
`takeout run --json` stdout.
