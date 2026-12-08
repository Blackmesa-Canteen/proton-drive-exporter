# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
- Container image (`Containerfile`): Node 22, the tool, Playwright's Chromium and the official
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

### Changed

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

### Fixed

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
