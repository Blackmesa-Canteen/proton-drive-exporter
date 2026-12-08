# Usage in detail

The README has the short version. This page lists every flag and what the tool does in each phase.
With the container, replace `proton-drive-exporter` by `./pde` (see [container.md](container.md));
from a checkout, by `pnpm dev`.

## How it works

- **Files, device backups and photos** are downloaded by Proton's official
  [`proton-drive` CLI](https://proton.me/support/drive-cli) (`takeout run`), which this tool runs
  as a subprocess after checking the binary against a pinned SHA-512 checksum.
- **Proton Docs and Sheets** are skipped by the official CLI. This tool opens each one in the real
  Proton web editor in a browser window (Playwright) and clicks the editor's own _Download_ menu,
  one document at a time.
- A manifest records what was exported, skipped or failed.

Only an allowlist of read-only official CLI commands can be run (enforced in code, covered by
tests). In the browser the tool only clicks the Download menu entries: it never types into a
document, never presses a key and never uses the PDF entry. It never calls Proton's HTTP API
itself, never sends telemetry, and never runs several documents in parallel or retries in a tight
loop.

## Preflight

Log in to the official CLI first: `proton-drive auth login` (the container does this for you when
needed). Every run starts with a preflight: it locates `proton-drive` (`--cli-path`, `PATH`,
`~/.local/bin`), refuses a binary whose SHA-512 is not pinned in `cli-checksums.json` (override:
`--allow-unverified-cli`), reads `proton-drive version --json` and checks the login with
`filesystem list /`.

## Dry run (`--dry-run`)

```sh
proton-drive-exporter --out ~/Exports/proton --dry-run
```

- Walks `/my-files`, every device and (with `--include shared-with-me`) the items shared with you
  with `filesystem list`, one folder at a time with a short pause, and prints counts of files,
  folders, bytes, Docs and Sheets (`--verbose` adds the paths of the Docs and Sheets). It also
  writes `<out>/dry-run.json` when the output folder can be created. Photos, revisions and the
  trash are not counted.
- **One folder at a time, on purpose:** every folder costs one `filesystem list` call of the
  official CLI, strictly one after another with a 0.2 s pause. The tool keeps one CLI process open
  for these calls (the CLI's own shell mode), so after a start of about 5 s each folder takes
  about 1 s: a Drive with 500 folders takes about 10 minutes. If the shell mode does not work,
  the tool says so once and starts the CLI per folder instead (about 5 s per folder, 40 minutes
  for 500 folders). The progress line shows folders listed, folders found but not listed yet,
  files and bytes so far, Docs and Sheets found, the elapsed time and an estimate of the time
  left (see [Progress and estimates](#progress-and-estimates)). `--max-depth <n>` stops
  descending below depth `n` (the section or device root is depth 0) and reports how many folders
  it did not list.
- The summary also says for how many files Proton holds the SHA-1 that the uploading app
  declared; `--verify` compares it after an export (see [Integrity](#integrity)).

## Continuing an export

When the output folder already holds `exporter-manifest.json` from an earlier run, every run
(except `--verify` and `--dry-run`) starts with a short **Previous run** panel, before the
preflight and before anything is downloaded or a browser opens: when that run finished, its scope
or sections, the phase 1 status and counts (files, Docs/Sheets queued, skipped, errors), the
phase 2 result (exported, skipped, failed, not attempted) and how many Docs and Sheets remain.
Then it asks "Continue this export?" (default Yes). No stops without changing anything; for a
separate export, choose another `--out`. A non-interactive run prints one line on stderr instead
and continues.

## Choosing what to export (interactive picker)

An interactive run without `--path` and without `--include` asks what to export, after the
preflight. It lists the top level of `/my-files` and `/devices` (one read-only `filesystem list`
each, through the CLI shell) and shows a multi-select with:

- "Everything in My files" (takeout `my-files`), followed by each top-level folder of My files;
- "Devices (all)" (takeout `devices`), followed by each device;
- "Photos (takeout)", "Shared with me" and "Trash inventory" (listed only, nothing downloaded).

Only names are shown (sizes would cost one call per folder). Ticking whole sections runs them as
with `--include`; ticking single folders or devices runs them as repeated `--path` (plus
`--include trash` when "Trash inventory" is ticked). A folder inside a ticked whole section is
covered by it. Single folders cannot be combined with another whole section in one run, because a
`--path` run downloads only the given folders; the picker says so and asks again. The defaults
(My files, Devices, Photos) are preselected, or the folders of the previous run in this output
folder. The equivalent command line at the end reflects the choice. Folders whose name cannot be
used in a CLI path (unreadable, or a name that looks like a node UID) are not offered one by one;
the whole sections still include them. If `/my-files` cannot be listed, the run goes on with the
defaults and says so. Non-interactive runs never show the picker.

## Phase 1: files, device backups, photos

- Without `--dry-run`, the tool asks for confirmation, runs `proton-drive takeout run` for the
  selected sections (`my-files`, `devices`, `photos`, `revisions`), reads the takeout manifests,
  and writes `<out>/exporter-manifest.json` with a phase 1 summary and the queue of Docs and
  Sheets that takeout skipped. Then phase 2 exports that queue.
- With `--non-interactive` (or when stdin is not a terminal) there are no prompts; the result is
  printed as JSON on stdout and human-readable text goes to stderr, including a progress line at
  most every 5 seconds (counts only, never names). The exit code is 1 when preflight fails,
  takeout reported errors, a `--path` was not found or not fully downloaded, a shared item could
  not be downloaded, a trash listing failed, or a Doc or Sheet failed to export.
- A `takeout run` that fails (non-zero exit or a crash, usually the network) is run again
  automatically; see [Large accounts and unstable networks](#large-accounts-and-unstable-networks).
- An interactive run ends by printing the equivalent `--non-interactive` command line.

## Only some folders (`--path`)

```sh
proton-drive-exporter --out ~/Exports/proton --path /my-files/Taxes --path '/devices/Laptop/Work'
```

- `--path <remote>` (repeatable) limits the whole run to the given Drive folders (or single files):
  an absolute path below `/my-files`, `/devices/<device>` or `/shared-with-me/<item>`, as the
  official CLI writes it. A `/` inside a name is written `\/`; a node UID may replace a folder name
  below the section root. `.` and `..` are refused, trailing slashes are dropped, and a path inside
  another given path is dropped too.
- Phase 1 then does not run `takeout run` (it has no path option). For each path the tool resolves
  it with `filesystem info` and lists its folders one at a time (the same pace as the dry run;
  nothing is downloaded yet). The phase 1 panel then shows how many files and how many bytes will
  be downloaded, and asks. After the confirmation it downloads each path with `proton-drive filesystem download -f skip -d merge` into the folder a full
  export would use: `/my-files/Taxes` lands in `<out>/my-files/Taxes/`,
  `/devices/Laptop/Work` in `<out>/devices/Laptop/Work/`, a shared item in
  `<out>/shared-with-me/<name>/<name>/`. Docs and Sheets inside go to phase 2 and land next to
  them. A Doc or Sheet given directly goes straight to phase 2.
- Right after the download, every downloaded file's size on disk is compared with the size the
  uploading app declared to Proton (one `stat` per file, nothing is read). A different size or a
  missing file is a phase 1 error in the section manifest and the summary (exit code 1). The
  listing also records each file's declared SHA-1 in the section manifest for `--verify`.
- `<out>/<section>/manifest.json` is merged, not replaced: entries are keyed by ID, entries from
  a full takeout or an earlier `--path` run are kept, and `scope` lists every path merged so far.
  So you can run `--path` again (only missing files are fetched) or add more folders later, and
  `--verify` checks them. `exporter-manifest.json` records the paths of the run in `scope`; its
  phase 2 queue holds the Docs and Sheets of this run's paths only.
- `--include` is ignored with `--path` (a warning names what was ignored), except `trash`: the
  trash inventory still runs. Items shared with you are exported only through a
  `/shared-with-me/...` path.
- `--dry-run --path` lists only those folders; `--max-depth` counts from each path (the path itself
  is depth 0). `--skip-docs`, `--limit` and `--uid` work as usual. `--only-docs --path` exports
  only the queued Docs and Sheets inside the given folders (a path that uses a UID instead of a
  name cannot be matched without the CLI and selects nothing). `--verify` always checks the whole
  output folder.
- The CLI would read `*`, `?`, `[` or `{` in the local folder as a pattern, so a path whose local
  parent folder (or `--out`) contains one of them is not downloaded; give its parent with `--path`
  instead.

## Phase 2: Docs and Sheets

```sh
proton-drive-exporter --out ~/Exports/proton --docs-formats docx,md --sheets-formats xlsx
proton-drive-exporter --out ~/Exports/proton --skip-docs   # files only
proton-drive-exporter --out ~/Exports/proton --only-docs   # Docs and Sheets only, later
```

- After phase 1 the tool asks "Export N Docs/Sheets through the web editor?" and then opens a
  browser window (in the container that window lives in the viewer, which opens in a tab only when
  you need to sign in; see [container.md](container.md#the-viewer)). Each document is opened in the real Proton editor
  (`https://docs.proton.me/doc?type=doc|sheet&mode=open&volumeId=...&linkId=...`), and the tool
  clicks the document title menu, **Download**, and the chosen format. Sheets are exported through
  the spreadsheet editor's own **File** menu (**File**, **Download**, then the format). It clicks
  only once the editor header is shown (Proton renders it after the document is decrypted) and the status area
  says the document is end-to-end encrypted and in sync; an offline or sync-error state counts as a
  failed attempt.
- One tab, one document at a time, a random pause between documents (`--pace`, default 2-5 s,
  never less than 1 s). A failed document is tried up to 3 times, waiting 30 s and then 2 minutes;
  after the third failure it is recorded as failed and the tool waits 5 minutes before the next
  one. After 3 failed documents in a row the tool stops: interactively it asks you to look at the
  browser window first; with `--non-interactive` it exits with code 1.
- Files land next to where the document lives in your Drive: `<out>/<section>/<path>/<name>.<ext>`.
  An existing file is never overwritten; a clash gets `-1`, `-2` before the extension. Each export
  gets `<file>.manifest.json` with the node IDs, kind, format, size, SHA-256, export time, editor
  URL and tool version.
- Re-running is safe: a document whose `.manifest.json` exists and whose file still has the
  recorded SHA-256 is skipped without opening the browser.
- A Doc or Sheet that changed in Proton after it was exported is exported again. The queue
  carries each document's `modificationTime` (from the listing; after a full takeout from the
  `filesystem info` call that also tells Docs and Sheets apart), and the sidecar records it as
  `sourceModifiedAt` at export time. A document is skipped only when its file still matches the
  SHA-256 and either the queue has no time for it, or the sidecar's `sourceModifiedAt` is not
  older than the queue's time. Otherwise it is exported again: the earlier file and its sidecar
  stay, the new one gets the next free suffix (`-1`, `-2`), and the summary counts it as
  "re-exported (changed in Proton)". A changed time only triggers the export: when the new file has
  the same content as the earlier one, compared while ignoring the export timestamps the editor
  writes into every file (zip entry times, `docProps/core.xml`, `docProps/app.xml`), the new copy
  is deleted at once (opening a Doc in the editor may move Proton's time), the earlier sidecar
  takes the new time, and the summary counts it as "unchanged (content identical, time updated)",
  so no duplicates accumulate. `--only-docs` uses the queue (and its times) from the last phase 1
  or dry run, so run phase 1 again to notice later changes. Sidecars written by development builds
  before 0.1.0 have no `sourceModifiedAt`: such a document is exported once more when its time is
  known (and discarded again if the content is the same).
- `exporter-manifest.json` is rewritten after every document (`phase2.status` `in-progress`), so it
  always lists what is finished. Ctrl-C stops phase 2, records `aborted` ("interrupted by the
  user") with the documents finished so far, and exits with code 130.
- A document that opens behind a dialog (for example "is in trash") is skipped and a screenshot is
  saved under `<out>/_errors/` (unless `--no-screenshots`).
- `--only-docs` skips preflight and phase 1 and reads the queue from `<out>/exporter-manifest.json`,
  or, when there is none yet, from the Docs and Sheets found by a dry run in `<out>/dry-run.json`.
  `--skip-docs` stops after phase 1, without a browser.
- The browser only reaches `proton.me` and its subdomains; every other request is blocked.

### A first small test

```sh
# 1. A quick look without downloads, two folder levels deep:
proton-drive-exporter --out ~/Exports/proton --dry-run --max-depth 2
# 2. Export just the first two queued Docs or Sheets from that dry run:
proton-drive-exporter --out ~/Exports/proton --only-docs --limit 2
# ... or one particular document by its uid (from dry-run.json or exporter-manifest.json):
proton-drive-exporter --out ~/Exports/proton --only-docs --uid '<volumeId>~<linkId>'
```

`--limit <n>` exports only the first `n` queued documents and `--uid <uid>` (repeatable) only the
given ones; the rest stay queued for a later run, and finished documents are skipped then.

### Logging in to the web editor, headed and headless

The tool never logs in for you and never sees your password. The browser keeps its own profile,
by default `~/.local/share/proton-drive-exporter/browser-profile` on Linux (`$XDG_DATA_HOME` is
respected; other systems use their usual data folder), with mode 0700. If Proton shows its login
page, the tool pauses with "Log in in the browser window, then press Enter": log in (including
two-factor) in that window yourself, then press Enter. Proton's apps briefly pass through
`account.proton.me` on their own (a spinner, no form) when a document opens; that is not a login,
and the tool only asks when a sign-in form shows or the page stays there for 20 s.

The browser runs headed (a real window) by default, because that login must be done by you and
because headless Chromium identifies itself as headless. Once the profile holds a session,
`--headless` works for later runs; with `--headless` or `--non-interactive` a needed login stops
the run and tells you to run once interactively first. `--ephemeral-profile` uses a temporary
profile instead (deleted at the end, so you log in every run). `--browser-channel chrome|msedge`
drives an installed Chrome or Edge instead of Playwright's Chromium.

In the container (`./pde`) the browser window is inside the container. Nothing pops up on your
desktop unless Proton asks you to sign in: then a viewer tab opens by itself and the tool asks
"Sign in in the tab that just opened (... if it did not), then press Enter". The viewer address is
in the phase 2 panel if you want to watch the export at any time.

A run that was killed hard can leave Chromium's lock files (`SingletonLock`, `SingletonCookie`,
`SingletonSocket`) in the profile. The tool removes them before it starts the browser (this tool
is the only user of its profile), except a lock held by a browser that is still running on this
machine; then it says the profile is in use.

### Logging out (`--logout-after`)

Runs `proton-drive auth logout` at the end (removes the official CLI's session) and deletes the
browser profile folder above (removes the Proton web session, cookies and cache of that profile).
The summary prints what was removed.

## Items shared with you (`--include shared-with-me`)

Off by default. The tool lists `/shared-with-me` and every shared folder with the official CLI,
then downloads each shared item with `proton-drive filesystem download -f skip -d merge` into
`<out>/shared-with-me/<name>/` (existing files are skipped, folders merged, so a re-run only
fetches what is missing). Shared Docs and Sheets go to phase 2 like your own.
`<out>/shared-with-me/manifest.json` lists every item, the Docs and Sheets, errors, and the owner
(e-mail) of each shared item.

- After the download, the size of every downloaded file is checked against the size declared to
  Proton, as for `--path`, and the declared SHA-1 is recorded in the manifest for `--verify`.
- The official CLI finds a shared item by its **name**. If two items shared with you have the same
  name, only the one the CLI resolves is downloaded; the others are listed as "manual download
  needed" with their IDs in the manifest. A shared Doc or Sheet is not affected (phase 2 opens it
  by its ID).
- **Opening a shared Doc or Sheet in phase 2 shows you as present in the document to its owner
  and other viewers**, exactly as when you open it in the web app.

## Trash inventory (`--include trash`)

Off by default. Lists the top level of `/trash` and `/photos-trash` and writes
`<out>/trash/inventory.json` and `<out>/photos-trash/inventory.json` with each item's name, ID,
type, media type, sizes and trash time where the CLI prints them. **Nothing in the trash is
downloaded or restored**: restoring would change your account, and downloading trashed items is
not possible with the official CLI.

## Integrity

Verification never slows the export down. During a run only free checks happen; hashing every byte
is done offline, when you ask for it.

**What Proton knows about each file.** For a regular file, Proton keeps what the app that uploaded
it declared about the content: the size (`activeRevision.claimedSize`) and the SHA-1
(`activeRevision.claimedDigests.sha1`). These values come from Proton, not from the official CLI,
so comparing them with the file on disk checks the download independently of the CLI. The listing
of a `--path` or shared-with-me run (and `--fetch-digests`, below) records them in the section
manifest (`claimedSize`, `claimedSha1`, and `revisionUid` for the version they belong to). A file
uploaded by an app that declared no SHA-1 has none; Proton Docs and Sheets have neither.

**During the run (free):**

- `--path` and shared-with-me: right after each download, one `stat` per file against the
  declared size. Mismatches and missing files are listed as phase 1 errors in the section manifest
  and the summary.
- The official CLI itself computes a SHA-1 after each download, but it only refuses the file when
  Proton has verified the declared digest (`sha1Verified`), which was `false` for every file of
  the test folder looked at so far. Otherwise a mismatch is not reported, which is why the offline
  check below exists.

**`--verify` (offline, on demand):**

```sh
proton-drive-exporter --out ~/Exports/proton --verify
```

- Files (phase 1) with a recorded SHA-1: the file is hashed (streamed, never read into memory at
  once) and compared. A match proves that the bytes on disk are the bytes the uploading app
  declared to Proton. Files with only a recorded size are compared by size; the rest are checked
  for existence.
- Docs and Sheets (phase 2): each export is compared with the size and SHA-256 in its
  `.manifest.json`, recorded when it was downloaded. This proves the file has not changed since;
  it cannot be compared with the original in Proton, because the editor converts the document
  when it exports it.
- The summary prints ok / mismatch / missing counts for each kind of check (`--verbose` lists the
  affected files), and the exit code is 1 on any problem, including an empty folder.
- A file that changed in Proton after it was exported is not compared (its recorded digest belongs
  to the newer version); the summary counts them. Export it again to update it. `--path` downloads
  skip existing files, so delete the old local copy first.

**Takeout files and `--fetch-digests`.** `takeout run` records no size and no digest (checked in
the official CLI source, tag `cli/v0.9.0`: neither the per-file `<name>.manifest.json` nor the
section manifest has one). Without help, `--verify` checks takeout files for existence only and
says how many could get a full check. `--verify --fetch-digests` first asks the official CLI for
the declared digest of each takeout file on disk that has none: one read-only
`filesystem info` per file, one at a time with a 0.2 s pause, through one CLI process (about
0.7 s per file, so about 2 hours for 10 000 files). The answers are cached in
`<out>/<section>/manifest.json` (`claimedDigestsFetchedAt` marks a file as asked), so the next
`--verify` needs no CLI for them. It runs the usual preflight first (checksum, login). Device
backups are looked up as `/devices/<device folder>/<id>` and photos as `/photos/<id>`; these two
are read from the CLI source and not yet tried against real data.

**At the end of an export run:**

- `--verify-after` runs the same verification at the end of the run (with `--fetch-digests` if
  given) and adds its report to the JSON on stdout as `verify`.
- Otherwise, an interactive run that downloaded or exported something explains in two lines what
  is and is not proven and asks: "Verify the export now? It hashes every downloaded file (N files,
  about X MiB) and takes roughly Y seconds on an SSD; you can also run it later with --verify."
  The default answer is No. The estimate assumes 400 MiB/s. When nothing could be hashed (a
  takeout without fetched digests and no Docs or Sheets), it only says how to check later.
  Non-interactive runs never ask.

## The receipt (`report.md`)

Every run that did phase 1 or phase 2, and every `--verify`, writes a human-readable receipt to
`<out>/report.md` (mode 0600) and says where it is. It is rendered from the manifests:

- the run: date, tool version, official CLI and SDK versions, scope or sections;
- files: phase 1 status and counts per section, and every error and every file the official CLI
  skipped, with its path and reason (your own data, next to the files themselves);
- Docs and Sheets: every exported file with its format, every skipped one with the reason, every
  failed one with the error, the ones re-exported because they changed in Proton, and how many
  were not attempted;
- the verification of this run, if one ran, with the two lines on what it proves and why Docs
  and Sheets can only be compared with the checksum taken when they were saved;
- limitations: Docs and Sheets are exported as the editor converts them (headers and footers,
  footnotes, page breaks and similar are not preserved by Proton Docs); the trash is inventoried,
  not downloaded; items shared with you whose names repeat need a manual download;
- how to continue: the same command again, `--verify`, `--only-docs`, `--logout-after`.

It is rewritten by each run, so it describes the latest one (a later export run without a
verification has no verification section).

## Large accounts and unstable networks

An export of a large Drive can take many hours. Everything is built so that a run can stop at any
point and the next run picks up where it ended.

**What resumes, and how**

- Files (phase 1): the official CLI skips files that are already in the output folder, both in
  `takeout run` and in `filesystem download -f skip -d merge` (`--path`, shared items). Running
  the same command again only fetches what is missing.
- Docs and Sheets (phase 2): each export has a `<file>.manifest.json` sidecar with its SHA-256. A
  later run skips a document whose sidecar exists and whose file still matches, without opening
  the browser; a changed or missing file is exported again, and so is a document that changed in
  Proton since its export ([Phase 2](#phase-2-docs-and-sheets)).
- Checkpoints: `exporter-manifest.json` is written after phase 1 and rewritten after every
  document in phase 2 (`phase2.status` `in-progress`), so after a crash or Ctrl-C it lists what
  is finished. `--only-docs` continues phase 2 from it without running phase 1 again.

**Automatic retries in phase 1 (`--phase1-retries <n>`, default 3)**

When `takeout run` or a `filesystem download` of a `--path` exits with an error or cannot be
started, the tool says why and runs the same command again after 30 s, then 2 minutes, then 5
minutes (5 minutes for any further retry), up to `n` times. Network problems and timeouts are the
usual cause, and each re-run resumes. If the CLI's output says it is not logged in, the tool stops
at once and tells you to run `proton-drive auth login`; it does not retry. Every run of these
commands is recorded with its exit code and times in `exporter-manifest.json`
(`phase1.attempts`). `--phase1-retries 0` turns retries off. A command that keeps failing for a
reason that does not go away (for example one file the CLI cannot download) costs about 7.5
minutes of waiting with the default before the run goes on and reports the errors.

**Phase 2: browser crashes and slow documents**

- If the browser closes or crashes during a document ("Target page, context or browser has been
  closed", "browser has disconnected"), the tool restarts it with the same profile (no new login)
  and continues with the same document; that counts as one of its 3 attempts. After two restarts
  in a row without a working attempt in between, phase 2 stops with a clear reason
  (`phase2.report.aborted`); run again with `--only-docs` later. `phase2.report.browserRelaunches`
  counts the restarts.
- `--editor-timeout <seconds>` (default 120, minimum 30, maximum 3600) is how long a document may
  take to open and decrypt in the editor; `--download-timeout <seconds>` (same limits) is how long
  the editor may take to produce the file after the format was chosen. Raise both for very large
  documents (long Docs with many images, big Sheets), for example `--editor-timeout 600
--download-timeout 600`; a timeout counts as a failed attempt and is retried as usual.
- File names are adjusted for any file system: the official CLI's rules (`/`, `\`, `<>:"|?*` and
  control characters become `_`), no leading or trailing spaces or dots, a `_` before Windows
  device names (CON, NUL, COM1 ...), no doubled extension (`Report.docx` stays `Report.docx`), and
  names cut between characters so that the file and its `.manifest.json` fit in 255 bytes; a name
  that differs only in letter case from an existing file counts as taken (`-1`).

**How long it takes (estimates)**

- Listing (dry run, `--path`, shared items, kind checks): about 5 s to start the CLI, then about
  1 s per folder (measured: 17 calls on a 16-folder test folder in 17 s, against 97 s with one
  CLI start per call).
- Phase 1 downloads: limited by your connection and Proton; see the progress line below.
- Phase 2: each document is opened in the editor and downloaded, plus the `--pace` pause (2-5 s by
  default). Not measured systematically; plan for roughly 10 to 30 s per document, more for very
  large ones. 1000 Docs and Sheets are therefore an evening to a night.

## Progress and estimates

Every estimate comes from data the tool already has; no extra CLI calls are made for it. Progress
lines contain counts, sizes and times only, never names, IDs or paths.

- **Listing** (dry run, `--path`, shared-with-me): folders listed, folders found but not listed
  yet, files and bytes so far, Docs and Sheets found, elapsed time, and the time left as pending
  folders × the average time per listed folder. Both are written "at least": the pending folders'
  own subfolders are not known until they are listed.
- **Downloads** (`takeout run`, `--path`): every 2 s the tool adds up the size of the files in the
  folders being downloaded into and shows "X of Y on disk (Z %)", the throughput over the last
  30 s and the time left. For takeout the total is unknown, so only the bytes so far and the
  throughput are shown. Files that were already there count as on disk. Above 50 000 files the
  measurement is given up and the CLI's own progress text is shown instead.
- **Phase 2**: after two documents, the time left as the average time per finished document ×
  the documents left.
- Non-interactive runs print the same numbers in the progress line on stderr, at most every 5 s.

## Data at rest

- Exported files are plaintext. Export to an encrypted destination (LUKS, an encrypted home
  directory, gocryptfs) and delete exports you no longer need.
- Error screenshots can show document content. They are stored under `<out>/_errors/` (mode
  0600); `--no-screenshots` disables them.
- The browser profile holds your Proton web session (mode 0700); `--logout-after` deletes it.
- `--verbose` logging includes document names, IDs and local paths. Default logging does not.

## Proton's SDK guidelines

Proton asks personal projects that call the Drive API to identify themselves with an
`x-pm-appversion` header. This tool does not call the API itself, so it sends no such header; the
official CLI and web app identify themselves as usual.

## All options

| Option                                         | Meaning                                                                                                        |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `--out <dir>`                                  | output folder (default `./proton-drive-export`; `/data/export` in the container)                               |
| `--include <section>`                          | repeatable: `my-files`, `devices`, `photos`, `revisions`, `shared-with-me`, `trash` (default the first three)  |
| `--path <remote>`                              | repeatable: only these Drive folders, e.g. `/my-files/Taxes`; `--include` then ignored except `trash`          |
| `--docs-formats <list>`                        | Docs formats: `docx`, `odt`, `html`, `txt`, `md` (default `docx`)                                              |
| `--sheets-formats <list>`                      | Sheets formats: `xlsx`, `csv`, `tsv` (default `xlsx`)                                                          |
| `--pace <min>-<max>`                           | random pause between documents in seconds, minimum 1 (default `2-5`)                                           |
| `--headless`                                   | no browser window (needs a profile that is already logged in)                                                  |
| `--browser-channel <chromium\|chrome\|msedge>` | browser to drive (default Playwright's Chromium)                                                               |
| `--logout-after`                               | `proton-drive auth logout` and delete the browser profile at the end                                           |
| `--ephemeral-profile`                          | temporary browser profile, deleted at the end                                                                  |
| `--dry-run`                                    | count files, Docs and Sheets without downloading or opening a browser                                          |
| `--max-depth <n>`                              | dry run: stop descending below depth `n`                                                                       |
| `--only-docs`                                  | phase 2 only, from `exporter-manifest.json` or `dry-run.json`                                                  |
| `--limit <n>`                                  | phase 2: only the first `n` queued documents                                                                   |
| `--uid <uid>`                                  | phase 2: only this document, repeatable                                                                        |
| `--skip-docs`                                  | phase 1 only, no browser                                                                                       |
| `--phase1-retries <n>`                         | re-run a failed takeout or folder download up to `n` times, after 30 s, 2 min, 5 min (default 3, 0 = off)      |
| `--editor-timeout <seconds>`                   | phase 2: time a document may take to open in the editor (default 120, minimum 30)                              |
| `--download-timeout <seconds>`                 | phase 2: time the editor may take to produce the download (default 120, minimum 30)                            |
| `--verify`                                     | check an existing export on disk, no network (see [Integrity](#integrity))                                     |
| `--verify-after`                               | run the same check at the end of an export run, without asking                                                 |
| `--fetch-digests`                              | with `--verify`/`--verify-after`: fetch the declared SHA-1 of takeout files first (read-only, ~0.7 s per file) |
| `--non-interactive`                            | never prompt; JSON result on stdout                                                                            |
| `--cli-path <path>`                            | path to the official `proton-drive` binary                                                                     |
| `--allow-unverified-cli`                       | run a `proton-drive` binary whose checksum is not pinned                                                       |
| `--no-screenshots`                             | no error screenshots                                                                                           |
| `--verbose`                                    | debug logging (includes document names, IDs and local paths)                                                   |
