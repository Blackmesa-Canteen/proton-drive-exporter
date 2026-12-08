# Facts: what is verified, what is still assumed

The project's ledger of facts about Proton's CLI, SDK and web editor. Every claim here is
either VERIFIED (with the upstream file or the real run that proved it, and the date) or an
UNKNOWN that must be checked before code relies on it. Update this file whenever a real run
or an upstream read settles or refutes something. Rules and the upstream source map are in
`AGENTS.md`; the design history is in `docs/history/`; per-milestone reviews are in
`docs/review-log.md`.

## Verified facts (with upstream references)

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

### Verified on 2026-12-08 by the first complete real run (container, scoped to /my-files/pde-test)

- Scoped phase 1 (`--path`): `filesystem download -f skip -d merge` downloaded the 26-file test
  tree into `<out>/my-files/pde-test/...` with folders, odd names (spaces, CJK, emoji, 150-char
  name, dotfile) intact; re-runs skipped existing files.
- Proton Doc export through `document-name-dropdown → dropdown-download → download-docx` works;
  the file lands beside the original with a `-1` suffix when the original upload has the same
  name (no overwrite).
- Proton Sheet export through the editor iframe's File menu works: header readiness via
  `sheet-name-input`, then `File → Download → Microsoft Excel (.xlsx)` by exact accessible name.
  The exact ARIA roles used by the real menubar were not recorded (the click path succeeded with
  the menuitem-first strategy); whether "Download" needed a hover is also not recorded.
- Resume: an already exported Doc was skipped by its sidecar + SHA-256 on the next run.
- Manifest checkpoints: a Ctrl-C mid-run left `exporter-manifest.json` with the finished
  document recorded and `aborted: interrupted by the user`.
- The viewer tab was not needed (the remember-me session held); no dialog blocked the editor.

### Verified on 2026-12-08: file-name handling of the official CLI (`filesystem download`, scoped run on 21 deliberately awkward names)

- Kept byte-for-byte: leading and trailing spaces, a trailing dot, a name of only dots (`...`),
  Windows device names (`CON.txt`, `nul`), names differing only by case (both files), a
  240-byte CJK name, a 250-byte name ending in emoji, a right-to-left override character, a
  zero-width space, and NFC vs NFD accents (both kept, not normalised).
- Replaced by `_`: `:`, `*`, `?`, `"`, `<`, `>`, `|`, `\`, tab and newline (matches
  `sanitizePathSegmentForLocalFilesystem` mirrored in src/protonCli/paths.ts `cliLocalSegment`).
- Proton Drive's web upload accepted all 21 names.
- Whole scoped run of 47 files + 2 documents (both resumed): 60 s, of which enumeration 20 s
  through the CLI shell session (was 69 s per process).

## Unknowns to verify before relying on them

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
- [x] Whether Playwright's `download` event fires for the app's blob download (VERIFIED 2026-12-08: real Doc and Sheet exports) (expected yes;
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
`sheet-editor.html`); the facts are in "Verified facts", these details are not verified in a real run.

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
      "Verified facts"), child frames
      loaded, then the realtime status `changes-info-e2e-encrypted` with no connecting/saving
      spinner (up to `syncTimeoutMs` 20 s, then the export goes on anyway), then 0.3 s settle.
      The source facts are in "Verified facts"; unverified in a real run: that the status test ids are
      rendered as read (and in which states `changes-info-limited` shows), and whether 120 s
      readiness and 120 s download timeouts suit large documents (both are configurable since
      2026-12-08: `--editor-timeout`, `--download-timeout`). First real run: document 1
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
      Since 2026-12-08 phase 2 treats this wording (and "browser has disconnected", "Target
      closed", "Page crashed", or a context `close` event it did not cause) as a browser crash:
      it relaunches once with the same profile and continues the document; after two relaunches
      in a row without a working attempt it stops. Tested with the mock only (the test closes the
      context); never seen with a real crash.

## Settled since: real runs and source reads by topic (each lists what is still unknown)

### Verified on 2026-12-08 against proton-drive 0.9.0 (linux-x64, checksum pinned), SDK js@0.22.2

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
  every editor/browser assumption in "Unknowns". (`filesystem info --json` shape: see the M3 section below.)
- CORRECTION (M3 section below, from the 0.9.0 source): a node UID replaces a name only BELOW a section root.
  The first segment after `/shared-with-me/` is matched by name (or by UID only when the name is
  unreadable). Shared roots therefore cannot always be addressed by UID; see the M3 section below.

### Verified on 2026-12-08 for M3 (real read-only calls, results redacted)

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
      `/my-files/pde-test` (a `--path` run's listing; see "declared digests" below): regular files carry
      `activeRevision.claimedSize` and `totalStorageSize`; Docs/Sheets carry no `claimedSize`.
      Trashed nodes are still unverified.
- [ ] Takeout per-file manifest and section manifest contents in a real takeout (source-read
      only); `--verify` treats an unknown per-file manifest shape as existence-only.
      Re-read on 2026-12-08 for integrity checks: neither carries a size or a digest (section
      "Integrity" below).
- [x] Wall time per CLI call: measured ~4-8 s per invocation by the owner (Bun start-up plus
      session). VERIFIED 2026-12-08: 17 per-process calls on `/my-files/pde-test` took 96.5 s
      (5.7 s each); through the shell mode (below) the same 17 calls took 17.4 s.

### Verified on 2026-12-08: declared digests (integrity checks)

Real read-only calls, two, through the tool's own shell session (`ProtonCliSession`), output
redacted before printing: `filesystem info /my-files/pde-test/README.txt --json` (exit 0, nothing
on stderr, 0.7 s) and `filesystem info /my-files/<that file's UID> --json` (exit 0, 35 ms).

- A file node's active revision carries `activeRevision.claimedDigests` with exactly two keys:
  **`sha1`** (40 lowercase hex characters) and **`sha1Verified`** (boolean, `false` here), next to
  `activeRevision.claimedSize` (number), `storageSize`, `uid`, `state`, `creationTime`,
  `contentAuthor`, `isImported`, `claimedModificationTime`, `claimedAdditionalMetadata`. Same shape
  as the listing elements recorded in `test/fixtures/real/` (there `sha1` is redacted). Proton
  Docs/Sheets have `claimedDigests: {sha1Verified: false}` only and no `claimedSize`.
- A file is addressable by UID below its section: `/my-files/<file UID>` returned the same node
  (same `uid`, `sha1`, `claimedSize`) as the path by name. `--fetch-digests` relies on this.
- SDK definition (ProtonDriveApps/sdk, tag `cli/v0.9.0`, read 2026-12-08):
  `client/js/src/interface/nodes.ts` `Revision.claimedDigests?: { sha1?: string; sha1Verified:
  boolean }`, `claimedSize?: number`; `client/js/src/internal/nodes/nodesAccess.ts` fills
  `sha1Verified` from the API's revision (`unparsedNode.activeRevision.sha1Verified || false`).
- What the official CLI does with it (`cli/src/commands/fileSystem/downloadOperations.ts`
  `verifyDownload`, same tag): after writing a file it computes its SHA-1 (`digest.ts` `getSha1`)
  and compares it with `claimedDigests.sha1`; it throws `IntegrityError` and deletes the file
  **only when `sha1Verified` is true**. Otherwise a mismatch goes to telemetry only and the file is
  kept. Without a declared SHA-1 the check is skipped. Hence this tool's own offline SHA-1 check.
- Takeout manifests carry **no digest and no size** (`cli/src/commands/takeout/exportNode.ts`
  `TakeoutManifestNode` / `TakeoutManifestRevision`: `uid`, `contentAuthor`,
  `extendedAttributes{claimedModificationTime, claimedAdditionalMetadata}`, `creationTime`, `path`;
  `transferManifest.ts` `TransferManifestItem`: `originalName`, `error?`, `path`, `uid`;
  `manifest.ts`: the run manifest has per-section `transferSummary` counters only). The per-file
  manifest's `latestRevision.uid` is kept; `--verify` uses it to skip a fetched digest that belongs
  to a newer revision.
- Source-read only, not tried: `/photos/<UID>` resolves with `photosSdk.getNode` and
  `/devices/<device name>/<UID>` resolves the device by name first, then `sdk.getNode(UID)`
  without checking the parent (`cli/src/cli/paths.ts`). `--fetch-digests` uses the takeout device
  folder name as the device name; a renamed folder makes those lookups fail (counted, existence
  only).
- Still unknown: whether `sha1Verified` is ever `true` for files uploaded by Proton's own apps
  (all seen were `false`), and whether every client declares a SHA-1 (files without one are
  compared by size only).

### Verified on 2026-12-08: `modificationTime` of Docs and Sheets (re-export on change)

Three real read-only calls, one at a time, through the tool's own shell session
(`ProtonCliSession`), all exit 0, nothing on stderr: `filesystem list /my-files/pde-test/office`,
`filesystem info /my-files/pde-test/office/export-test` and `filesystem list /my-files` (top level;
only counts were printed: 5 entries, 2 folders, 3 files, no unreadable names).

- `filesystem info` of a Proton Doc prints `modificationTime` (ISO 8601) at the top level, next to
  `creationTime`, `mediaType` and `activeRevision`; so do the listing elements of Docs and Sheets.
  The takeout queue takes it from that `filesystem info` call, the other queues from the listing.
- The Doc's `modificationTime` is now `2026-12-08T02:29:24.000Z`; in the fixture recorded earlier
  the same day (`test/fixtures/real/filesystem-list-pde-test-office.stdout.txt`) it was
  `01:59:39`. Its `creationTime` and `activeRevision.creationTime` (`01:59:35`) are unchanged.
  The Sheet's `modificationTime` (`02:02:01`) is unchanged although it was
  opened and exported by the first complete real run (assuming that run came after the fixture
  recording, as the order of this file suggests).
- UNKNOWN (likely): opening a Doc in the web editor may update its `modificationTime`. Evidence:
  the Doc's new time `02:29:24Z` coincides with the second real export of it (13:29 local), while
  the Sheet's time did not move after its export. The re-export rule therefore corrects itself: a
  re-export whose content equals the earlier file is removed again and only the earlier sidecar's
  `sourceModifiedAt` moves (`content-unchanged`).
- VERIFIED 2026-12-08 (maintainer, on the real exports of the test Doc and Sheet): two exports of
  unchanged content are NOT byte-identical. Every zip entry of the exported docx and xlsx carries
  the export time as its entry timestamp, and `docProps/core.xml` holds `dcterms:created` and
  `dcterms:modified` equal to the export time (creator "Un-named" in the docx, "Rows n Columns" in
  the xlsx).
- VERIFIED 2026-12-08 (maintainer, diff of two docx exports of the unchanged test Doc): Proton's
  Docs exporter draws new random relationship ids on every export (a hyperlink's `r:id` in
  `word/document.xml` and its `Id` in `word/_rels/document.xml.rels`, e.g.
  `rIdpwxm3mohqtgkucb_g8gcs` then `rIdqtk_tq4ppsbf0atyg1j3w`) and new random media names
  (`word/media/<random>.png`, four images, same bytes under new names). Nothing else differed
  apart from `docProps/core.xml`. The Sheets (xlsx) export of the unchanged Sheet is
  deterministic except `docProps/core.xml`; the earlier entry-name/CRC comparison already judged
  it identical in a real run.
- Hence `contentFingerprint` (src/docsExport/fingerprint.ts, `ooxml1:`): a zip container's entries
  are unpacked (stored or deflated, standard library only) and normalised: media entries count by
  folder and SHA-256 of their bytes instead of their name; each relationship `Id` is replaced by a
  canonical id from its `Type` and `Target` (a media target by that media's hash), in the `.rels`
  file and in the attributes of its XML part; `docProps/core.xml`, `docProps/app.xml` and `meta.xml`
  (OpenDocument, an assumption: no real odt/ods export was inspected) are left out. A zip it cannot
  unpack falls back to the directory's names, CRC-32 and sizes (`zipcrc1:`); other formats are
  their SHA-256 (`sha256:`). The sidecar stores it with this prefix; a stored value of another
  algorithm is recomputed from the earlier file. Not yet confirmed by a real run after this change:
  that the unchanged test Doc is now judged identical.
- UNKNOWN: whether renaming or moving a Doc changes its `modificationTime` (it would cause one
  harmless re-export) and whether every content edit does (if not, a change could be missed).
- Not verified: the shape of `/devices` listing elements (the picker reads a device's name like
  the dry run does, from `name.value` or a plain `name`).

### Verified on 2026-12-08: the official CLI's shell mode (0.9.0)

Read from github.com/ProtonDriveApps/sdk at tag `cli/v0.9.0` (the pinned binary's version) on
2026-12-08, then confirmed with the real binary using only read-only commands on
`/my-files/pde-test`:

- `cli/src/cli/index.ts` `run` / `shouldStartRepl`: with no first argument (`argv[2]` missing or
  empty) the CLI starts an interactive shell instead of running one command.
- `cli/src/cli/repl.ts` `startRepl`: `init()` (session, keys, caches) runs once; then a loop
  prompts `proton-drive> `, reads one line, ignores empty lines, leaves on `exit`, `quit` or end
  of input (`ExitError`, process exit code 2, `cli/src/proton-drive.ts`), splits the line with
  `splitQuotedLine` and runs it with `runCommand` against the same session.
- `cli/src/cli/readline.ts` `question`: a new `node:readline/promises` interface on
  `process.stdin`/`process.stdout` for each prompt, closed after the answer. No TTY is required.
  The prompt is written to stdout before each line is read.
- `cli/src/cli/run.ts` `runCommand` and `registryCore.ts` `getCommandArguments`: options are
  parsed per line (`parseArgs`, strict), so `--json` works per command. Recoverable errors
  (`ProtonDriveError`, `CommandError` such as `Node not found: <name>`, `AuthRequiredError`
  "You need to login first", `AccountApiError`, an unclosed quote) are printed on stderr with
  `console.error` and the shell continues; there is no per-command exit code. Any other error ends
  the process (exit 1).
- `cli/src/cli/splitQuotedLine.ts`: POSIX-like splitting on spaces and tabs; double quotes allow
  only the escapes `\"` and `\\`; single-quoted text is literal; no variable, glob or command
  expansion. `cli/src/cli/formatters.ts` `printIterable`/`printObject`: JSON ends with a newline
  (`]\n` or `console.log`), so the next prompt starts a line.
- Real binary, stdin a pipe (no pty needed): piping two `filesystem list /my-files/pde-test
  --json` lines and `exit` in one `printf` ran ONLY the first command (one JSON array, two
  prompts, then exit code 2): lines that arrive in one chunk are lost when the per-prompt readline
  interface closes. Writing one line, then waiting for the next prompt, works: 5.26 s to the first
  prompt, then `filesystem list` 1.0-1.1 s, `filesystem info` 0.5 s; a double-quoted path that
  does not exist gave empty stdout, stderr `Node not found: <name>` (quotes removed by the
  parser), and the shell went on; closing stdin ended the process with code 2. The 16-folder walk
  of `/my-files/pde-test` through the shell gave the same counts as per-process calls (16 folders,
  47 files, 1 Doc, 1 Sheet, no listing errors). Quoting of spaces, quotes, backslashes, CJK and
  emoji is proven against a port of `splitQuotedLine` in `test/unit/session.test.ts`, not with
  such names on the real account.
- How the tool uses it (`src/protonCli/session.ts`): only `filesystem list|info`, one line at a
  time after `assertAllowed`, response complete when stdout ends with `\nproton-drive> `, failed
  when stderr is non-empty and stdout is not complete JSON; per-command timeout 120 s, start
  timeout 60 s; any timeout, exit or start failure falls back to one process per call for the rest
  of the run. Measured on `/my-files/pde-test` (1 info + 16 list calls): 96.5 s per process,
  17.4 s through the shell; the whole tool dry run including preflight took 27 s.
- The not-logged-in message of the 0.9.0 CLI is `You need to login first` (`AuthRequiredError`,
  `cli/src/cli/errors.ts`), printed on stderr; `NOT_LOGGED_IN_PATTERNS` in
  `src/preflight/probes.ts` match it. Phase 1 retries use it to stop instead of retrying
  (source-read; no logged-out run was made).
- Still unknown: whether a long-idle shell keeps its session (the tool closes it after each
  listing stage, before any download); whether the shell's stderr can carry harmless warnings on
  success (handled: complete JSON on stdout counts as success); behaviour of very large listings
  (one folder with thousands of children) in the shell, tested only with a fake shell process.

### Verified on 2026-12-08: spinner redraw of `@clack/prompts` 1.9.0

- The spinner draws `<frame>  <message><0-3 dots>` but, before each redraw, counts the rows of
  `<message>` alone (`wrapAnsi(message, columns)` in `dist/index.mjs`, `spinner`). A line that
  wraps only because of the 3 columns of frame and 3 of dots is cleared one row short, so the
  first row stays on screen at every frame. Seen in a dry run of `/my-files/pde-test` at 140
  columns (walk progress up to 136 characters); `fitSpinnerMessage` keeps each message within
  `columns - 7` and was re-checked at 100 columns with no stale rows. Columns are read once at
  spinner start, so a resize during a spinner can still leave rows behind.
