# Proton Drive full export: investigation (2026-12-08)

Goal: export everything from a Proton Drive account on Linux, including Proton Docs and
Proton Sheets, which the web app refuses to include in folder downloads.

## 1. Official building blocks

| Item | Status | Notes |
| --- | --- | --- |
| `ProtonDriveApps/sdk` (GitHub, MIT, 828 stars) | Active, updated 2026-12-07 | TypeScript, C#, Kotlin, Swift clients. Personal non-commercial use explicitly allowed under the README "Usage Guidelines for Personal Projects". Not yet "production ready" for third parties. |
| `@protontech/drive-sdk` on npm | 0.25.0, published 2026-12-01 | Public API: list, download, upload, move, trash, sharing, events. Does **not** include login/SRP or session management; you must bring an authenticated session. |
| `experimental.getDocsKey(nodeUid)` in the SDK | Present, marked experimental | Returns the content session key for a Doc/Sheet node. This is exactly what the web Docs app uses to decrypt document updates. |
| Official `proton-drive` CLI | v0.9.0, released 2026-10-05 | Source is in `cli/` of the SDK repo (Bun + TypeScript). Binaries for linux x64/arm64 (+musl) with SHA-512 checksums, no signatures. Browser-based login, session in libsecret. Has `filesystem download --recursive` and a `takeout` command. Changelog: "Explicitly skip Proton Docs and Sheets". Code comment: "Proton Docs and Sheets have no downloadable content." |
| Docs/Sheets editors (`@proton-docs/docs-editor` 0.35.1, `@proton-docs/sheets-editor` 0.12.8) | **Closed source** | Served from Proton's private registry `pkg.protontech.ch/npm/docs-npm/`. Not on npmjs, not in `ProtonMail/WebClients`. These packages contain the docx/odt/md/xlsx/csv conversion logic. |
| Docs API (from `packages/docs-core` in WebClients, open source) | Readable | `GET docs/volumes/{volumeId}/documents/{linkId}/meta` -> `CommitIDs[]`; `GET .../commits/{commitId}` -> protobuf `Commit` of encrypted Yjs updates; decrypt each update with the docs content key. Export formats the web app supports: docx, odt, html, txt, md, yjs (Docs) and xlsx, ods, csv, tsv (Sheets). |

Key consequence: the open-source parts get you an encrypted-then-decrypted **Yjs** document
state. Turning that into docx/xlsx with full fidelity requires the closed editor packages,
which only run inside the Proton web app.

## 2. Community projects reviewed

| Project | Stars | Lang / license | Docs/Sheets export? | Safety notes |
| --- | --- | --- | --- | --- |
| `roman-16/proton-cli` | 135 | Go / MIT | No. Docs: "Proton Docs and Sheets are not downloaded." | Most complete unofficial CLI (Mail, Drive, Calendar, Pass). Implements SRP with Proton's `go-srp`, keys via `gopenpgp`. Needs full password + 2FA in terminal. Self-described as **unaudited**. Clean security doc, no telemetry, signed binaries. |
| `tirbofish/proton-sdk-rs2` (pdcli) | 22 | Rust / ? | No. `takeout.rs`: "Proton Docs and Sheets are not supported in takeout". | Rust port of the C# SDK, young. |
| `DamianB-BitFlipper/proton-drive-sync` | 691 | TypeScript / GPL-3 | No (sync tool, not export). | Uses the SDK; most popular community project. |
| `ColinMario/Protondrive-for-Linux` | 74 | Go / GPL-3 | No. | Wrapper around official CLI + rclone. |
| `devmobasa/ProtonDriveLinux`, `kosidhar/proton-drive-linux` | 0 / 9 | C# / TS | No. Write HTML placeholder shortcuts for Docs/Sheets. | Confirms nobody has solved it. |
| rclone `protondrive` backend | n/a | Go | No. Forum: "Error syncing a Proton Drive document". | Beta; maintainer considering marking it unsupported. Uses reverse-engineered API bridge. Avoid. |
| `miguelammatos/proton-drive-cli`, `sevenofnine-ai/proton-drive-cli` | 6 / 1 | TS / MIT | No. | Thin SDK wrappers, stale since Feb-May 2026. |
| `tom-barone/proton-drive-photos-export` | 22 | Go / MIT | Photos only. | Not relevant for Docs. |

GitHub-wide code search for `application/vnd.proton.doc` outside Proton's orgs: every hit
either skips these nodes or writes a placeholder. Proton's own UserVoice request
"Download all files (including Docs) like Google Takeout" is still open.

**Conclusion: no existing project, official or community, exports Proton Docs/Sheets
content. Everything else (regular files) is well covered by the official CLI/SDK.**

## 3. Safety verdict on reuse

- Safe and correct to build on: `@protontech/drive-sdk` and the official `proton-drive` CLI
  (official, MIT, open source, browser login so no password in the terminal).
- Acceptable but not required: `roman-16/proton-cli` (well-engineered, honest about being
  unaudited, but it handles your raw password and gives us nothing the official CLI lacks).
- Avoid for this task: rclone backend (reverse-engineered API, Docs failures, unmaintained).
- Nothing on GitHub should be reused for the Docs/Sheets part because nothing exists.

Constraints from the SDK README that the tool must respect:
- Set `x-pm-appversion` as `external-drive-<name>@<semver>-<channel>`; never impersonate
  first-party clients.
- No frequent polling or repeated recursive traversals (a one-shot export is fine).
- Proton plans a cryptographic model change end 2026 / early 2027; pin the SDK version and
  expect to upgrade.

## 4. Options for the Docs/Sheets gap

| Option | Output | Fidelity | Effort | Fragility |
| --- | --- | --- | --- | --- |
| A. Browser automation (Playwright + persistent logged-in Chromium profile) drives the real Docs/Sheets web editor "Download as docx/xlsx" for each node | docx/odt/md for Docs, xlsx/csv for Sheets | Full (Proton's own converter) | Medium | Breaks if Proton changes the UI; mitigated by locating menu items by role/label |
| B. Headless: SDK `getDocsKey` + Docs API + protobuf + decrypt -> Yjs state | `.yjs` (lossless raw) plus best-effort Markdown/HTML via `@lexical/headless` + `@lexical/yjs` for Docs only | Raw: lossless. Markdown: partial (Proton custom nodes unknown). Sheets: raw only, workbook schema is closed | High | Depends on undocumented Docs API and private node schema |
| C. Wait for Proton | n/a | n/a | none | UserVoice request open, no ETA |

## 5. Recommended design

Hybrid tool, Linux-first, in this folder:

1. **Files:** use the official `proton-drive` CLI (`filesystem download --recursive` or
   `takeout`) or the SDK directly for all regular files. Produce a manifest (path, uid,
   mediaType, size, mtime) and a list of skipped Docs/Sheets nodes.
2. **Docs/Sheets (primary):** Playwright with a dedicated local browser profile. User logs in
   once. For each skipped node, open its editor URL (SDK `experimental.getNodeUrl`), trigger
   File > Download in the chosen format, capture the download, write it to the same relative
   path as in Drive. Rate-limit politely.
3. **Docs/Sheets (secondary, optional):** headless raw `.yjs` dump via SDK + Docs API as a
   lossless archive. Not re-importable via the web client (its importer accepts txt, md, html, json, docx, odt only); decoding it later needs the open `yjs` library plus reverse-engineering of Proton's node schema.
4. Resume/idempotency via the manifest; verify sizes/hashes for regular files.

Open questions to confirm during implementation: exact Docs/Sheets editor URL scheme,
whether `takeout` already emits a machine-readable skipped list, and how the editor
behaves when a document has never been opened (no commit yet).

## Sources

- https://github.com/ProtonDriveApps/sdk and its `cli/README.md`, `cli/CHANGELOG.md`
- https://proton.me/download/drive/cli/index.html , https://proton.me/support/drive-cli
- https://proton.me/blog/drive-sdk-january-2026 , https://proton.me/blog/proton-drive-sdk-preview
- https://github.com/ProtonMail/WebClients (packages/docs-core, docs-shared, applications/docs-editor)
- https://github.com/roman-16/proton-cli (docs/drive/README.md, docs/about/security.md)
- https://rclone.org/protondrive/ , https://forum.rclone.org/t/error-syncing-a-proton-drive-document/51810
- https://protonmail.uservoice.com/forums/945460-general-ideas/suggestions/50855306-download-all-files-including-docs-like-google-ta
- https://rafaelpfister.ch/en/blog/proton-drive-on-linux-status

## 6. Decision (2026-12-08)

Option B (headless yjs decode / reverse-engineering of the private editor schema) is **out of
scope** by the owner's choice: Proton deliberately keeps the Docs and Sheets editor packages
private and the Docs API undocumented, and the SDK README asks for SDK use over raw API
calls. The payoff was low in any case.

Scope going forward:
- Regular files: official `proton-drive` CLI or `@protontech/drive-sdk` (explicitly allowed
  for personal projects).
- Docs and Sheets: browser automation of the real Proton web editor's own Download action,
  or a generated list of links for manual download.

Proton Terms of Service (last modified 2026-11-05), relevant wording:
- Clause 2.10 forbids automated access "in a manner that is distinguishable from the standard
  client behavior of human users ... or that attempts to circumvent the Company's security
  controls".
- The following paragraph: "automated access to the Services is permitted provided that the
  resulting traffic remains indistinguishable from the standard client behavior of human users."
- No clause on reverse engineering, APIs or third-party clients; no numeric rate limits.

Design rules derived from this: one document at a time, human-like pauses between documents,
no parallel tabs, no tight retry loops, normal browser login only, no stored passwords.
