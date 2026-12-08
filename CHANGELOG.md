# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

Nothing yet.

## [0.1.1] - 2026-12-08

### Fixed

- Spinner lines no longer leave a stale row on screen at every frame when the line, with its
  frame and animated dots, is just wider than the terminal (for example the dry-run progress at
  140 columns). Spinner messages are cut to the terminal width, at a `, ` boundary where possible.

### Documentation

- README shows a recording of a dry run; the usage reference has a screenshot of its result.

## [0.1.0] - 2026-12-08

### Added

- Project scaffold: TypeScript (strict, ESM), pnpm, ESLint, Prettier, Vitest.
- Command line with all planned flags, validated into an `ExportConfig`.
- Read-only allowlist for official `proton-drive` CLI commands and a shell-free spawn wrapper.
- Schemas for takeout manifests and Drive node entities.
- Terminal UI skeleton: welcome screen and preflight panel (placeholder data).
- Preflight: locate the official `proton-drive` binary, verify its SHA-512 against
  `cli-checksums.json` (refused unless pinned or `--allow-unverified-cli`), read
  `version --json`, and probe the login with `filesystem list /`.
- Phase 1: `takeout run` with one `--include` per section, progress relayed from the official
  CLI, run and section manifests validated, and a queue of the Docs and Sheets that takeout skips
  (kind resolved with `filesystem info`). Written to `exporter-manifest.json`.
- `--dry-run`: a single, sequential, paced walk of `/my-files` and the devices with
  `filesystem list`, counting files, folders, bytes, Docs and Sheets without downloading anything;
  optional `dry-run.json`.
- ESLint: `node:child_process` may only be imported by `src/protonCli/spawn.ts`.
- Phase 2: Docs and Sheets exported through the real Proton web editor with Playwright, one
  document at a time in a single tab. Only the document menu, Download and the chosen format
  entry are clicked (selectors in `src/docsExport/selectors.ts`); no keyboard input, never PDF.
  Kind detection from the Download menu for documents of unknown kind.
- Phase 2 files are placed at `<out>/<section>/<path>.<ext>` without ever overwriting (`-1`,
  `-2` suffixes), with a `<file>.manifest.json` sidecar (IDs, kind, format, size, SHA-256,
  editor URL, tool version). Re-runs skip exports whose sidecar and SHA-256 still match.
- Pacing and guards: random pause from `--pace`, 3 attempts per document with 30 s / 2 min
  backoff and a 5 min cool-down after a failed document, stop (or ask) after 3 failed documents
  in a row, skip with a screenshot when a dialog blocks the editor or the document is in the
  trash, pause for a manual login in a headed interactive run (never automated).
- Browser: persistent Playwright profile in the user data folder (mode 0700, via `env-paths`),
  `--ephemeral-profile`, `--browser-channel`, origin allowlist that blocks every request (and
  WebSocket) outside `proton.me`, service workers blocked, a clear message when the browser is
  not installed.
- `--only-docs` (phase 2 from an existing `exporter-manifest.json`) and `--skip-docs` (phase 1
  only). `--logout-after` runs `proton-drive auth logout` and deletes the browser profile.
- `exporter-manifest.json` records the phase 2 status and report (exported, skipped, failed,
  stopped early, blocked requests).
- Mock end-to-end tests (`pnpm test:e2e`) against a local copy of the Docs host UI test ids.
- ESLint forbids keyboard input, typing, script injection, cookie access and direct clicks in
  `src/docsExport/`.

- `--include shared-with-me`: lists the items shared with you and their folders with
  `filesystem list` (folders below a shared item are addressed by node UID), downloads each one
  with `filesystem download -f skip -d merge` into `<out>/shared-with-me/<name>/`, writes
  `<out>/shared-with-me/manifest.json` (items, skipped items, errors, and the owner of each
  shared item) and queues shared Docs and Sheets for phase 2. Shared items with the same name:
  the one the CLI resolves (checked with `filesystem info`) is downloaded, the others are
  reported as "manual download needed".
- `--include trash`: inventory of `/trash` and `/photos-trash` in `<out>/trash/inventory.json`
  and `<out>/photos-trash/inventory.json`. Nothing is downloaded or restored.
- `--verify`: checks an export on disk without network access: Docs/Sheets exports against the
  size and SHA-256 in their sidecars, files named in takeout's manifests for presence. Exit code
  1 on any problem.
- `--max-depth <n>` for the dry run; a note that each folder costs one CLI call (about 5 s).
- Progress: non-interactive runs print a progress line at most every 5 s (folders listed and
  Docs/Sheets found in the dry run; `i/N` documents with exported, skipped and failed counts in
  phase 2), never names. The interactive spinners show the elapsed time.
- An interactive run ends with the equivalent `--non-interactive` command line.
- Phase 2 test helpers: `--limit <n>`, `--uid <uid>` (repeatable), and `--only-docs` reading the
  queue from `dry-run.json` when there is no `exporter-manifest.json`.
- Redacted real-shape fixtures of the official CLI 0.9.0 output in `test/fixtures/real/`.
- Container image (`Containerfile`): Node 26, the tool, Playwright's Chromium and the official
  `proton-drive` CLI (SHA-512 checked against `cli-checksums.json` at build time). The entrypoint
  sets up a `pass` session store on first use, runs `proton-drive auth login` when the CLI is not
  signed in, and starts a virtual display with a noVNC web viewer on 127.0.0.1:6080 only for runs
  that open a browser. `scripts/pde` runs it with podman or Docker (read-only root, no
  capabilities, `no-new-privileges`) and forwards every argument to the tool. See
  `docs/container.md`.
- `docs/usage.md`: every flag and behaviour, moved out of the README.
- `./pde` opens the browser viewer in your default browser once it answers (`xdg-open`, `open` or
  `start`; the address is printed when none exists), already connected: the wrapper makes the
  one-time viewer password, passes it to the container as `PDE_VIEWER_PASSWORD`, and puts it in
  the address fragment (noVNC 1.7.0 reads it there). `PDE_NO_AUTO_OPEN=1` turns this off.
- Short notices at the moment they matter: before `proton-drive auth login` in the container (the
  tool never sees your password; the session stays in the `pde-session` volume), in the phase 2
  panel (where the browser runs and where its login is kept, and where to sign in), in the takeout
  panel (downloads are written unencrypted to the output folder), and at the end of a run that
  exported files (keep them on an encrypted disk).

- `--path <remote>` (repeatable) limits a run to the given Drive folders or files below
  `/my-files`, `/devices` or `/shared-with-me`. Phase 1 then resolves each path with
  `filesystem info`, lists it one folder at a time, downloads it with
  `filesystem download -f skip -d merge` into the folder a full takeout would use, and merges
  `<out>/<section>/manifest.json` (entries keyed by ID, earlier entries kept, `scope` added) so
  scoped runs can be repeated or extended and `--verify` covers them. `exporter-manifest.json`
  gets an optional `scope` (format version unchanged). `--include` is ignored with `--path`
  (with a warning) except `trash`. `--dry-run --path` walks only those folders (`--max-depth`
  relative to each path) and `--only-docs --path` exports only the queued documents inside them.
  The phase 1 panel and summary show the scope; the equivalent command line includes `--path`.
- Real (redacted) output of `filesystem info`/`filesystem list` for a test folder, including file
  nodes and a converted Doc and Sheet, in `test/fixtures/real/`.

- Listing through one official CLI process: the dry run, the `--path` enumeration, the
  shared-with-me enumeration, the trash inventory and the `filesystem info` kind checks after
  takeout now send their `filesystem list`/`info` calls, still one at a time with the 0.2 s pause,
  to the CLI's own shell mode (the binary started without arguments) instead of starting
  `proton-drive` per call (`src/protonCli/session.ts`). Every line is checked with the allowlist
  and quoted for the shell's parser; only `filesystem list|info` may use it, one command in
  flight. The shell is closed before any download starts. If it does not start or misbehaves, the
  tool falls back to one process per call by itself and warns once. Measured on a 16-folder test
  folder: 97 s before, 17 s after.
- `--phase1-retries <n>` (default 3): a failed `takeout run` or `--path` download (non-zero exit
  or spawn error) is run again after 30 s, 2 min and 5 min, with a notice saying why; both resume.
  A not-logged-in message stops at once with the login instruction. Every run is recorded in
  `exporter-manifest.json` as `phase1.attempts` (format version unchanged).
- Phase 2 survives a browser crash: when the browser or its context closes mid-run, the session
  is closed, relaunched with the same profile and the current document continues (one attempt).
  After two relaunches in a row without a working attempt, phase 2 stops with a clear reason.
  `phase2.report.browserRelaunches` counts the relaunches.
- `--editor-timeout <seconds>` and `--download-timeout <seconds>` (default 120, floor 30,
  maximum 3600) for very large documents.
- `docs/usage.md`: "Large accounts and unstable networks" (what resumes how, retries, timeouts,
  expected times).

- Integrity, without slowing the export down. The listing of a `--path` or shared-with-me run
  records each file's declared size and SHA-1 (`activeRevision.claimedSize`,
  `activeRevision.claimedDigests.sha1`, and the revision `uid`) on its section manifest item as
  `claimedSize`, `claimedSha1` and `revisionUid` (optional fields; a scoped merge keeps them).
  Right after each `--path` or shared-with-me download, one `stat` per file compares the size on
  disk with the declared size; a mismatch or a missing file is a phase 1 error (`check: "size"`)
  in the section manifest and the summary, and `phase1.sizeCheck` / `sharedWithMe.sizeCheck`
  count them. The dry run reports how many files have a declared SHA-1 (`filesWithSha1`).
- `--verify` hashes (streamed SHA-1) every file with a recorded declared SHA-1 and compares it,
  with separate ok / mismatch / missing counts (`phase1.digest`), files compared by size only,
  files checked for existence only, and files whose revision changed in Proton since the export
  (not compared). The summary says what each check proves: files against the digest the uploading
  app declared to Proton (independent of the official CLI), Docs and Sheets against the checksum
  recorded at download time (not comparable with Proton's copy, the editor converts them). The
  shared-with-me manifest is now verified too (items of roots that were downloaded).
- `--fetch-digests` (with `--verify` or `--verify-after`): takeout records no digest, so it asks
  the official CLI for the declared digest of each takeout file on disk that has none
  (`filesystem info /my-files/<id>`, `/devices/<device>/<id>` or `/photos/<id>`, read-only, one
  at a time, 0.2 s apart, through the CLI shell) and caches it in the section manifest
  (`claimedDigestsFetchedAt`). Without it, `--verify` checks takeout files for existence and says
  how to get a full check. It stops after three failed lookups in a row at the start.
- `--verify-after`: the same verification at the end of an export run; its report is added to
  the JSON on stdout as `verify`. Interactive runs that downloaded or exported something explain
  what is and is not proven and offer the verification with the file count, size and an SSD time
  estimate (default No). Non-interactive runs never ask.
- Progress with sizes and estimates, from data the tool already has: the listing line shows
  folders listed and still pending, files and bytes so far and a lower-bound time left; downloads
  (`takeout run`, `--path`) show the bytes on disk every 2 s with the throughput of the last 30 s
  and, for `--path`, the share done and the time left (the folder walk is given up above 50 000
  files, then the CLI's own text is relayed); phase 2 shows the time left after two documents.
  `docs/usage.md` has the new "Integrity" and "Progress and estimates" sections.

- Docs and Sheets changed in Proton are exported again. Queue entries carry the node's
  `modificationTime` as `modifiedAt` (from the listing; for takeout from the `filesystem info`
  kind check), and the sidecar records it as `sourceModifiedAt`. A document is skipped on resume
  only when its file still matches the sidecar's SHA-256 and the queue has no time for it or the
  recorded time is not older; otherwise it is exported again beside the earlier file (next free
  `-1`, `-2` suffix, the earlier file is kept). `phase2.report.exported[].previousFile` names the
  earlier export, and the summary counts "re-exported (changed in Proton)". A re-export with the
  same content as the earlier file is deleted again right away (compared by `contentFingerprint`:
  for docx/xlsx/odt/ods the unpacked zip entries, ignoring entry times, `docProps/core.xml` and
  `app.xml` (the export time), the random relationship ids and the random image names Proton's
  Docs exporter draws per export; other formats by SHA-256; stored in the sidecar as
  `contentFingerprint` with its algorithm, `ooxml1:` or `sha256:`), the
  earlier sidecar gets the new `sourceModifiedAt` and a `confirmedUnchangedAt`, and the document is
  counted as "unchanged (content identical, time updated)" (skip reason `content-unchanged`), so
  a time that moved without an edit leaves no duplicate.
- Resume summary: when the output folder holds `exporter-manifest.json`, a run (not `--verify`,
  not `--dry-run`) first shows a "Previous run" panel (when it finished, scope or sections, phase 1
  status and counts, phase 2 exported/skipped/failed/not attempted, how many Docs/Sheets remain)
  and asks "Continue this export?" (default Yes), before the preflight, any download or any
  browser. Non-interactive runs print one line on stderr and continue.
- Interactive folder picker: without `--path` and `--include`, an interactive run lists the top
  level of `/my-files` and `/devices` (one read-only call each, through the CLI shell) after the
  preflight and offers a multi-select of the top-level folders and devices plus "Everything in My
  files", "Devices (all)", "Photos (takeout)", "Shared with me" and "Trash inventory". Folders map
  to repeated `--path`, sections to `--include`; the equivalent command line shows the choice. If
  the listing fails, the defaults stay, with a warning.
- Receipt `report.md` in the output folder after every run that did phase 1 or phase 2, and after
  `--verify`: tool and CLI versions, scope or sections, phase 1 counts with every error and
  skipped file, every exported, skipped (with reason), failed (with error) and re-exported Doc or
  Sheet, the verification result with what it proves, the format limitations and how to continue.
  The run says where it is.
- `scripts/pde`: on the first run, when the image is not present locally, one line on stderr says
  it is being pulled (about 1.5 GB, once).

### Changed

- `--path`: the selected folders are listed before the confirmation, so the phase 1 panel shows
  how many files and bytes will be downloaded; declining now says "nothing was downloaded".

- The container's phase 2 panel no longer says "The browser runs inside the container" twice:
  the first safety line now only says that the viewer is reachable from this machine only, with
  a one-time password.
- README shortened; the detail moved to `docs/usage.md` and `docs/container.md`.
- Node schemas follow the shapes verified against the official CLI 0.9.0: `keyAuthor`,
  `nameAuthor`, `directRole`, `ownedBy`, lowercase `type`, `isShared`, `isSharedByUrl`,
  `creationTime`, `modificationTime` are required; `parentUid`, `mediaType`, `folder` and
  `treeEventScopeId` are optional; extra fields pass through. `filesystem info --json` is parsed
  as one node object.
- Takeout skipped items may have `originalName: null` (a name that could not be decrypted), as
  upstream writes it; such a section manifest no longer fails to parse.
- `exporter-manifest.json`: `cli` and `phase1` are null when no takeout ran (only opt-in sections,
  or `--only-docs` from `dry-run.json`); new `sharedWithMe` and `trash` summaries.
- A run with only `--include shared-with-me` and/or `--include trash` no longer needs a takeout
  section.
- `exporter-manifest.json`: `phase2.status` is now `pending`, `completed`,
  `completed-with-errors` or `aborted` (was `not-implemented`), and `phase2.report` was added.
- Phase 2 waits for Proton's own readiness signals before it opens the menu: the editor header
  (rendered only after the document is decrypted), then the realtime status
  `changes-info-e2e-encrypted` with no connecting or saving spinner (up to 20 s, then it goes on
  anyway). An offline or sync-error indicator is a retryable failure at once. The fixed settle time
  drops from 1.5 s to 0.3 s; the editor readiness timeout rises from 60 s to 120 s.
- `exporter-manifest.json`: new `phase2.status` `in-progress`, written before the first document
  and after every document, so the manifest always lists what is finished (format version
  unchanged).
- Container: the viewer tab no longer opens as soon as the viewer starts. It opens only when the
  tool asks you to sign in: the tool writes `open.flag` next to the viewer
  (`PDE_VIEWER_FLAG_FILE`, noVNC is now served from a tmpfs copy) while the sign-in prompt is
  shown, and `./pde` opens one tab per flag. The login prompt then says "Sign in in the tab that
  just opened (... if it did not), then press Enter".
- Phase 2 wording: the confirm prompt is "Export N Docs/Sheets through the web editor?"; the
  panel says where the browser runs and when a tab opens, and carries the viewer address (the
  separate "Browser window" row is gone).

- Phase 2 file names: the last segment of the target path follows the official CLI's local-name
  rules (a backslash is now `_`, no longer a folder separator), loses leading and trailing spaces
  and dots, gets `_` before Windows device names (CON, PRN, AUX, NUL, COM1-9, LPT1-9), does not
  repeat an extension it already ends with, is cut on a grapheme boundary so that the file and
  its `.manifest.json` (with a `-999` collision suffix) fit in 255 bytes of UTF-8, and is never
  empty ("Untitled"). A name that differs only in letter case from an existing file counts as a
  collision. Documents whose name changes this way are exported again once on the next run under
  the new name (the old export stays).
- The dry-run pace note gives the new timing (about 1 s per folder after a 5 s start).

### Fixed

- The `--path` download progress could show more on disk than the total ("3.3 MiB of 3.2 MiB")
  because earlier Docs/Sheets exports and their manifests in the same folders were counted. It
  now sums only the files the listing expects, and never shows more than the total.

- Phase 2 hung on every Proton Sheet at "opening in the editor" until the ready timeout: a Sheet's
  header has no `document-name-dropdown` (only a plain title input, `sheet-name-input`), so the
  editor never counted as ready, and the Sheets download test ids in the host dropdown are never
  rendered. The editor is now ready when either header shows, a document of unknown kind is told
  apart by which one is present (no click), and a Sheet is downloaded through the Sheets editor's
  own menu in the editor iframe: **File**, **Download**, then "Microsoft Excel (.xlsx)",
  "Comma Separated Values (.csv)" or "Tab Separated Values (.tsv)", clicked by exact accessible
  name from a five-name allowlist (`clickAllowedByName`; "Print" and "Download logs" are refused).
  ESLint now restricts `.hover()` like `.click()` to `src/docsExport/selectors.ts`. The Sheets test
  ids are off the click allowlist. The mock gained a Sheets editor frame.
- Chromium no longer shows the "Restore pages?" bubble after an earlier run was killed hard
  (`--hide-crash-restore-bubble`).
- Phase 2 asked to log in again on every document although the session was valid: Proton's apps
  pass through `account.proton.me` (a spinner, no form) on navigation, and any login URL counted as
  "login required". Now a login URL counts at once only with a visible sign-in form, otherwise
  only after it stays there for 20 s (`loginGraceMs`); the same rule applies after readiness.
- A run killed hard left Chromium's lock files (`SingletonLock`, `SingletonCookie`,
  `SingletonSocket`) in the persistent profile, and the browser then refused to start in every
  later container run (each container has a new host name, so the lock never looks stale). The
  tool now removes them before it starts the browser, except a lock held by a browser still
  running on this machine.
- A browser that did not start was reported as "browser not installed" whenever the error
  mentioned "install". Now only Playwright's missing-executable wording means not installed; a
  locked profile gets its own advice; anything else shows the error's first line.
- Ctrl-C during phase 2 left `exporter-manifest.json` from the previous run. Phase 2 now records
  `aborted` ("interrupted by the user") with the documents finished so far and exits with code
  130, also when the interactive spinner turns Ctrl-C into an exit of its own.

[Unreleased]: https://github.com/Blackmesa-Canteen/proton-drive-exporter/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/Blackmesa-Canteen/proton-drive-exporter/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/Blackmesa-Canteen/proton-drive-exporter/releases/tag/v0.1.0
