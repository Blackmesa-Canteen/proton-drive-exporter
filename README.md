# proton-drive-exporter

A read-only, offline export of a whole Proton Drive account on Linux: regular files, device
backups, photos, and Proton Docs and Sheets as real office files (docx, xlsx and friends).

> **Status: pre-alpha.** Nothing is exported yet. The command line, configuration and safety
> rails are in place; the export itself is being built milestone by milestone (see `PLAN.md`).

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

Error screenshots, saved when a document fails to export, can show document content. They are
stored under `<out>/_errors/`; pass `--no-screenshots` to disable them.

`--verbose` logging includes document names, IDs and local paths. Default logging does not.

## Install

Not published yet. Requirements: Linux, Node.js 22 LTS or newer, and the official `proton-drive`
CLI. From a checkout:

```sh
corepack enable pnpm
pnpm install
pnpm build
```

## Usage

Placeholder until the first release. The command line is already defined:

```sh
pnpm dev --help
pnpm dev --out ~/Exports/proton --include my-files --include photos --dry-run
```

Main options: `--out <dir>`, `--include <section>` (repeatable: `my-files`, `devices`, `photos`,
`revisions`, `shared-with-me`, `trash`), `--docs-formats <list>`, `--sheets-formats <list>`,
`--pace <min>-<max>`, `--headless`, `--browser-channel <chromium|chrome|msedge>`,
`--logout-after`, `--ephemeral-profile`, `--dry-run`, `--non-interactive`.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities privately as described in
[SECURITY.md](SECURITY.md), not in public issues.

## Licence

[MIT](LICENSE)
