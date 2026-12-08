# Hand-off brief for the implementer

Read this first, then PLAN.md (the design) and INVESTIGATION.md (why). This file holds the
facts that were verified against upstream source on 2026-12-08, the decisions that are
closed, the unknowns you must check before relying on them, and the acceptance criteria
per milestone. Do not re-investigate what is listed as verified; do re-verify what is
listed as an unknown.

## 0. Working conventions for this repo

- Owner: johndoe (GitHub login Blackmesa-Canteen). Fedora 43, Node v24.21.0 via nvm,
  npm present, **pnpm, bun and the `proton-drive` CLI are not installed yet**.
- Never add `Co-Authored-By` trailers or "Generated with" footers to commits or PRs.
- Commit only when asked. Do not push without being asked.
- Read-only toward the Proton account is a hard requirement. If a step would need a write
  (restore, rename, create), stop and report instead.
- Never read, copy or log the official CLI's keyring entry (`ch.proton.drive/drive-sdk-cli`),
  browser cookies, tokens or passwords. The tool must work without them.
- No calls to Proton's HTTP API from our code. All Drive access goes through the official
  CLI binary; all Docs/Sheets access goes through the real web editor in Playwright.
- Dependencies: only widely used libraries, exact versions pinned via lockfile.

## 1. Verified facts (with upstream references)

Official CLI (`proton-drive`), source in https://github.com/ProtonDriveApps/sdk under `cli/`
- Binary download: `https://proton.me/download/drive/cli/<version>/<os>-<arch>/proton-drive`,
  Linux targets `linux-x64`, `linux-arm64`, `linux-x64-musl`, `linux-arm64-musl`. SHA-512
  per target is published on https://proton.me/download/drive/cli/index.html. v0.9.0 is
  current (2026-10-05). No signatures, only checksums.
- Login: `proton-drive auth login` (browser flow). Session in OS keyring (libsecret) under
  service `ch.proton.drive/drive-sdk-cli`. `auth logout` clears it. Env
  `PROTON_DRIVE_CREDENTIALS_STORE=keychain|pass|unsafe_file`; never use `unsafe_file`.
- Global flags: `--json` (`-j`) structured output, `--verbose` (`-v`). `version` prints
  CLI and SDK version. `help` and `<cmd> --help` list options.
- JSON array output is streamed: `[\n{...},\n{...}\n]\n` (cli/src/cli/formatters.ts
  `printIterable`). Node objects are SDK `NodeEntity`: `uid`, `parentUid?`,
  `name: {ok: true, value} | {ok: false, error}`, `type` (`file`|`folder`|...), `mediaType?`,
  `keyAuthor`, `nameAuthor`, `ownedBy: {email?, organization?}`, `directRole`,
  `membership?`, plus sizes/dates (client/js/src/interface/nodes.ts).
- Node UID format: `volumeId~linkId` (client/js/src/internal/uids.ts, `makeUid` joins
  with `~`, `splitNodeUid` expects exactly two parts).
- Docs/Sheets media types: `application/vnd.proton.doc`, `application/vnd.proton.sheet`
  (client/js/src/internal/nodes/mediaTypes.ts).
- `filesystem list <path> [--type file|folder]`: `/` lists sections (`/my-files`,
  `/devices`, `/shared-by-me`, `/shared-with-me`, `/trash`, `/photos`, `/albums`,
  `/photos-shared-by-me`, `/photos-shared-with-me`, `/photos-trash`). Children listing works
  under `/my-files`, `/devices/<device>`, `/shared-with-me/<root>`. `/trash` lists top-level
  only; "Browsing trashed folders is not supported" (cli/src/cli/paths.ts). Shared roots and
  trashed items are resolved **by name, first match wins** (paths.ts
  `getSharedWithMeRootFolder`, `getTrashedNode`).
- `filesystem info <path>`: full node metadata including latest revision.
- `filesystem download <remote...> <localFolder>`: supports only `/my-files`, `/devices`,
  `/shared-with-me` (cli/src/commands/fileSystem/commandFileSystemDownload.ts
  `SUPPORTED_REMOTE_PATH_TYPES`). Flags seen: `--recursive`, `--preserve=timestamps`,
  file/folder conflict strategy options. Docs/Sheets are skipped
  (`isUnsupportedForDownload` in downloadOperations.ts).
- `takeout run <localFolder> --include <section>` with sections `my-files`, `devices`,
  `photos`, `revisions` (repeatable flag). "It never changes anything in your account."
  Output layout (cli/src/commands/takeout/commandTakeoutRun.ts):
  `<out>/manifest.json`, `<out>/my-files/manifest.json`, `<out>/devices/manifest.json`,
  `<out>/photos/manifest.json`, per-file `<name>.manifest.json`. Section manifests contain
  `items[]`, `skippedItems[]` (`{path, uid, originalName, error?, reason}`), `errors[]`
  (transferManifest.ts). Docs/Sheets appear in `skippedItems` with reason exactly
  `"Docs or Sheets are not supported in takeout."` (exportNode.ts). Run manifest:
  `{version: 1, startedAt, finishedAt, cliVersion, sdkVersion?, included[], sections{}}`.
- Write commands that must never be referenced: `filesystem upload|move|rename|copy|
  create-folder|trash|delete|restore|empty-trash`, all `sharing *`, all `album *`,
  `photo upload`.

Docs web app (https://github.com/ProtonMail/WebClients)
- Editor URL for a node (SDK `getNodeUrl`, client/js/src/internal/nodes/nodesAccess.ts):
  `https://docs.proton.me/doc?type=<doc|sheet>&mode=open&volumeId=<volumeId>&linkId=<linkId>`
- Host UI test ids (applications/docs/src/app/components/document/DocumentLayout/
  DocumentHeader/DocumentTitleDropdown/DocumentTitleDropdown.tsx):
  `document-name-dropdown` (opens menu), `dropdown-download` (submenu), then
  Docs: `download-docx`, `download-odt` (feature-flagged), `download-html`, `download-txt`,
  `download-md`, `download-pdf` (opens a print modal, do not use);
  Sheets: `download-xlsx`, `download-csv`, `download-tsv`.
  CORRECTED 2026-12-08 (first real scoped run, and the same file re-read): the dropdown serves
  Docs only. `if (isSpreadsheet) { ... return <input data-testid="sheet-name-input" .../> ... }`
  returns early with a plain title input: no `document-name-dropdown`, no download test ids. The
  `download-xlsx|csv|tsv` test ids in that file are unreachable for spreadsheets. The run exported
  a Doc correctly, then waited on the Sheet at "opening in the editor" until the ready timeout,
  because readiness was `document-name-dropdown` only.
- Sheets download (verified 2026-12-08 from the error screenshot of that run and WebClients
  source): the Download action lives in the Sheets editor's own menubar, rendered inside the
  editor iframe (host `docs-editor.proton.me`, the closed `@proton-docs/sheets-editor` package).
  The menubar reads "File  Edit  View  Insert  Format  Data". Its labels come from the open-source
  adapter applications/docs-editor/src/app/Containers/adapters/sheets/sheetsMessages/menus.ts:
  `menus.file` = "File"; `fileMenu.Download` = "Download"; `fileMenu['Microsoft Excel (.xlsx)']` =
  "Microsoft Excel (.xlsx)"; "Comma Separated Values (.csv)"; "Tab Separated Values (.tsv)". The
  same File menu also has "Print" and "Download logs" (never click those). Choosing a format calls
  the host's `handleFileMenuAction({type: 'download', format})`, which runs the same
  `exportAndDownload` as for Docs, so the `download` event fires on the page as before.
- The host status pill "End-to-end encrypted" (`changes-info-e2e-encrypted`) is rendered for
  Sheets too (visible next to the title in the screenshot), so the sync-readiness check applies to
  both kinds. Readiness is now `document-name-dropdown` (Doc) OR `sheet-name-input` (Sheet)
  visible; kind detection for `unknown` queue entries is which of the two is present.
- Chromium showed a "Restore pages?" bubble (crash-restore infobar, left over from an earlier hard
  kill of the profile). It did not block the run; the browser now starts with
  `--hide-crash-restore-bubble` so it does not appear.
- Trashed document: `TrashedDocumentModal` cannot be closed; actions are "Take out of
  trash" (write) or "Go to Drive". Treat as not exportable.
- Export filename sanitisation is done by the app (docs-core ExportAndDownload.ts); we only
  place the file and resolve collisions.
- Readiness (read in WebClients source on 2026-12-08): DocumentHeader.tsx renders the full header,
  which contains `document-name-dropdown`, only after
  `application.getDocLoader().addStatusObserver({ onSuccess })` fires, i.e. after the keys were
  fetched, the latest commit downloaded and decrypted, and the editor initialised. A visible
  `document-name-dropdown` therefore already means "decryption finished".
- The header's status area (ConnectionStatus.tsx, websocket-status.tsx; container test id
  `status-container`, header `docs-header`) exposes `network-status-connecting` (spinner while the
  realtime connection is established), `changes-info-saving` (spinner),
  `changes-info-e2e-encrypted` (realtime connection ConnectedAndReady / Saved: pending realtime
  updates are applied), `network-status-offline`, `changes-info-error`, `changes-info-limited`.
- The export (EditorController.exportAndDownload) serialises the editor's current state, so once
  the header is visible AND the realtime status is ready, the exported file is complete.
- `@proton-docs/docs-editor` and `@proton-docs/sheets-editor` are private packages
  (registry pkg.protontech.ch). Out of scope by decision; do not attempt to fetch them.

Proton Terms (https://proton.me/legal/terms, modified 2026-11-05)
- 2.10 forbids automated access distinguishable from standard human client behaviour or
  circumventing security controls; the next paragraph permits automated access when traffic
  is indistinguishable from standard client behaviour. No reverse-engineering clause, no
  numeric rate limits.

## 2. Closed decisions (do not reopen)

1. Files via the official CLI subprocess, not the SDK in-process. Reason: auth and crypto
   stay with Proton; we hold no credentials.
2. Docs/Sheets via Playwright on the real editor, clicking only the test ids above (Sheets: the
   five allowlisted File-menu names in section 1, as the Sheets header has no such test ids). No Docs
   API calls, no yjs decoding.
3. Read-only: CLI subcommand allowlist enforced in code and tested.
4. Pace: default random 2–5 s between documents, `--pace <min>-<max>`, floor 1 s, one tab,
   sequential. Error backoff 30 s / 2 min / 5 min, max 3 attempts, pause run after 3
   consecutive failures.
5. Shared-with-me: opt-in download into `shared-with-me/`, owner recorded, duplicate root
   names reported not guessed. Trash: opt-in inventory only, never downloaded.
6. TypeScript; `engines >=22.12` (oldest supported LTS) while the toolchain, CI default and
   container run the current active LTS, Node 26 (CI also tests the floor); pnpm,
   ESM, strict. Deps: playwright, commander, @clack/prompts, zod, pino. Dev: vitest, eslint,
   prettier, typescript.
7. TUI with @clack/prompts plus full flag coverage and `--non-interactive`. No GUI.
8. Headed browser by default; `--headless` opt-in; `--browser-channel chrome|msedge`
   supported; bundled Chromium otherwise.
9. Licence MIT. Security automation as in PLAN.md section 7.

## 3. Unknowns to verify before relying on them

Verify each against the real CLI (`proton-drive <cmd> --help`, `--json` runs) or in the
first headed prototype. Record the answer in this file.

- [x] Exact flag names of `filesystem download` (`--recursive`, `--preserve=timestamps`,
      conflict strategy flags) and of `takeout run` (`--include` repeatable vs comma list).
      VERIFIED 2026-12-08: 0.9.0 has NO --recursive and NO --preserve. `filesystem download [-f STRATEGY] [-d STRATEGY] path... localFolder`; -f rename|remove|skip, -d merge|rename|remove|skip. `takeout run [-i INCLUDE...] localFolder`, --include repeatable ("May be repeated").
- [ ] Whether `takeout run --json` prints only the final manifest or also progress lines
      on stdout (the source suggests progress goes to stderr when `--json` is set).
- [ ] Whether `filesystem list --json` of `/shared-with-me` includes `ownedBy.email` for
      shared roots, and whether `type` values are lowercase strings.
      PARTLY VERIFIED 2026-12-08: `type` is the lowercase string `"folder"` and `ownedBy.email` is
      present for the owner's own folders. `/shared-with-me` is EMPTY on this account (`[]`,
      exit 0), so the shape of shared roots (owner e-mail, `directRole`, `membership`) is still
      unverified; the code treats `ownedBy.email` as optional.
- [ ] Whether a viewer-only shared Doc shows the Download submenu in the editor.
- [ ] Behaviour of the editor for a Doc that was never opened (no commit): does the
      dropdown appear and does docx export succeed.
- [ ] Whether Playwright's `download` event fires for the app's blob download (expected yes;
      `acceptDownloads: true` on the persistent context).
- [ ] Whether `download-odt` is visible for this account (feature flag).
- [ ] Time to editor readiness; pick a robust readiness signal (visible
      `document-name-dropdown` plus iframe load) rather than fixed sleeps.
- [x] libsecret availability on the owner's Fedora session for the CLI login (should be
      fine on GNOME; document the `pass` fallback).
      VERIFIED 2026-12-08: login via browser worked; `filesystem list / --json` returns the 10 sections with exit 0.

Added with the M2 implementation (2026-12-08). Phase 2 was built and tested only against the
mock page in `test/e2e-mock/page/`; nothing below has been checked against real Proton.

- [ ] Whether `type=` in the editor URL must match the node kind. For queue entries of kind
      `unknown` the tool opens `type=doc`, reads the kind from the header (`sheet-name-input` =
      Sheet, `document-name-dropdown` = Doc; only if both show, the old look into the Download
      submenu), and reloads with `type=sheet` for a Sheet. This assumes a Sheet opened with
      `type=doc` still renders the Sheets header (not an error page or a Docs header).
- [ ] Menu mechanics: `dropdown-download` opens its submenu on click (not hover only), and
      whether the menu stays open or closes after a format click (the code handles both).

Added with the Sheets fix (2026-12-08). Built against the mock only (`?kind=sheet`, an iframe with
`sheet-editor.html`); the facts are in section 1, these details are not verified in a real run.

- [ ] Exact roles of the real Sheets menubar entries: `menuitem` (assumed, with `button` as the
      fallback for "File" only) for File, Download and the three formats. If Download or the
      format entries are not `menuitem`, the export fails with "the Sheets ... menu did not open".
- [ ] Whether "Download" opens its submenu on click or on hover only. The tool clicks it and, if
      no format entry shows within `menuTimeoutMs`, hovers it once. The mock covers click and
      hover-open; a submenu that a click toggles closed again is not covered.
- [ ] English UI assumed: the five names are matched exactly ("File", "Download",
      "Microsoft Excel (.xlsx)", "Comma Separated Values (.csv)", "Tab Separated Values (.tsv)").
      In another UI language, or if the accessible name carries extra text (an icon label, a
      shortcut), nothing matches and the Sheet fails; nothing else is ever clicked.
- [ ] The editor iframe is found by host name `docs-editor.proton.me` (exact), otherwise as the
      first child frame with a `menubar` or a "File" entry. Unverified that the real frame URL is
      on that host and that the menubar is in that frame rather than a nested one.
- [ ] Modal detection: any visible `[role="dialog"]`, `[role="alertdialog"]` or `dialog[open]`
      before the menu is opened skips the document as `blocked-by-dialog`. Unknown whether the
      editor normally shows onboarding, "what's new", upsell or notice modals on open (which
      would skip every document), and whether Proton's own dropdown really uses
      `role="dialog"` (the reason the check stops once the menu is opened).
- [ ] Trashed detection relies on the modal text "is in trash" (English UI). In another UI
      language a trashed document is reported as `blocked-by-dialog` instead.
- [ ] Session expiry and first login land on `account.proton.me` (any path), or on a
      `/login`/`/signin` path of a proton.me host. After the user presses Enter the tool reloads
      the editor URL itself; unknown whether Proton returns there on its own.
- [x] VERIFIED 2026-12-08 (first real container run, owner logged in with "remember me"): with a
      valid session, navigating to a document passes through `account.proton.me` (an SSO
      handshake such as `/authorize` or `/login#...`, a spinner, no form) before it lands back on
      `docs.proton.me`. That hop must not count as a login. The first version treated any poll on
      a login URL as "login required" and asked again for every document; fixed with a grace
      period (`loginGraceMs`, 20 s) unless a login form is visible.
- [ ] The real sign-in form on `account.proton.me` matches `loginFormSelector`
      (`input[type="password"], input[name="username"], #username, form[name="loginForm"]`).
      UNVERIFIED: if none of these matches, a real login page is still detected, but only after
      the 20 s grace period. Check the selectors in the next headed run on the login page.
- [ ] Origin allowlist: the editor and its login work with every request and WebSocket outside
      `proton.me` and its subdomains aborted (no third-party CDN, captcha or font host needed),
      and with service workers blocked (`serviceWorkers: 'block'`, so no request bypasses the
      route). Browser-internal traffic (component updates, Safe Browsing) is not routed by
      Playwright and is not covered by the allowlist.
- [ ] Readiness: visible `document-name-dropdown` or `sheet-name-input` (decryption finished,
      section 1), child frames
      loaded, then the realtime status `changes-info-e2e-encrypted` with no connecting/saving
      spinner (up to `syncTimeoutMs` 20 s, then the export goes on anyway), then 0.3 s settle.
      The source facts are in section 1; unverified in a real run: that the status test ids are
      rendered as read (and in which states `changes-info-limited` shows), and whether 120 s
      readiness and 120 s download timeouts suit large documents. First real run: document 1
      exported as a 27 KB docx with the earlier 60 s / 1.5 s settle readiness.
- [ ] Target names: the file is placed at `<section>/<skipped item path>.<ext>`; the editor's
      own download name (`<title>.<ext>`) is ignored. Unknown whether the skipped item `path`
      of a Doc/Sheet ever carries an extension of its own, and whether takeout's per-file
      manifests (`<name>.manifest.json`) can clash with the phase 2 sidecar
      `<name>.<ext>.manifest.json` (the collision logic treats either as occupied).
- [ ] How long a login in the persistent profile lasts between runs, and whether Proton asks
      for extra verification when the profile is reused.
- [ ] `proton-drive auth logout` (run without `--json`): output and exit code, also when no one
      is logged in.
- [ ] One unplanned observation: during M2 development a unit test that was missing its phase 2
      stub launched the real headed browser once (2026-12-08 10:45, not logged in, fresh
      profile, since deleted). It loaded docs.proton.me, then every `page.goto` failed with
      "Target page, context or browser has been closed". Cause unknown (window closed by hand,
      the app closing or replacing the tab, or a crash). Watch for this in the first headed run.
      Unit tests now point Playwright at a missing browser folder so this cannot recur.

### 3a. Verified on 2026-12-08 against proton-drive 0.9.0 (linux-x64, checksum pinned), SDK js@0.22.2

- `version --json` prints TEXT, not JSON (three lines: `Proton Drive CLI cli-drive@0.9.0+75612299`,
  `Proton Drive SDK js@0.22.2+75612299`, `You are running the latest version.`). It performs an
  update check over the network. `parseVersionOutput` extracts 0.9.0 / 0.22.2 from it.
- `filesystem list / --json` → `[{"path":"/my-files"},{"path":"/devices"},{"path":"/shared-by-me"},
  {"path":"/shared-with-me"},{"path":"/trash"},{"path":"/albums"},{"path":"/photos"},
  {"path":"/photos-shared-by-me"},{"path":"/photos-shared-with-me"},{"path":"/photos-trash"}]`.
- Node JSON from `filesystem list /my-files --json`: `uid` (`volumeId~linkId`), `parentUid`,
  `name{ok,value}`, `keyAuthor{ok,value}`, `nameAuthor{ok,value}`, `directRole` (string),
  `ownedBy{email}`, `type` (`"folder"`, lowercase), `isShared`, `isSharedByUrl`, `creationTime`,
  `modificationTime` (ISO strings), `folder{isImported}`, `treeEventScopeId`. **`mediaType` is
  absent on folders.** File-node fields (activeRevision etc.) still to record.
- Global options are only `-h/--help`, `-j/--json`, `-v/--verbose`.
- Remote paths are POSIX; `/` in names is escaped with a backslash; **node UIDs may replace
  names**, e.g. `/shared-with-me/NODE-UID/file.txt`. This removes the duplicate-share-name
  ambiguity for M3: address shared roots by UID, never by name.
- Help texts: takeout "never changes anything in your account ... Proton Docs or Sheets are not
  supported yet"; download "Proton Docs or Sheets will be skipped."
- Still unverified: `takeout run --json` stdout, section manifest contents, file-node JSON,
  every editor/browser assumption in section 3. (`filesystem info --json` shape: see 3b.)
- CORRECTION (3b, from the 0.9.0 source): a node UID replaces a name only BELOW a section root.
  The first segment after `/shared-with-me/` is matched by name (or by UID only when the name is
  unreadable). Shared roots therefore cannot always be addressed by UID; see 3b.

### 3b. Verified on 2026-12-08 for M3 (real read-only calls, results redacted)

Real calls made, one at a time, all exit 0: `filesystem info /my-files --json`,
`filesystem list /my-files --json`, `filesystem list /my-files/<FOLDER-UID> --json`,
`filesystem list /shared-with-me --json`, `filesystem list /trash --json`,
`filesystem list /photos-trash --json`, and `--help` of `filesystem list|download|info`.
Redacted copies (names, e-mails, `deprecatedShareId` replaced, IDs swapped for synthetic ones of
the same format) are in `test/fixtures/real/`.

- `filesystem info <path> --json` prints ONE node object at the top level (no array, no `node`
  wrapper), same fields as a listing element. Redacted shape of the `/my-files` root:
  `{"uid":"<vol>~<link>","name":{"ok":true,"value":"<redacted>"},"keyAuthor":{"ok":true,
  "value":"<redacted>"},"nameAuthor":{"ok":true,"value":"<redacted>"},"directRole":"admin",
  "ownedBy":{"email":"<redacted>"},"type":"folder","isShared":true,"isSharedByUrl":false,
  "creationTime":"<ISO>","modificationTime":"<ISO>","folder":{"isImported":false},
  "deprecatedShareId":"<redacted>","treeEventScopeId":"<vol>"}`. The section root has no
  `parentUid`. A folder has no `mediaType`. No `activeRevision` on folders.
- Listing elements (17 folders seen): always `uid`, `parentUid`, `name`, `keyAuthor`,
  `nameAuthor`, `directRole`, `ownedBy{email}`, `type`, `isShared`, `isSharedByUrl`,
  `creationTime`, `modificationTime`, `folder{isImported}`, `treeEventScopeId`; sometimes
  `deprecatedShareId` and `folder.claimedModificationTime`. UIDs are 22~22 characters.
- A UID segment addresses a folder below a section root: `filesystem list /my-files/<UID>`
  returned that folder's children (their `parentUid` equals the UID).
- `/shared-with-me`, `/trash` and `/photos-trash` are all empty on this account: the shapes of
  shared roots and trashed nodes are NOT verified.
- Help (0.9.0): `filesystem list [-t TYPE] path` with TYPE file|folder|album|photo;
  `filesystem info path` "full node metadata including latest revision details";
  `filesystem download [-f STRATEGY] [-d STRATEGY] path... localFolder`. All three say "When
  name cannot be decrypted or conflicts with other node(s), node UIDs can be used instead".

Read from the official CLI source at tag `cli/v0.9.0` (github.com/ProtonDriveApps/sdk), NOT
checked against a real run:
- paths.ts: `getSharedWithMeRootFolder` matches the first segment with `getName(node)` (the
  name, or the UID when the name is empty or unreadable), first match wins. Later segments that
  match `isNodeUid` (`22~22` or `88-108~88-108` chars) resolve with `sdk.getNode(uid)`, without
  checking the parent. Hence M3 addresses a shared root by its name (escaped `\/`), by UID only
  when unreadable, confirms duplicate names with `filesystem info`, and walks below the root by
  UID. `/trash/<x>` is resolved by name and deeper paths are refused.
- transferQueue.ts: `filesystem download <remote> <localFolder>` writes the node to
  `<localFolder>/<sanitised name>` (illegal characters `<>:"|?*\/` and control characters
  become `_`). localPath.ts: a local folder argument containing `*?[{` is expanded as a glob.
  commandFileSystemDownload.ts: with `--json` there is no progress bar and no interactive
  conflict prompt; the transfer summary is printed as JSON; any failed item exits non-zero.
- exportNode.ts / transferManifest.ts: takeout per-file manifest `<file>.manifest.json` =
  `{originalName|null, error?, uid, keyAuthor{email,verified,error?}, nameAuthor, mediaType?,
  latestRevision?{uid, contentAuthor, extendedAttributes, creationTime, path:"./<file>"},
  previousRevisions?, failedRevisions?}`, with NO size and NO checksum. With revisions, a file
  becomes a folder with `manifest.json` inside. Section manifest items/skippedItems carry
  `originalName: string | null`, `path` (relative to the section root), `uid`; errors
  `{path?, uid?, error: string}`. Run manifest sections: `{path, failures, transferSummary}`.

Still unverified after M3 (need a real account with such data, or a real download):
- [ ] Shape of `/shared-with-me` roots (owner e-mail present? `directRole` values, `membership`).
- [ ] That a shared root with a readable name resolves by name and its subfolders by UID, and
      that `filesystem info /shared-with-me/<name>` returns the root the download would use.
- [ ] Where `filesystem download` really writes a shared folder (expected
      `<out>/shared-with-me/<local name>/<sanitised root name>/...`), and what its `--json`
      summary on stdout looks like. Phase 2 places shared Docs/Sheets at that predicted path.
- [ ] Shape of trashed nodes (`trashTime`? sizes?) in `/trash` and `/photos-trash` listings.
- [x] File-node fields (`activeRevision.claimedSize` etc.): verified 2026-12-08 on
      `/my-files/pde-test` (section 6, `--path` entry): regular files carry
      `activeRevision.claimedSize` and `totalStorageSize`; Docs/Sheets carry no `claimedSize`.
      Trashed nodes are still unverified.
- [ ] Takeout per-file manifest and section manifest contents in a real takeout (source-read
      only); `--verify` treats an unknown per-file manifest shape as existence-only.
- [ ] Wall time per CLI call: measured ~4-8 s per invocation by the owner (Bun start-up plus
      session); the dry run note says "about 5 s".

## 4. Milestones with acceptance criteria

M0 Scaffold
- pnpm project, TS strict ESM, eslint+prettier, vitest, Node engines, MIT, README skeleton,
  SECURITY.md, CONTRIBUTING.md, CODE_OF_CONDUCT.md, .editorconfig, .github workflows from
  PLAN.md section 7 with actions pinned by SHA, dependabot.yml.
- `src/protonCli/allowlist.ts` + test proving no write subcommand can be spawned.
- TUI skeleton: welcome + preflight panel rendering with fake data.
- Done when: `pnpm lint && pnpm typecheck && pnpm test` pass locally and in CI.

M1 Phase 1
- Preflight: locate binary, SHA-512 against `cli-checksums.json` (seed with v0.9.0 Linux
  hashes from the download page), `version --json`, login probe via `filesystem list / --json`.
- Takeout wrapper: spawn, stream progress, parse run + section manifests with zod.
- Docs/Sheets queue builder from `skippedItems` + `filesystem info --json` for mediaType.
- `--dry-run` lists counts and the queue without opening a browser.
- Done when: a real takeout of the owner's account completes through the tool and the
  dry-run lists every Doc and Sheet.

M2 Phase 2 prototype
- Persistent Playwright context, profile dir 0700, origin allowlist `*.proton.me`.
- Export one Doc as docx and one Sheet as xlsx via the test ids; save beside the original
  path; sidecar manifest with sha256.
- Done when: both files open correctly in LibreOffice.

M3 Hardening
- Pacing, backoff, consecutive-failure pause, session-expiry detection and prompt,
  resume (skip documents whose sidecar manifest exists and matches), `--verify`.
- Shared-with-me enumeration + download, trash inventory.
- Progress and summary in the TUI; equivalent non-interactive command printed.
- Done when: a full export of the owner's account runs end to end without manual
  intervention other than login.

M4 Open-source polish
- README with threat model, ToS section, data-at-rest warning, screenshots folder note.
- Mock e2e page replicating the test ids; selector-drift workflow diffing upstream
  DocumentTitleDropdown.tsx weekly.
- Scorecard, CodeQL, dependency review, release workflow with SBOM and provenance.

M5 v0.1.0 release.

## 5. Reference links

- SDK repo and CLI source: https://github.com/ProtonDriveApps/sdk (cli/README.md,
  cli/CHANGELOG.md, cli/src/commands/**)
- SDK usage guidelines for personal projects: README section "Usage Guidelines for Personal
  Projects" (set `x-pm-appversion` as `external-drive-<name>@<semver>-<channel>`; we do not
  call the API ourselves, but mention this in README for transparency)
- Docs host dropdown: https://github.com/ProtonMail/WebClients/blob/main/applications/docs/src/app/components/document/DocumentLayout/DocumentHeader/DocumentTitleDropdown/DocumentTitleDropdown.tsx
- CLI download page: https://proton.me/download/drive/cli/index.html
- Terms: https://proton.me/legal/terms

## 6. Review log and follow-ups

2026-12-08, M0 GitHub automation (reviewed and accepted)
- All `uses:` pinned to 40-char SHAs; four SHAs independently re-resolved and matched.
- Least-privilege permissions verified per workflow; auto-merge never checks out PR code.
- Follow-ups for M4 (release workflow tuning):
  - Publish the exact packed tarball (`npm publish release-assets/*.tgz --provenance`) so the
    published artefact matches `SHA256SUMS.txt`, instead of letting `pnpm publish` repack.
  - `@cyclonedx/cyclonedx-npm` relies on `npm ls`; confirm it works against pnpm's
    node_modules layout or switch to a pnpm-aware SBOM generator.
  - Add a gitleaks job to CI (PLAN.md section 7), and the mock-e2e Playwright job once the
    mock page exists.
  - `dependabot-automerge.yml` accepts both `github_actions` and `github-actions` spellings
    for `package-ecosystem`; confirm which one `fetch-metadata` emits and keep one.

2026-12-08, M0 scaffold (reviewed and accepted)
- Verified by the reviewer: `pnpm lint`, `pnpm typecheck`, `pnpm test` (108 tests), `pnpm build`
  all pass; `node dist/cli.js --version` works. Prettier fix applied to .github/README-automation.md.
- Allowlist, spawn wrapper (no shell, `--json` appended, refuses `unsafe_file` credential store),
  config validation (pace floor, format lists, pdf rejected) read and accepted.
- CODE_OF_CONDUCT.md diffed word-by-word against Contributor Covenant 2.1: identical except
  the contact placeholder, which points to the maintainer's GitHub profile.
- No credential, token or cookie handling anywhere in the tree.
- Accepted deviations: engines >=22.12.0 (commander 15 requirement); TypeScript 6.0.x (typescript-
  eslint support range); pnpm-workspace.yaml `allowBuilds: esbuild: false`; tsconfig.test.json for
  typecheck/eslint; .prettierignore for the planning docs.
- Follow-up for M1: tighten ESLint so `node:child_process` is importable only from
  src/protonCli/spawn.ts (currently only `exec`/`execSync` and the bare specifier are blocked).

2026-12-08, M1 preflight, takeout wrapper, Docs/Sheets queue, dry run (reviewed and accepted)
- Verified by the reviewer: lint, typecheck, 179 tests, build all pass; `dist/cli.js --dry-run`
  without the binary exits 1 with the download/verify instruction.
- Read and accepted: checksum verification streams SHA-512 and refuses unknown binaries before
  executing them; `locateCli` ignores relative PATH entries; takeout argv goes through the
  allowlist with one `--include` per section; queue kind resolution and the dry-run walk are
  sequential with a 200 ms pause; the interactive not-logged-in loop only re-probes, never logs in.
- The official binary was still absent, so every output-shape assumption (version JSON, login
  error text, takeout stdout, `filesystem info` JSON, skipped-item paths) remains UNVERIFIED and
  is documented in code. First task once the owner installs and logs in: run the dry run and the
  real takeout, record the real shapes, tick HANDOFF section 3, tighten the schemas.
- Accepted API shapes: `collectDocsQueue → {queue, invalid}`, `readSectionManifests →
  {sections, missing}`, `runTakeout → {runManifest, exitCode}`.

2026-12-08, M2 Docs/Sheets export through the web editor (reviewed and accepted)
- Verified by the reviewer: lint, typecheck, 264 unit tests, build, and 11 mock end-to-end tests
  pass (Chromium downloaded to ~/.cache/ms-playwright by `playwright install chromium`).
- Read and accepted: the single `clickAllowed()` with a hard test-id allowlist, ESLint rules that
  reject any other click, keyboard, typing, script injection, cookie or storage access in
  src/docsExport; origin allowlist aborting every request and WebSocket outside proton.me with
  service workers blocked; login pages pause for the user and are never automated; atomic
  no-overwrite placement with sha256 sidecars and resume; pacing with backoff and a
  consecutive-failure stop.
- Incident (agent-reported, reviewer-verified): during development a unit test lacking a phase 2
  stub launched a headed browser to docs.proton.me once at ~10:45. Nobody was logged in, nothing
  was downloaded, no credentials involved; the created profile directory was deleted (confirmed
  absent). Fix accepted: vitest sets PLAYWRIGHT_BROWSERS_PATH to a non-existent folder so unit
  tests can never launch a browser, and the test is stubbed.
- Everything about the real editor remains UNVERIFIED (section 3). Next: first headed export of
  one real Doc and one real Sheet with the owner present, then tick or fix.

2026-12-08, M3 hardening (reviewed and accepted 2026-12-08: all five checks re-run by the maintainer; paths.ts, shared download argv, verify.ts and the redacted real fixtures read; grep confirms no names or emails in fixtures)
- Added: progress lines (non-interactive at most every 5 s, counts only), dry-run pace note and
  `--max-depth`, equivalent non-interactive command at the end of an interactive run,
  shared-with-me enumeration/download/manifest, trash inventory, `--verify`, `--limit`, `--uid`,
  `--only-docs` from `dry-run.json`, schemas tightened to the verified node shape.
- Verified with real read-only calls: only what section 3b lists. The shared-with-me download,
  the trash inventory on a non-empty trash, `--verify` on a real takeout and every phase 2 path
  were tested only with stubbed CLIs and fixtures.
- Deviation from the brief: shared roots are not "always addressed by UID" (0.9.0 resolves the
  root segment by name, see 3b); duplicate names fall back to PLAN 3.1b "manual download needed".

2026-12-08, container (not yet reviewed)
- Added: `Containerfile` (node:22-bookworm-slim pinned by index digest; build stage compiles and
  installs prod deps; runtime has Playwright Chromium + headless shell at the package.json version,
  Xvfb, x11vnc, websockify, upstream noVNC 1.7.0 pinned by SHA-256, gnupg, pass, tini, and the
  official CLI downloaded and SHA-512-checked against cli-checksums.json, build fails on mismatch),
  `container/pde-entrypoint`, `scripts/pde`, `.dockerignore` (`.containerignore` is a symlink),
  `docs/container.md`, `docs/usage.md`; README rewritten.
- Design (maintainer decision): `scripts/pde` has no subcommands and forwards all arguments; only
  `PDE_IMAGE` and `PDE_EXPORT_DIR` (hidden `PDE_SHELL=1` for debugging). The entrypoint sets up
  gpg + pass silently, runs `auth login` only when `filesystem list /` reports not logged in, and
  starts Xvfb + viewer only for runs that open a browser. Logout is the existing `--logout-after`.
- Verified on the host (podman 6.2.1, amd64): image builds (about 1.53 GB); `proton-drive version`
  in the image prints `cli-drive@0.9.0+75612299` / `js@0.22.2+75612299`; `--help`; `--verify`
  on an empty export exits 1 "Nothing was checked"; the viewer answers 200 on 127.0.0.1:6080.
  Real CLI without a session prints `You need to login first` (stderr, exit 1); the auto-login
  path was tested only with a stub CLI and `--network none` (no sign-in was started).
- Assumptions checked: Chromium renders without a window manager (screenshot taken offline);
  its window is 1288x1031 at +10+10, so the screen is 1320x1050 rather than 1280x900; the
  read-only root works with podman's tmpfs on /tmp (Xvfb, viewer, gpg, pass, CLI, headed Chromium,
  all with --cap-drop ALL, no-new-privileges, keep-id).
- Not verified: Docker (only podman available), arm64 build, a real `auth login` with pass as the
  store (that the CLI's `pass insert` works with the passphrase-less key), the tool's own
  `--logout-after` in the container against a real session, and any real export.
- Deviations: tini runs with `-g` (signals to the process group, clean stop in 0.2 s); the viewer
  URL and password go to stderr, not stdout, so `--non-interactive` JSON on stdout stays clean;
  Debian's novnc package was replaced by upstream noVNC because it depends on Debian's EOL
  Node.js 18; a hidden `viewer` argument starts only the display and viewer for smoke tests.

2026-12-08, phase 2 fixes after the first real run (not yet reviewed)
- Login detection: a login URL is "login required" at once only with a visible login form
  (`loginFormSelector`, unverified against the real page), otherwise after `loginGraceMs` (20 s)
  on a login URL; an SSO hop through account.proton.me is waited out, also after readiness.
  `readyTimeoutMs` 60 s -> 120 s. Mock: `/doc?redirect=bounce|stuck`, `hopafter=<ms>`.
- Readiness uses Proton's own signals (section 1): after the header, wait for
  `changes-info-e2e-encrypted` without connecting/saving spinners (`syncTimeoutMs` 20 s, then go
  on); offline or sync error is a retryable failure at once; `settleMs` 1.5 s -> 0.3 s. Status
  test ids are observed only and never clickable (unit test).
- exporter-manifest.json: `in-progress` before the first document and after each one; Ctrl-C
  (SIGINT handler during phase 2) writes `aborted` "interrupted by the user" with the finished
  documents, closes the browser and exits 130; an `exit` listener covers clack's raw-mode Ctrl-C
  (`process.exit(0)` from the spinner, no SIGINT) and Playwright's own SIGINT exit.
- Container: `./pde` makes the viewer password, passes it as `PDE_VIEWER_PASSWORD` and opens
  `vnc.html?autoconnect=1&resize=scale#password=...` once the viewer answers (`PDE_NO_AUTO_OPEN=1`
  to opt out); short safety notices in the phase 2 panel, before `auth login`, in the takeout
  panel and at the end of a run that exported files.
- Verified: mock e2e only (no real Proton); new hop/stuck/after-readiness/status tests fail on the
  previous exporter and pass now; the wrapper with a fake engine and fake `xdg-open`; the viewer
  with the new entrypoint in the dev image, where the fragment password auto-connects in headless
  Chromium (a wrong one is rejected). Not verified: a real login page against `loginFormSelector`,
  the real status test ids, `open`/`start` on macOS/Windows, the image rebuilt with these changes.

2026-12-08, second real container run: stale profile lock, viewer tab on demand (not yet reviewed)
- Stale lock: a run killed hard before the clean-shutdown fix left `SingletonLock` (symlink to
  `<hostname>-<pid>`), `SingletonCookie` and `SingletonSocket` in the `pde-browser` profile;
  Chromium treats a lock from another host name as live, so every new container refused to start.
  `clearStaleProfileLocks` (profile.ts) runs before `launchPersistentContext`: `rm` without
  recursion (never follows a link), debug log of what it removed, failures only logged. Deviation
  from the brief: a lock whose host name is this machine's and whose PID is alive is kept (a second
  native run started by mistake must not share the profile); every other lock is removed.
- `launchErrorMessage`: "not installed" only for `Executable doesn't exist` and (for
  `--browser-channel`) `Chromium distribution '...' is not found`; "profile appears to be in use"
  gets lock advice; otherwise the first meaningful line (no `browserType.*:` prefix, no call log,
  no colour codes or box characters, at most 200 chars).
- Viewer on demand: the entrypoint copies `/usr/share/novnc` to `$RUNTIME_DIR/web` (tmpfs), serves
  that, and exports `PDE_VIEWER_FLAG_FILE=$RUNTIME_DIR/web/open.flag`. `src/tui/viewerFlag.ts`
  writes it (ISO timestamp) around the login prompt and removes it when the prompt settles
  (also on throw; write errors are logged at debug and never stop the run). `scripts/pde` polls
  `/open.flag` once a second, opens the viewer on the first 200, re-arms after a 404, and stops
  when the wrapper's own PID is gone (no 30-minute cap any more).
- Wording: confirm prompt without the browser sentence; container panel line "The browser runs
  inside the container. Nothing pops up unless ..." before the two safety lines; login prompt
  "Sign in in the tab that just opened (<hint> if it did not) ..." with `PDE_VIEWER_AUTO_OPEN=1`.
  Deviations: the "Browser window" panel row is dropped because the note now carries the address;
  without auto-open (`PDE_NO_AUTO_OPEN=1`) the note reads "Open <hint> to watch it; sign in there
  if Proton asks."
- Verified: unit tests (lock files as two dangling symlinks and a live Unix socket; a lock symlink
  pointing at a real file outside the profile, which survives); with Playwright's full Chromium
  (new headless, `channel: 'chromium'`) and a planted `c5421ad6f869-51` lock, the raw launch fails
  with "profile appears to be in use" (the old classifier said "not installed"), and the tool's
  `openBrowserSession` starts after removing all three files. `scripts/pde` with a fake podman, a
  fake `xdg-open` and a Python stand-in viewer: no tab while the viewer is up without a flag, one
  tab per flag (two flags, two tabs), none with `PDE_NO_AUTO_OPEN=1`, the address printed per flag
  without an opener, no watcher left after exit.
- Not verified: the entrypoint in a rebuilt image (no podman here; `bash -n` and shellcheck only),
  that websockify answers 404 for a missing `open.flag` (expected: it serves `--web` with Python's
  `SimpleHTTPRequestHandler`). Observed: Playwright's headless shell ignores the profile lock;
  only full Chromium (the container's headed run) honours it.
- Follow-up: the panel's container note and the first safety line both start with "The browser
  runs inside the container"; consider merging them. (Done in the `--path` entry below.)

2026-12-08, scoped export `--path` (not yet reviewed)
- Added: `--path <remote>` (repeatable; `parseScopePath`: absolute, below `/my-files`, `/devices`
  or `/shared-with-me`, at least one segment below the section, no `.`/`..`, no control
  characters, `\/` kept escaped, repeated and trailing slashes dropped; `dedupeScopePaths` drops
  duplicates and paths inside another given path). With `--path`, phase 1 is
  `src/takeout/scoped.ts` instead of takeout: `filesystem info` per path (folder, file, or a
  Doc/Sheet that goes straight to the queue), the shared walker `walkFolder` below it (UID
  segments, 200 ms between all CLI calls, one in flight), `filesystem download -f skip -d merge
  <remote> <out>/<section>/<local parent>/` (local names via `cliLocalSegment`; shared roots use
  the `containerSegment(name)/name` layout of `--include shared-with-me`, without the duplicate
  suffix), then `<out>/<section>/manifest.json` merged (`mergeSectionManifest`: items/skippedItems
  keyed by uid, other entries and fields kept, errors inside this run's roots replaced, `scope`
  accumulates, `exporterScopedManifestVersion: 1`; an unreadable existing file is left alone and
  reported). Items are recorded only for targets whose download exited 0. A UID segment above the
  target is resolved to its name with one more `filesystem info`; if that fails the path is
  refused. A local folder containing `*?[{` is refused (the CLI would glob it).
  `exporter-manifest.json` gets optional `scope` and a phase 1 built from the scoped run
  (`takeoutExitCode: null`, `included` = sections of the scope), version stays 1. `--include` is
  ignored with `--path` (warning when given explicitly, new config field `includeExplicit`) except
  `trash`. `--dry-run --path` (`scopedDryRun`, `--max-depth` from each path), `--only-docs --path`
  (queue filtered by predicted local prefix; UID paths cannot be matched without the CLI and are
  warned about), `--verify` reads scoped section manifests even without a takeout run manifest and
  warns that it ignores `--path`. TUI: phase 1 panel "Phase 1: selected folders only" with
  `Scope`, one line per path in the summary, `Scope:` in the phase 1 and dry-run summaries,
  `--path` in the equivalent command (only `--include trash` kept). Also: the container phase 2
  panel no longer repeats "The browser runs inside the container" (the safety line now starts
  with "The viewer is reachable only from this machine"), and the takeout panel's `Then` row is
  aligned.
- Verified with real read-only calls (four, sequential, about 3 s each, exit 0, empty stderr), on
  the maintainer's throwaway folder only: `filesystem info /my-files/pde-test --json`,
  `filesystem list /my-files/pde-test --json`, `filesystem list /my-files/pde-test/office --json`,
  `filesystem list /my-files/pde-test/deep/level1/level2 --json`. Name paths below `/my-files`
  resolve, four levels deep too; `info` prints one object with `parentUid`. First real file nodes:
  `mediaType`, `totalStorageSize`, `activeRevision{claimedSize, storageSize, claimedDigests, ...}`.
  The converted Doc and Sheet in `office` (1 Doc, 1 Sheet seen) have `type: "file"` and
  `mediaType` `application/vnd.proton.doc` / `application/vnd.proton.sheet`, an `activeRevision`
  without `claimedSize` (`storageSize` 0). Redacted copies in `test/fixtures/real/` (names inside
  pde-test kept).
- Not verified: any real `filesystem download` (where exactly it writes, its `--json` stdout, its
  exit code when `-f skip` skips files), `/devices/<device>` paths (that the device root's node
  name equals the device name: the local folder of a device root follows the node name the CLI
  uses for the download), `/shared-with-me/...` paths, `\/` escaping against the real CLI, and the
  interactive panels (tested through the non-interactive output only).
- Deviations: `--verify` ignores `--path` (whole folder, with a warning). `.` segments are refused
  rather than collapsed. The phase 2 queue in `exporter-manifest.json` holds only the current
  run's paths (the section manifests accumulate; the exporter manifest describes one run).
