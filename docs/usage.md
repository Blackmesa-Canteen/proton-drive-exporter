# Usage reference

Every option and what the tool does in each stage. Commands are written `proton-drive-exporter`;
in the container use `./pde` ([container.md](container.md)), from a checkout `node dist/cli.js`
or `pnpm dev`. The design overview is in the [README](../README.md#how-it-works).

## Options

As printed by `--help`, in the same order.

| Option                         | Meaning                                                                                                                                                 |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-V`, `--version`              | print the version                                                                                                                                       |
| `--out <dir>`                  | output folder (default `./proton-drive-export`; `/data/export` in the container)                                                                        |
| `--include <section>`          | repeatable: `my-files`, `devices`, `photos`, `revisions`, `shared-with-me`, `trash` (default `my-files`, `devices`, `photos`)                           |
| `--path <remote>`              | repeatable: only this Drive folder or file, below `/my-files`, `/devices/<device>` or `/shared-with-me/<item>`; `--include` then ignored except `trash` |
| `--docs-formats <list>`        | comma-separated: `docx`, `odt`, `html`, `txt`, `md` (default `docx`; `pdf` is refused)                                                                  |
| `--sheets-formats <list>`      | comma-separated: `xlsx`, `csv`, `tsv` (default `xlsx`)                                                                                                  |
| `--pace <min>-<max>`           | random pause between documents in seconds, minimum 1 (default `2-5`)                                                                                    |
| `--headless`                   | no browser window (needs a profile that is already signed in)                                                                                           |
| `--browser-channel <channel>`  | `chromium` (default, Playwright's), `chrome` or `msedge` (an installed browser)                                                                         |
| `--logout-after`               | at the end, `proton-drive auth logout` and delete the browser profile                                                                                   |
| `--ephemeral-profile`          | temporary browser profile, deleted at the end (sign in every run)                                                                                       |
| `--dry-run`                    | list files, Docs and Sheets; no download, no browser                                                                                                    |
| `--max-depth <n>`              | dry run only: list folders down to depth `n` below each root (root = 0; default unlimited)                                                              |
| `--only-docs`                  | phase 2 only, queue from `<out>/exporter-manifest.json`, else `<out>/dry-run.json`                                                                      |
| `--limit <n>`                  | phase 2: only the first `n` queued Docs/Sheets                                                                                                          |
| `--uid <uid>`                  | phase 2: only the queued document `<volumeId>~<linkId>`, repeatable                                                                                     |
| `--verify`                     | check an existing export on disk, offline ([Integrity](#integrity))                                                                                     |
| `--verify-after`               | run the same check at the end of an export run, without asking                                                                                          |
| `--fetch-digests`              | with `--verify` or `--verify-after`: first fetch the declared SHA-1 of takeout files (read-only, about 0.7 s per file)                                  |
| `--skip-docs`                  | phase 1 only, no browser                                                                                                                                |
| `--phase1-retries <n>`         | re-run a failed takeout or `--path` download up to `n` times (0-10, default 3)                                                                          |
| `--editor-timeout <seconds>`   | phase 2: time a document may take to open in the editor (30-3600, default 120)                                                                          |
| `--download-timeout <seconds>` | phase 2: time the editor may take to produce the file (30-3600, default 120)                                                                            |
| `--non-interactive`            | never prompt; JSON result on stdout, text on stderr                                                                                                     |
| `--cli-path <path>`            | the official `proton-drive` binary (default: `PATH`, then `~/.local/bin`)                                                                               |
| `--allow-unverified-cli`       | run a `proton-drive` binary whose SHA-512 is not pinned in `cli-checksums.json`                                                                         |
| `--no-screenshots`             | no error screenshots (they may show document content)                                                                                                   |
| `--verbose`                    | debug logging, including document names, IDs and local paths                                                                                            |
| `-h`, `--help`                 | print the options                                                                                                                                       |

Refused combinations: `--only-docs` with `--skip-docs` or `--dry-run`; `--max-depth` without
`--dry-run`; `--limit`/`--uid` with `--dry-run` or `--skip-docs`; `--fetch-digests` without
`--verify`/`--verify-after`; `--verify-after` with `--verify` or `--dry-run`; `--verify` with
`--dry-run`, `--only-docs`, `--skip-docs`, `--logout-after`, `--limit` or `--uid`.

## One run

```mermaid
sequenceDiagram
  actor You
  participant T as proton-drive-exporter
  participant C as proton-drive CLI
  participant B as Chromium, docs.proton.me
  participant D as Output folder
  T->>C: preflight: checksum, version, filesystem list /
  opt interactive, no --path or --include
    T->>C: filesystem list /my-files and /devices
    T->>You: picker: what should be exported?
  end
  T->>You: Start the takeout? / Download these folders?
  T->>C: phase 1: takeout run, or filesystem download per --path
  C->>D: files, section manifest.json
  T->>D: exporter-manifest.json with the Docs/Sheets queue
  T->>You: Export N Docs/Sheets through the web editor?
  loop each queued document, one at a time, 2-5 s apart
    T->>B: open the editor URL
    B-->>T: header shown, status end-to-end encrypted
    T->>B: click title menu (Doc) or File (Sheet), Download, format
    B-->>T: download
    T->>D: file + .manifest.json sidecar, manifest checkpoint
  end
  opt interactive and something was exported
    T->>You: Verify the export now? (default No)
  end
  T->>D: report.md
```

Before the preflight, a run in a folder that already holds `exporter-manifest.json` shows the
previous run and asks to continue ([Continuing](#continuing-an-export)). A document whose sidecar
and SHA-256 still match is skipped without opening the browser. `--logout-after` runs last, also
after a failure. An interactive run ends by printing the same run as a `--non-interactive`
command line.

## Preflight

Every run except `--only-docs` and `--verify` (unless `--fetch-digests` needs the CLI) starts
with it: locate `proton-drive` (`--cli-path`, `PATH`, `~/.local/bin`), refuse a binary whose
SHA-512 is not pinned in `cli-checksums.json` (unless `--allow-unverified-cli`), read
`proton-drive version --json`, and check the login with `filesystem list /`. Sign in to the CLI
first with `proton-drive auth login` (the container does this for you). Interactively, a missing
login offers "Check again" after you signed in in another terminal.

## Continuing an export

When `<out>/exporter-manifest.json` exists, every run except `--verify` and `--dry-run` first
shows a **Previous run** panel (when it finished, scope or sections, phase 1 counts, phase 2
result, Docs and Sheets remaining) and asks "Continue this export?" (default Yes). No stops
without changing anything; use another `--out` for a separate export. Non-interactive runs print
one line on stderr and continue.

## Picker

An interactive run (export or dry run) without `--path`, `--include`, `--only-docs` or
`--verify` lists the top level of `/my-files` and `/devices` after the preflight (one read-only
`filesystem list` each) and offers a multi-select:

- "Everything in My files", then each top-level folder of My files;
- "Devices (all)", then each device;
- "Photos (takeout)", "Shared with me", "Trash inventory" (listed only, nothing downloaded).

Whole sections run as `--include`; single folders or devices as repeated `--path` (plus
`--include trash` if ticked). A folder inside a ticked section is covered by it. Single folders
cannot be combined with another whole section, because a `--path` run downloads only the given
folders; the picker says so and asks again. Preselected: the folders of the previous run in this
output folder, otherwise My files, Devices and Photos. Only names are shown (sizes would cost one
call per folder). Names that cannot be used in a CLI path are not offered one by one; their
section still includes them. If `/my-files` cannot be listed, the run continues with the default
sections.

## Dry run

`--dry-run` walks the selected sections among `/my-files`, `/devices` and (with
`--include shared-with-me`) `/shared-with-me`, one `filesystem list` per folder, and prints
counts of files, folders, bytes, Docs and Sheets, and how many files have a declared SHA-1
(`--verbose` adds the Docs and Sheets paths). Photos, revisions and the trash are not counted. It
writes `<out>/dry-run.json` when the output folder can be created. With `--path` it lists only
those paths, and `--max-depth` counts from each path.

Folders are listed strictly one after another with a 0.2 s pause, through one long-lived CLI
process (the CLI's shell mode): about 5 s to start, then about 1 s per folder, so 500 folders take
about 10 minutes. If the shell mode fails, the tool says so once and starts the CLI per folder
(about 5 s each).

![The end of a dry run of a test folder: preflight, the listing totals, and the same run as a non-interactive command](images/dry-run.png)

## Phase 1: files, device backups, photos

- **Full export** (no `--path`): after "Start the takeout?", `proton-drive takeout run` for the
  selected sections (`my-files`, `devices`, `photos`, `revisions`). The tool then reads the
  takeout manifests, asks `filesystem info` about each skipped item to tell Docs from Sheets, and
  writes `exporter-manifest.json` with the phase 2 queue.
- **`--path`** (takeout has no path option): each path is resolved with `filesystem info` and
  listed folder by folder at the dry-run pace; the panel shows how many files and bytes will be
  downloaded and asks "Download these folders?". Then `filesystem download -f skip -d merge` puts
  each path where a full export would: `/my-files/Taxes` in `<out>/my-files/Taxes/`,
  `/devices/Laptop/Work` in `<out>/devices/Laptop/Work/`, a shared item in
  `<out>/shared-with-me/<name>/<name>`. Each downloaded file's size is compared with the size the
  uploader declared (one `stat`, nothing read); a mismatch or missing file is a phase 1 error.
  `<out>/<section>/manifest.json` is merged by ID across runs (its `scope` lists every path so
  far), so you can add folders later. A Doc or Sheet given directly goes straight to phase 2.
- **Path rules:** `/` inside a name is written `\/`; a node UID may replace a name below the
  section root; `.` and `..` are refused; trailing slashes and paths inside another given path
  are dropped. `--include` is ignored with a warning, except `trash`; shared items need a
  `/shared-with-me/...` path. A local target whose path contains `*`, `?`, `[` or `{` is not
  downloaded (the CLI would read it as a pattern): give its parent with `--path`.
  `--only-docs --path` exports only queued documents inside those folders (a path written with a
  UID matches nothing there). `--verify` always checks the whole folder.
- **Retries** (`--phase1-retries`, default 3): a `takeout run` or `--path` download that exits
  with an error or cannot start is run again after 30 s, 2 min, then 5 min (5 min for any further
  retry); each re-run resumes. A "not logged in" message stops at once without retrying. Every
  run of the command is recorded in `exporter-manifest.json` (`phase1.attempts`). A failure that
  never goes away costs about 7.5 minutes with the default.

### Shared with you (`--include shared-with-me`)

Off by default. Lists `/shared-with-me` and every shared folder, asks, then downloads each item
with `filesystem download -f skip -d merge` into `<out>/shared-with-me/<name>/<name>` (no
automatic retries), checks sizes as for `--path`, and writes `<out>/shared-with-me/manifest.json`
with every item, its owner's e-mail and errors. The CLI finds a shared item by **name**: of two
items with the same name only one is downloaded, the others are listed as "manual download
needed". Shared Docs and Sheets are opened by ID in phase 2, which **shows you as present in the
document to its owner and other viewers**, as in the web app.

### Trash (`--include trash`)

Off by default. Lists the top level of `/trash` and `/photos-trash` into
`<out>/trash/inventory.json` and `<out>/photos-trash/inventory.json` (name, ID, type, media type,
sizes, trash time where the CLI prints them). Nothing is downloaded or restored: restoring would
change the account, and the CLI cannot download trashed items.

## Phase 2: Docs and Sheets

```sh
proton-drive-exporter --docs-formats docx,md --sheets-formats xlsx
proton-drive-exporter --only-docs --uid '<volumeId>~<linkId>'   # one document from the queue
```

- **Opening:** after "Export N Docs/Sheets through the web editor?", each document opens at
  `https://docs.proton.me/doc?type=doc|sheet&mode=open&volumeId=...&linkId=...`. The tool waits
  until the editor header shows (Proton renders it after decryption: the title dropdown for a
  Doc, the title field for a Sheet), then up to 20 s for the status "end-to-end encrypted"
  without a connecting or saving spinner; without that status it exports anyway, but a visible
  offline or sync-error status is a failed attempt.
- **Clicks:** Doc: title menu, **Download**, format. Sheet: the editor's own **File** menu,
  **Download**, format (English menu names; a submenu that opens only on hover is hovered once).
  Nothing else is clicked; no key is pressed; PDF is never chosen. A document behind a dialog
  ("is in trash" or any other) is skipped.
- **Pace and failures:** one tab, one document at a time, a random `--pace` pause between
  documents that needed the browser. A failed document is tried up to 3 times, 30 s and then
  2 min apart; after the third failure it is recorded as failed and the tool waits 5 minutes
  before the next one. After 3 failed documents in a row an interactive run asks whether to
  continue; a non-interactive run stops (exit code 1). A browser crash restarts the browser with
  the same profile and counts as one attempt; two restarts in a row without a working attempt stop
  phase 2 (`phase2.report.aborted`). Failed attempts and dialogs leave a screenshot in
  `<out>/_errors/<uid>.png` unless `--no-screenshots`.
- **Placement:** the file lands where the document lives in Drive,
  `<out>/<section>/<path>/<name>.<ext>`, never overwriting: a clash gets `-1`, `-2`. Names are
  made safe for any file system (the CLI's character rules, no leading or trailing spaces or dots,
  `_` before Windows device names, cut so that file and sidecar name fit in 255 bytes; a name
  differing only in case counts as taken). Each file gets `<file>.manifest.json` with node IDs,
  kind, format, size, SHA-256, export time, editor URL, tool version, Proton's
  `modificationTime` as `sourceModifiedAt` and a content fingerprint.
- **Resume and re-export:** a document is skipped without the browser when a sidecar for it and
  the format exists, its file still has the recorded size and SHA-256, and either the queue has no
  `modificationTime` for it or the sidecar's `sourceModifiedAt` is not older. Otherwise it is
  exported again beside the earlier file (next free suffix; counted as "re-exported (changed in
  Proton)"). If the new file has the same content fingerprint as the earlier one, it is deleted
  and the earlier sidecar takes the new time ("unchanged (content identical, time updated)"). The
  fingerprint ignores what the editor changes on every export: for zip formats (docx, xlsx, odt)
  the unpacked entries are compared without entry times, `docProps/core.xml`, `docProps/app.xml`
  and `meta.xml`, with relationship ids and image file names (random per Docs export) replaced
  by what they point to; other formats by SHA-256. `--only-docs` uses the queue and times of the last phase 1 or
  dry run. Sidecars from builds before 0.1.0 lack `sourceModifiedAt`: such a document is exported
  once more (and discarded again if unchanged).
- **Checkpoints:** `exporter-manifest.json` is rewritten after every document
  (`phase2.status` `in-progress`). Ctrl-C records `aborted` ("interrupted by the user") with the
  finished documents and exits with code 130. `--only-docs` continues from there.
- **Network:** the browser reaches only `proton.me` and its subdomains; every other page request
  and WebSocket is aborted, and service workers are blocked.

### Signing in, headed and headless

The tool never signs in for you. The browser keeps its own profile (mode 0700), by default
`~/.local/share/proton-drive-exporter/browser-profile` on Linux (`$XDG_DATA_HOME` is respected;
other systems use their data folder). When Proton shows a sign-in form, or the page stays on
`account.proton.me` for 20 s (a short pass through it while a document opens is normal), the tool
pauses: "Log in in the browser window, then press Enter". In the container the prompt names the
viewer instead, and `./pde` opens it in a tab ([container.md](container.md#the-viewer)).

The browser is headed by default, because you sign in yourself and headless Chromium identifies
itself as headless. Once the profile holds a session, `--headless` works; with `--headless` or
`--non-interactive` a needed sign-in stops phase 2 and asks you to run once interactively.
Leftover Chromium lock files from a killed run are removed before start, unless a browser still
running on this machine holds them.

`--logout-after` runs `proton-drive auth logout` (removes the CLI session) and deletes the
browser profile folder; the summary lists what was removed.

## Integrity

During a run only free checks happen; hashing is offline and on request.

- **What Proton knows:** for a regular file, the size and SHA-1 the uploading app declared
  (`activeRevision.claimedSize`, `activeRevision.claimedDigests.sha1`). They come from Proton, not
  from the CLI, so they check the download independently. Listings of `--path` and shared-with-me
  runs record them in the section manifest (`claimedSize`, `claimedSha1`, `revisionUid`). Docs and
  Sheets have neither; some apps declare no SHA-1.
- **During the run:** `--path` and shared-with-me downloads are size-checked (above). The CLI
  computes a SHA-1 itself but rejects a file only when Proton marked the digest verified
  (`sha1Verified`), which was false for every file seen so far.
- **`--verify`** (no network): files with a recorded SHA-1 are hashed (streamed) and compared;
  files with only a size are compared by size; the rest are checked for existence. Docs and
  Sheets are compared with the size and SHA-256 in their sidecar: this proves they did not change
  since export, not that they match Proton (the editor converts on export). A file that changed
  in Proton after export is counted, not compared. The summary gives ok / mismatch / missing per
  check (`--verbose` lists files); the exit code is 1 on any problem or when nothing could be
  checked.
- **`--fetch-digests`:** takeout records no size and no digest, so `--verify` alone checks
  takeout files for existence only. With `--fetch-digests` the tool first runs the preflight and
  asks `filesystem info` (read-only, one at a time, 0.2 s apart, one CLI process; about 0.7 s per
  file, 2 hours for 10 000 files) for each takeout file without a digest, and caches the answer in
  `<out>/<section>/manifest.json` (`claimedDigestsFetchedAt`). Device backups are looked up as
  `/devices/<device folder>/<id>`, photos as `/photos/<id>` (read from the CLI source, not yet
  tried on real data).
- **End of an export run:** `--verify-after` verifies without asking and adds `verify` to the JSON
  result. Otherwise an interactive run that exported something explains what is proven and asks
  "Verify the export now? ..." with a time estimate at 400 MiB/s (default No); with nothing to
  hash it only says how to check later. Non-interactive runs never ask.

## Output folder

| Path                                       | Written by                                                       |
| ------------------------------------------ | ---------------------------------------------------------------- |
| `<section>/...`                            | phase 1 (the official CLI): the files                            |
| `<section>/manifest.json`, `manifest.json` | takeout run manifests; merged by `--path`; digests cached here   |
| `<section>/.../<file>.manifest.json`       | takeout per-file manifests                                       |
| `<section>/.../<doc>.<ext>`                | phase 2 exports, next to the files                               |
| `<section>/.../<doc>.<ext>.manifest.json`  | phase 2 sidecars                                                 |
| `exporter-manifest.json`                   | phase 1 result, phase 2 queue and result, checkpoints            |
| `dry-run.json`                             | `--dry-run`; also a queue source for `--only-docs`               |
| `shared-with-me/manifest.json`             | `--include shared-with-me`                                       |
| `trash/inventory.json`, `photos-trash/...` | `--include trash`                                                |
| `report.md`                                | every export run that reached phase 1 or 2, and every `--verify` |
| `_errors/<uid>.png`                        | phase 2 error screenshots (mode 0600)                            |

`report.md` (mode 0600) is the receipt, rewritten each run: tool, CLI and SDK versions, scope;
phase 1 counts and every error or skipped file with its reason; every exported, skipped,
re-exported or failed Doc and Sheet; the verification if one ran; limitations (the editor's
conversion loses headers, footers, footnotes, page breaks and similar; trash is inventoried only;
duplicate shared names need a manual download); and how to continue.

## Non-interactive runs and exit codes

With `--non-interactive`, or when stdin is not a terminal, there are no prompts (every question
takes its default yes, the picker is skipped). The result is JSON on stdout; text goes to stderr,
with a progress line at most every 5 s (counts only, never names). The exit code is 1 when the
preflight fails, takeout reports errors, a `--path` is not found or not fully downloaded, a
shared item is not downloaded, a trash listing fails, a Doc or Sheet fails, or a verification
finds a problem; 130 after Ctrl-C.

## Large accounts: time and progress

A run can stop at any point; the next one resumes (the CLI skips files already on disk; phase 2
skips finished documents). Raise `--editor-timeout` and `--download-timeout` (for example to 600) for very large Docs or Sheets; a timeout is a failed attempt and retried.

- **Listing:** about 5 s to start the CLI, then about 1 s per folder (measured: 17 calls in 17 s
  through the shell, 97 s with one CLI start per call). Progress shows folders listed and pending,
  files, bytes, Docs and Sheets, elapsed time and an "at least" estimate.
- **Downloads:** every 2 s the size on disk of what is being downloaded is summed (`--path`: the
  listed files; takeout: everything below the section folders): "X of Y on disk (Z %)" with the
  throughput over 30 s and the time left (takeout shows bytes and throughput only, its total is
  unknown). Above 50 000 files the CLI's own progress text is shown instead.
- **Phase 2:** roughly 10 to 30 s per document plus the pause (not measured systematically), so
  1000 documents take an evening to a night; after two documents the time left is estimated.

## Data at rest

Exported files are plaintext: use an encrypted destination (LUKS, encrypted home, gocryptfs). The
browser profile holds your Proton web session (mode 0700); `--logout-after` deletes it. Error
screenshots can show document content. `--verbose` logs include document names, IDs and paths;
default logs do not.

Proton asks personal projects that call the Drive API to send an `x-pm-appversion` header. This
tool never calls the API itself; the official CLI and web app identify themselves as usual.
