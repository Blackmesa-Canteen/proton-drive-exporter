# proton-drive-exporter: implementation plan

Status: plan agreed in principle on 2026-12-08, see INVESTIGATION.md for the research and
the scope decision (no reverse engineering of private Proton components).

## 1. Goals and non-goals

Goals
- One command that produces a complete, offline copy of a Proton Drive account on Linux:
  regular files, device backups, photos, and Proton Docs/Sheets as real office files.
- Strictly read-only against the account. The tool never creates, renames, moves, trashes,
  uploads or edits anything in Drive or in a document.
- Human-pace automation: one document at a time, natural pauses, no parallelism, no tight
  retries. Compliant with Proton ToS clause 2.10 and its "indistinguishable from standard
  client behavior" allowance.
- Minimal credential footprint: the tool never sees the Proton password or any token.
- Publishable on GitHub with security and open-source best practice from day one.

Non-goals
- Sync, upload, or any write operation.
- Decoding Proton's private document format (yjs / editor schema).
- Supporting Windows/macOS in v1 (should mostly work, but untested).
- Replacing the official CLI; we orchestrate it.

## 2. Architecture

```
proton-drive-exporter (Node 22 LTS, TypeScript, pnpm)
│
├─ preflight      verify official `proton-drive` binary (SHA-512 pin list), versions, login state
├─ phase 1 files  spawn `proton-drive takeout run <out> --include my-files devices photos [revisions] --json`
│                 (optional 1b: `filesystem list/download` for /shared-with-me and /trash)
├─ phase 2 docs   read <out>/*/manifest.json → skippedItems (reason "Docs or Sheets…")
│                 → for each: open editor in Playwright, click Download → <format>, save next to
│                   the file's original path, write <name>.<ext>.manifest.json
└─ report         consolidated exporter-manifest.json + human summary, non-zero exit on failures
```

Why the official CLI as a subprocess rather than the SDK in-process:
- Authentication is solved by Proton (browser login, session in libsecret). We hold nothing.
- Download, path sanitation, timestamp restore, resume and manifests already exist and are
  maintained by Proton.
- Proton's upcoming crypto migration (end 2026 / early 2027) becomes their problem, not ours.

Why Playwright for Docs/Sheets:
- The only open way to get docx/xlsx is Proton's own editor. The host UI exposes stable
  `data-testid` hooks: `document-name-dropdown`, `dropdown-download`, then `download-docx`,
  `download-odt`, `download-html`, `download-txt`, `download-md` (Docs) and `download-xlsx`,
  `download-csv`, `download-tsv` (Sheets). CORRECTED 2026-12-08: the dropdown serves Docs only;
  a Sheet's header has a plain title input (`sheet-name-input`) and its Download lives in the
  Sheets editor's File menu inside the editor iframe (HANDOFF.md section 1).
- Editor URL (from the SDK): `https://docs.proton.me/doc?type=<doc|sheet>&mode=open&volumeId=<v>&linkId=<l>`.
  The takeout manifest gives us `uid`, which the SDK splits into volumeId and linkId.
  Document vs sheet is resolved with `filesystem info --json`, with a DOM fallback (which
  download test ids are present).

## 3. Phase details

### 3.0 Preflight
- Locate `proton-drive` (PATH or `--cli-path`). Compute SHA-512, compare against
  `cli-checksums.json` in the repo (per version, from proton.me download page). Mismatch:
  refuse unless `--allow-unverified-cli`.
- `proton-drive version --json` to record CLI and SDK versions in our manifest.
- Login check with a read-only probe (`filesystem list / --json`). If not logged in, print the
  exact `proton-drive auth login` command and exit; we never wrap the login flow.
- Command allowlist enforced in code: `version`, `filesystem list`, `filesystem info`,
  `filesystem download`, `photo download`, `takeout run`, `auth logout` (only with
  `--logout-after`). Anything else is unreachable by construction and covered by a unit test.

### 3.1 Phase 1: files via takeout
- `takeout run <out> --include my-files --include devices --include photos [--include revisions] --json`
- Parse the run manifest and each section manifest. Collect `skippedItems` whose reason
  matches the Docs/Sheets message; collect `errors` for the final report.
- Optional `--include shared-with-me` (phase 1b) and `--include trash` (inventory only),
  see section 3.1b.
- Re-runs are safe: takeout and download skip existing identical files.

### 3.1b Shared-with-me and trash (opt-in)

Facts from the official CLI source (cli/src/commands/fileSystem/commandFileSystemDownload.ts,
cli/src/cli/paths.ts) and the Docs web app:
- `filesystem download` supports only `/my-files`, `/devices` and `/shared-with-me`.
- `/trash` lists top-level trashed items only; "Browsing trashed folders is not supported".
- A trashed Doc/Sheet opens behind an uncloseable modal whose only actions are "Take out of
  trash" (a write) and "Go to Drive". No download path exists.
- Shared roots are resolved by name, so duplicate names are ambiguous.

Shared-with-me (`--include shared-with-me`, default off)
- Output under `shared-with-me/`, separate from the owner's data. Each item manifest records
  the owner/author from the node metadata.
- The tool enumerates the tree with `filesystem list --json` (gives mediaType per node) to
  build its own section manifest and the phase 2 queue for shared Docs/Sheets, then downloads
  each shared root with `filesystem download --recursive --preserve=timestamps`.
- Duplicate root names: export the first, list the others as "manual download needed" with
  their UIDs. Never guess.
- Shared Docs/Sheets go through the normal phase 2 flow (verify in prototype that a viewer
  sees the Download menu). README notes that opening a shared document shows the user as
  present to the owner, as in the web app.

Trash (`--include trash`, default off): inventory only
- Writes `trash/inventory.json` (and `photos-trash/inventory.json`) with name, uid, type,
  size and trash time of every top-level trashed item. Nothing is downloaded.
- Rationale: downloading would require either restoring items (a write, excluded) or
  bypassing the CLI with our own SDK session (credential handling, excluded).
- Summary tells the user to restore anything they still want in the web app and re-run.

### 3.2 Phase 2: Docs and Sheets via the web editor
Browser
- Playwright + Chromium, headed by default (user can watch, and can complete a login or 2FA
  prompt if the session expired). `--headless` opt-in.
- Persistent context in a dedicated profile dir (`$XDG_DATA_HOME/proton-drive-exporter/browser`,
  mode 0700). `--ephemeral-profile` uses a temp dir removed at exit (login every run).
- `acceptDownloads: true`, downloads land in a temp dir, then moved atomically to the target.
- Navigation and resource rules: only `*.proton.me` origins allowed; block everything else.

Per document
1. Build URL from uid. Open in a single tab. Wait for `document-name-dropdown` to be
   visible and the editor iframe to load; wait for network idle plus a short settle time.
2. Guard rails: the editor is never focused or typed into. Keyboard events are not sent.
   Only the three allowlisted test ids are clicked. If a modal appears (trashed document,
   upsell, unsupported browser), log, screenshot to the error folder, skip.
3. Click dropdown → download → `download-<format>`. Await the `download` event, save as
   `<original path>.<ext>` (Proton's own safe-name rules are applied by the app; we only
   add the extension and resolve collisions with `-1`, `-2`).
4. Multiple formats per document are allowed (`--docs-formats docx,md --sheets-formats xlsx,csv`).
   Defaults: Docs docx, Sheets xlsx.
5. Write `<name>.<ext>.manifest.json`: uid, source path, format, bytes, sha256, exportedAt,
   editor URL, CLI/SDK versions.
6. Pace: the natural editor load and download time is already several seconds. On top of
   that, a random pause between documents, default 2–5 s, configurable with
   `--pace <min>-<max>`. Floor of 1 s. Not configurable: one tab, one document in flight,
   real UI clicks only. The floor is a guardrail against accidental `--pace 0`, not an
   anti-abuse control; the architecture is the real guarantee. On an error: exponential
   backoff 30 s → 2 min → 5 min, max 3 attempts per document, then skip. Three consecutive
   failures across different documents pause the run and ask the user to look at the browser.
7. Session expiry: if redirected to account.proton.me, pause and prompt the user to log in
   in the visible window, then continue. Nothing is automated on the login page.

### 3.3 Report
- `exporter-manifest.json` at the output root: phase 1 summary (from takeout), phase 2 list
  of exported, skipped and failed documents, versions, timings.
- Human summary on stdout; exit code 0 only when everything is exported.
- `--verify`: recompute sha256 of phase 2 outputs against manifests; phase 1 is verified by
  the CLI itself (block hash verification).

## 4. Security and privacy design

Credentials
- No password, token, cookie or key is ever read, stored or logged by this tool.
- The Drive session lives in the OS keyring under the official CLI's service name.
- The browser session lives only in the Playwright profile dir (0700). `--logout-after`
  runs `proton-drive auth logout` and deletes the profile dir. Documented in README.
- No telemetry, no network calls other than `*.proton.me` from the browser and the CLI.

Read-only guarantees
- Command allowlist for the CLI (unit-tested). No write subcommand is referenced anywhere.
- Browser: click allowlist by test id, no keyboard input, no form interaction, no navigation
  outside the editor URL and account login.
- Export output dir must be empty or a previous export; never inside the browser profile or
  the CLI data dirs.

Data at rest
- Exported files are plaintext by design; README says so and recommends an encrypted
  destination (LUKS, gocryptfs, etc.).
- Error screenshots can contain document content: stored under `<out>/_errors/`, mentioned
  in the README, `--no-screenshots` to disable.

Logging
- Default log level INFO never prints volume/link IDs, names of documents or local paths of
  content. DEBUG does, and the README says so.

## 5. Repository layout

```
proton-drive-exporter/
├─ src/
│  ├─ cli.ts                 argument parsing (commander), entry point
│  ├─ tui/                   wizard, preflight panel, progress and summary rendering (@clack/prompts)
│  ├─ preflight/             binary verification, version, login probe
│  ├─ protonCli/             allowlisted spawn wrapper, JSON parsing, manifest types
│  ├─ takeout/               phase 1 orchestration, manifest readers, shared/trash enumeration
│  ├─ docsExport/            phase 2: browser session, per-document exporter, pacing, guards
│  ├─ report/                exporter-manifest writer, summary printer
│  └─ util/                  paths, hashing, fs atomics, logger
├─ test/
│  ├─ unit/                  manifest parsing, uid split, path mapping, pacing, allowlist,
│  │                         wizard-answers → config mapping, summary snapshots
│  └─ e2e-mock/              Playwright run against a local static page that mimics the
│                            Docs host test ids (no real Proton in CI)
├─ cli-checksums.json        pinned SHA-512 of supported proton-drive versions
├─ README.md  SECURITY.md  CONTRIBUTING.md  CODE_OF_CONDUCT.md  LICENSE (MIT)  CHANGELOG.md
├─ .github/
│  ├─ workflows/ci.yml  codeql.yml  scorecard.yml  dependency-review.yml  release.yml
│  │             dependabot-automerge.yml
│  ├─ dependabot.yml
│  ├─ ISSUE_TEMPLATE/  PULL_REQUEST_TEMPLATE.md  CODEOWNERS
├─ package.json  pnpm-lock.yaml  tsconfig.json  eslint.config.js  .prettierrc  .editorconfig
└─ .nvmrc / .node-version   (Node 22 LTS)
```

## 6. Engineering standards

- TypeScript strict, ESM, Node 22 LTS. Dependencies kept minimal: `playwright`,
  `commander`, `@clack/prompts` (TUI), `zod` (manifest validation), `pino` (logging). Dev: `vitest`, `eslint`,
  `prettier`, `typescript`, `@types/node`.
- Lockfile committed; `pnpm install --frozen-lockfile` in CI; `engines` field enforced.
- Conventional commits, signed commits recommended, `CHANGELOG.md` kept by hand.
- Unit tests for every pure module; mock e2e for the browser flow; no live Proton in CI.
- A `--dry-run` that lists what would be exported without opening the browser.

## 7. GitHub security automation

| Workflow | Purpose |
| --- | --- |
| `ci.yml` | lint, typecheck, unit tests, mock e2e on Ubuntu; `permissions: contents: read`; all actions pinned to full commit SHA |
| `codeql.yml` | CodeQL for JavaScript/TypeScript on push, PR and weekly |
| `dependency-review.yml` | blocks PRs that introduce known-vulnerable or disallowed-license deps |
| `scorecard.yml` | OpenSSF Scorecard, results to code-scanning and README badge |
| `dependabot.yml` | npm and github-actions ecosystems, weekly, grouped minor/patch updates |
| `dependabot-automerge.yml` | auto-approve and enable auto-merge for patch and minor dev-dependency updates once CI is green (`dependabot/fetch-metadata`); majors and runtime deps need a human |
| `release.yml` | on tag: build, test, generate SBOM (CycloneDX), publish GitHub release with checksums and `npm publish --provenance` |
| secret scanning | GitHub secret scanning + push protection enabled on the repo; `gitleaks` in CI as belt and braces |

Repo settings to enable: branch protection on `main` (PR required, CI required, linear
history), signed tags, private vulnerability reporting (SECURITY.md points to it), 2FA on
the GitHub account, no long-lived personal tokens in Actions (use `GITHUB_TOKEN` and
OIDC/provenance for npm).

## 8. Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| Proton changes test ids or menu structure | Selectors centralised in one file; mock e2e page mirrors upstream; CI job that fetches upstream `DocumentTitleDropdown.tsx` weekly and diffs the test ids, opening an issue on change |
| Account flagged for automated access | Sequential single-tab flow with real UI clicks (section 3.2), configurable pause with a floor, headed mode, stop on consecutive failures; README explains ToS clause 2.10 |
| Session expiry mid-run | Pause and prompt, never automate login |
| CLI binary tampering | SHA-512 pin list, refuse unverified by default |
| Documents never opened (no commit) or empty | Export still works (empty docx) or is recorded as skipped with reason |
| Shared-with-me not in takeout | Optional phase 1b enumeration (3.1b); duplicate share names reported, not guessed |
| Trash cannot be downloaded read-only | Inventory only; user restores deliberately and re-runs |
| Very large accounts | Resume via manifests; `--only-docs` and `--only-files` to split runs |
| Error screenshots leak content | Dedicated folder, documented, `--no-screenshots` |

## 9. Milestones

1. M0 Scaffold: repo layout, tooling, CI, licence, README skeleton, CLI allowlist with tests.
2. M1 Phase 1: preflight, takeout wrapper, manifest parsing, dry-run listing Docs/Sheets.
3. M2 Phase 2 prototype: export one Doc and one Sheet end to end in headed mode.
4. M3 Hardening: pacing, retries, session-expiry handling, resume, report, verify.
5. M4 Open-source polish: SECURITY.md, threat model section in README, Scorecard, release
   workflow, mock e2e, selector-drift check.
6. M5 v0.1.0 release after a full export of the owner's own account succeeds.

## 10. Decisions still open (defaults in bold)

- Docs formats: **docx**, optionally md/odt/html/txt. Sheets: **xlsx**, optionally csv/tsv.
- Browser mode: **headed**; headless opt-in.
- Include `/shared-with-me` (download) and `/trash` (inventory only): **off** by default, flags to enable.
- Include file revisions: **off** by default (`--include-revisions`).
- Package manager and runtime: **pnpm + Node 22**. Alternative: Bun, which is what the
  official CLI uses; rejected for v1 because Playwright support on Bun is less mature.

## 11. Platform, language and interface decisions (2026-12-08)

- Cross-platform: Linux primary and tested; macOS and Windows supported in principle since
  Node, Playwright and the official CLI all ship for them. Per-OS config and profile dirs via
  `env-paths`. Issues on non-Linux are accepted but not blocking for v1.
- Language: TypeScript on Node 22. Playwright's reference binding is Node; Proton's SDK and
  CLI are TypeScript, so manifest types can be reused; distribution via `npx`. Python was the
  only credible alternative and adds nothing here.
- Browser: Playwright's bundled Chromium (one-time ~150 MB download) or an installed
  Chrome/Edge via `--browser-channel chrome|msedge`. Both supported.
- Interface: a TUI (terminal UI) built on `@clack/prompts`, plus flags for non-interactive
  use. No graphical GUI: the headed browser window is the visual part of phase 2, and a
  desktop app would add weight and attack surface. See section 12.

## 12. Terminal UI (decided 2026-12-08)

Library: `@clack/prompts` (select, multiselect, confirm, text, spinner, notes). Common,
small dependency tree, built-in Unicode/ASCII symbol fallback, respects `NO_COLOR`.
Rejected: Ink (React in the terminal; a full-screen app is unnecessary and pulls React),
hand-rolled prompts (not necessary).

Flow
1. Welcome: what the tool does and does not do, the read-only promise, the ToS note.
2. Preflight panel: CLI found and checksum verified, CLI/SDK versions, login state. If not
   logged in: show `proton-drive auth login`, wait for the user to confirm, re-probe.
3. Wizard: output folder; sections (my-files, devices, photos, revisions, shared-with-me,
   trash inventory) each with a one-line explanation; Docs formats; Sheets formats; pace;
   headed/headless; logout-after.
4. Dry-run preview: counts of files, Docs and Sheets to export; confirm.
5. Progress: phase 1 relays the official CLI's progress; phase 2 shows one spinner per
   document, running totals and ETA.
6. Summary: exported/skipped/failed, manifest locations, manual follow-ups (duplicate share
   names, trash items to restore).
7. Prints the equivalent non-interactive command for reproducibility.

Rules
- Non-interactive when stdin is not a TTY or `--non-interactive` is set; every wizard answer
  has a flag. Scripts and cron keep working.
- The TUI never prompts for a password, token or any secret. Login happens outside the tool.
- No meaning carried by colour alone; ASCII fallback for symbols.
- Tests: wizard-answers → config mapping, summary snapshots. Interactive prompts are not
  driven in CI.

Milestone impact: M0 adds the TUI skeleton (welcome, preflight panel); M1 adds the wizard
and dry-run preview; M3 adds progress and summary polish.
