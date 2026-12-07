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
  Same dropdown component serves both document types.
- Trashed document: `TrashedDocumentModal` cannot be closed; actions are "Take out of
  trash" (write) or "Go to Drive". Treat as not exportable.
- Export filename sanitisation is done by the app (docs-core ExportAndDownload.ts); we only
  place the file and resolve collisions.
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
2. Docs/Sheets via Playwright on the real editor, clicking only the test ids above. No Docs
   API calls, no yjs decoding.
3. Read-only: CLI subcommand allowlist enforced in code and tested.
4. Pace: default random 2–5 s between documents, `--pace <min>-<max>`, floor 1 s, one tab,
   sequential. Error backoff 30 s / 2 min / 5 min, max 3 attempts, pause run after 3
   consecutive failures.
5. Shared-with-me: opt-in download into `shared-with-me/`, owner recorded, duplicate root
   names reported not guessed. Trash: opt-in inventory only, never downloaded.
6. TypeScript, Node 22 LTS target (dev machine has Node 24; keep `engines >=22`), pnpm,
   ESM, strict. Deps: playwright, commander, @clack/prompts, zod, pino. Dev: vitest, eslint,
   prettier, typescript.
7. TUI with @clack/prompts plus full flag coverage and `--non-interactive`. No GUI.
8. Headed browser by default; `--headless` opt-in; `--browser-channel chrome|msedge`
   supported; bundled Chromium otherwise.
9. Licence MIT. Security automation as in PLAN.md section 7.

## 3. Unknowns to verify before relying on them

Verify each against the real CLI (`proton-drive <cmd> --help`, `--json` runs) or in the
first headed prototype. Record the answer in this file.

- [ ] Exact flag names of `filesystem download` (`--recursive`, `--preserve=timestamps`,
      conflict strategy flags) and of `takeout run` (`--include` repeatable vs comma list).
- [ ] Whether `takeout run --json` prints only the final manifest or also progress lines
      on stdout (the source suggests progress goes to stderr when `--json` is set).
- [ ] Whether `filesystem list --json` of `/shared-with-me` includes `ownedBy.email` for
      shared roots, and whether `type` values are lowercase strings.
- [ ] Whether a viewer-only shared Doc shows the Download submenu in the editor.
- [ ] Behaviour of the editor for a Doc that was never opened (no commit): does the
      dropdown appear and does docx export succeed.
- [ ] Whether Playwright's `download` event fires for the app's blob download (expected yes;
      `acceptDownloads: true` on the persistent context).
- [ ] Whether `download-odt` is visible for this account (feature flag).
- [ ] Time to editor readiness; pick a robust readiness signal (visible
      `document-name-dropdown` plus iframe load) rather than fixed sleeps.
- [ ] libsecret availability on the owner's Fedora session for the CLI login (should be
      fine on GNOME; document the `pass` fallback).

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
