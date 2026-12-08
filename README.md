# proton-drive-exporter

A read-only, offline export of a whole Proton Drive account on Linux: regular files, device
backups, photos, and Proton Docs and Sheets as real office files (docx, xlsx and friends).

> **Status: pre-alpha.** Phase 1 (files, device backups and photos through the official CLI),
> the dry run, phase 2 (Docs and Sheets through the web editor), shared-with-me, the trash
> inventory and `--verify` are implemented. Phase 2 and the shared-with-me download are tested
> only against a local mock and stubbed CLI so far, not yet against real Proton (see
> `HANDOFF.md` section 3 for what is still unverified).

This project is not affiliated with, endorsed by or supported by Proton AG.

## How it works

- **Files, device backups and photos** are downloaded by Proton's official
  [`proton-drive` CLI](https://proton.me/support/drive-cli) (`takeout run`), which this tool runs
  as a subprocess after checking the binary against a pinned SHA-512 checksum.
- **Proton Docs and Sheets** are skipped by the official CLI. This tool opens each one in the real
  Proton web editor in a browser window (Playwright) and clicks the editor's own
  _Download_ menu, one document at a time.
- A manifest records what was exported, skipped or failed.

## What it never does

- It never creates, renames, moves, trashes, restores, uploads, shares or edits anything in your
  Proton account. Only an allowlist of read-only official CLI commands can be run, and that list
  is enforced in code and covered by tests.
- It never types into a document. In the browser it only clicks the Download menu entries.
- It never asks for, reads, stores or logs your Proton password, session tokens, cookies or keys.
  You log in with Proton's own login flows: `proton-drive auth login` for the CLI and the normal
  web login page in the browser window.
- It never calls Proton's HTTP API itself. Drive access goes through the official CLI, Docs and
  Sheets through the official web editor.
- It never sends telemetry and never contacts anything other than Proton.
- It never runs several documents in parallel or retries in a tight loop.

## Legal and fair use

Proton's [Terms of Service](https://proton.me/legal/terms) (last modified 2026-11-05), clause
2.10, forbid automated access "in a manner that is distinguishable from the standard client
behavior of human users" or that "attempts to circumvent the Company's security controls". The
following paragraph permits automated access "provided that the resulting traffic remains
indistinguishable from the standard client behavior of human users".

This tool is designed to stay within that allowance:

- Files are fetched by Proton's own official CLI, as Proton intends it to be used.
- Docs and Sheets are exported with the same clicks a person would make in the official web
  editor, in a single tab, one document at a time, with a random pause between documents
  (default 2 to 5 seconds, never less than 1 second).
- No security control is bypassed: login, two-factor authentication and session handling stay
  with Proton.

You are responsible for your own use of this tool and of your Proton account. Use it only on
accounts and documents you are entitled to export.

For transparency: Proton's SDK guidelines ask personal projects that call the Drive API to
identify themselves with an `x-pm-appversion` header. This tool does not call the API itself, so
it sends no such header; the official CLI and web app identify themselves as usual.

## Data at rest

**Exported files are plaintext.** In Proton Drive your data is end-to-end encrypted; once
exported, it is protected only by your local disk. Export to an encrypted destination, for
example a LUKS volume, an encrypted home directory or a gocryptfs folder, and delete exports you
no longer need.

Error screenshots, saved when a document fails to export or is blocked by a dialog, can show
document content. They are stored under `<out>/_errors/` (mode 0600); pass `--no-screenshots` to
disable them.

The browser profile (see below) holds your Proton web session. It lives in your user data
folder with mode 0700; `--logout-after` deletes it.

`--verbose` logging includes document names, IDs and local paths. Default logging does not.

## Install

Not published yet. Requirements: Linux, Node.js 22 LTS or newer, the official `proton-drive`
CLI, and for Docs and Sheets a Chromium-based browser for Playwright. From a checkout:

```sh
corepack enable pnpm
pnpm install
pnpm build
# Once, for Docs and Sheets: Playwright's own Chromium (about 150 MB) ...
pnpm exec playwright install chromium
# ... or skip that and use an installed Google Chrome with --browser-channel chrome
```

## Usage

Log in to the official CLI first, outside this tool: `proton-drive auth login`. Every run starts
with a preflight: it locates `proton-drive` (`--cli-path`, `PATH`, `~/.local/bin`), refuses a
binary whose SHA-512 is not pinned in `cli-checksums.json` (override: `--allow-unverified-cli`),
reads `proton-drive version --json` and checks the login with `filesystem list /`.

```sh
pnpm dev --help
# List what would be exported, without downloading anything:
pnpm dev --out ~/Exports/proton --dry-run
# Phase 1: download files, device backups and photos with `proton-drive takeout run`:
pnpm dev --out ~/Exports/proton --include my-files --include photos
```

- `--dry-run` walks `/my-files`, every device and (with `--include shared-with-me`) the items
  shared with you with `filesystem list`, one folder at a time with a short pause, and prints
  counts of files, folders, bytes, Docs and Sheets (`--verbose` adds the paths of the Docs and
  Sheets). It also writes `<out>/dry-run.json` when the output folder can be created. Photos,
  revisions and the trash are not counted in a dry run.
- **The dry run is slow on purpose and by necessity:** every folder costs one call of the
  official CLI, and each call takes about 5 seconds, mostly the CLI's own start-up. A Drive with
  500 folders takes about 40 minutes. The progress line shows folders listed, Docs and Sheets
  found and the elapsed time. `--max-depth <n>` stops descending below depth `n` (the section or
  device root is depth 0) and reports how many folders it did not list.
- Without `--dry-run`, the tool asks for confirmation, runs `proton-drive takeout run` for the
  selected sections (`my-files`, `devices`, `photos`, `revisions`), reads the takeout manifests,
  and writes `<out>/exporter-manifest.json` with a phase 1 summary and the queue of Docs and
  Sheets that takeout skipped.
- Then phase 2 exports that queue (see below) and adds its result to `exporter-manifest.json`.
- With `--non-interactive` (or when stdin is not a terminal) there are no prompts; the result is
  printed as JSON on stdout and human-readable text goes to stderr, including a progress line at
  most every 5 seconds (counts only, never names). The exit code is 1 when preflight fails,
  takeout reported errors, a shared item could not be downloaded, a trash listing failed, or a
  Doc or Sheet failed to export.
- An interactive run ends by printing the equivalent `--non-interactive` command line, so the
  same run can be repeated from a script.

### Items shared with you (`--include shared-with-me`)

Off by default. The tool lists `/shared-with-me` and every shared folder with the official CLI,
then downloads each shared item with
`proton-drive filesystem download -f skip -d merge` into
`<out>/shared-with-me/<name>/` (existing files are skipped, folders merged, so a re-run only
fetches what is missing). Shared Docs and Sheets go to phase 2 like your own.
`<out>/shared-with-me/manifest.json` lists every item, the Docs and Sheets, errors, and the owner
(e-mail) of each shared item.

- The official CLI finds a shared item by its **name**. If two items shared with you have the
  same name, only the one the CLI resolves is downloaded; the others are listed as "manual
  download needed" with their IDs in the manifest. Download those in the web app. A shared Doc
  or Sheet is not affected (phase 2 opens it by its ID).
- **Opening a shared Doc or Sheet in phase 2 shows you as present in the document to its owner
  and other viewers**, exactly as when you open it in the web app.

### Trash inventory (`--include trash`)

Off by default. Lists the top level of `/trash` and `/photos-trash` and writes
`<out>/trash/inventory.json` and `<out>/photos-trash/inventory.json` with each item's name, ID,
type, media type, sizes and trash time where the CLI prints them. **Nothing in the trash is
downloaded or restored**: restoring would change your account, and downloading trashed items is
not possible with the official CLI. If anything there matters, restore it in the Proton web app
and run the export again.

### Verifying an export (`--verify`)

```sh
pnpm dev --out ~/Exports/proton --verify
```

Checks the export on disk without any network access: every Doc and Sheet export against the
size and SHA-256 in its `.manifest.json`, and every file named in takeout's manifests for
presence. Takeout's own manifests record no size or checksum, so phase 1 files are checked for
existence only (the official CLI verifies content while downloading); the summary says so. Prints
ok / mismatch / missing counts (`--verbose` lists the affected files) and exits 1 on any problem.

### Phase 2: Docs and Sheets

```sh
# Everything: files first, then Docs and Sheets.
pnpm dev --out ~/Exports/proton --docs-formats docx,md --sheets-formats xlsx
# Files only; Docs and Sheets later:
pnpm dev --out ~/Exports/proton --skip-docs
pnpm dev --out ~/Exports/proton --only-docs
```

- After phase 1 the tool asks "Export N Docs/Sheets through the web editor?" and opens a browser
  window. Each document is opened in the real Proton editor
  (`https://docs.proton.me/doc?type=doc|sheet&mode=open&volumeId=...&linkId=...`), and the tool
  clicks the document title menu, **Download**, and the chosen format. Nothing else is clicked,
  no key is ever pressed, and the PDF entry is never used.
- One tab, one document at a time, a random pause between documents (`--pace`, default 2-5 s).
  A failed document is tried up to 3 times, waiting 30 s and then 2 minutes; after the third
  failure it is recorded as failed and the tool waits 5 minutes before the next one. After 3
  failed documents in a row the tool stops: interactively it asks you to look at the browser
  window first and lets you continue or stop; with `--non-interactive` it exits with code 1.
- Files land next to where the document lives in your Drive:
  `<out>/<section>/<path>/<name>.<ext>`. An existing file is never overwritten; a clash gets
  `-1`, `-2` before the extension. Each export gets `<file>.manifest.json` with the node IDs,
  kind, format, size, SHA-256, export time, editor URL and tool version.
- Re-running is safe: a document whose `.manifest.json` exists and whose file still has the
  recorded SHA-256 is skipped without opening the browser.
- A document that opens behind a dialog (for example "is in trash") is skipped and a screenshot
  is saved under `<out>/_errors/` (unless `--no-screenshots`).
- `--only-docs` skips preflight and phase 1 and reads the queue from an existing
  `<out>/exporter-manifest.json`, or, when there is none yet, from the Docs and Sheets found by a
  dry run in `<out>/dry-run.json`. `--skip-docs` stops after phase 1, without a browser.
- The browser only reaches `proton.me` and its subdomains; every other request is blocked.

**A first small test.** Before exporting everything, try phase 2 on one or two documents:

```sh
# 1. A quick look without downloads, two folder levels deep:
pnpm dev --out ~/Exports/proton --dry-run --max-depth 2
# 2. Export just the first queued Doc or Sheet from that dry run (reads <out>/dry-run.json
#    when there is no exporter-manifest.json yet):
pnpm dev --out ~/Exports/proton --only-docs --limit 1
# ... or one particular document by its uid (from dry-run.json or exporter-manifest.json):
pnpm dev --out ~/Exports/proton --only-docs --uid '<volumeId>~<linkId>'
```

`--limit <n>` exports only the first `n` queued documents and `--uid <uid>` (repeatable) only the
given ones; the rest stay queued for a later run, and finished documents are skipped then.

**Logging in.** The tool never logs in for you and never sees your password. The browser keeps
its own profile, by default `~/.local/share/proton-drive-exporter/browser-profile` on Linux
(`$XDG_DATA_HOME` is respected; other systems use their usual data folder), with mode 0700. If
Proton shows its login page, the tool pauses with "Log in in the browser window, then press
Enter": log in (including two-factor) in that window yourself, then press Enter. This needs an
interactive terminal and a visible browser; with `--headless` or `--non-interactive` the run
stops and tells you to run once interactively first. The login stays in the profile for later
runs. `--ephemeral-profile` uses a temporary profile instead (deleted at the end, so you log in
every run).

**`--logout-after`** runs `proton-drive auth logout` at the end (removes the official CLI's
session from the OS keyring) and deletes the browser profile folder above (removes the Proton
web session, cookies and cache of that profile). The summary prints what was removed.

Main options: `--out <dir>`, `--include <section>` (repeatable: `my-files`, `devices`, `photos`,
`revisions`, `shared-with-me`, `trash`), `--docs-formats <list>`, `--sheets-formats <list>`,
`--pace <min>-<max>`, `--headless`, `--browser-channel <chromium|chrome|msedge>`,
`--logout-after`, `--ephemeral-profile`, `--dry-run`, `--max-depth <n>`, `--only-docs`,
`--limit <n>`, `--uid <uid>`, `--skip-docs`, `--verify`, `--non-interactive`,
`--cli-path <path>`, `--allow-unverified-cli`, `--no-screenshots`, `--verbose`.

## Development and AI assistance

This project is written with the help of AI coding assistants (Anthropic's Claude models),
working from a human-written plan and under human direction. Every change is reviewed by the
maintainer before it is committed: the checks are run again by hand, the security-relevant code
is read, and claims in the assistant's reports are verified rather than trusted. The research
behind the design, the plan and the hand-off brief for implementers are in the repository
(`INVESTIGATION.md`, `PLAN.md`, `HANDOFF.md`) so that anyone can audit how decisions were made.

If you find a defect, please report it like any other bug; the maintainer is responsible for the
code regardless of how it was produced.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities privately as described in
[SECURITY.md](SECURITY.md), not in public issues.

## Licence

[MIT](LICENSE)
