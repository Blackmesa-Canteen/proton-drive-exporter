# proton-drive-exporter

[![CI](https://img.shields.io/github/actions/workflow/status/Blackmesa-Canteen/proton-drive-exporter/ci.yml?branch=main&label=CI)](https://github.com/Blackmesa-Canteen/proton-drive-exporter/actions/workflows/ci.yml)
[![CodeQL](https://img.shields.io/github/actions/workflow/status/Blackmesa-Canteen/proton-drive-exporter/codeql.yml?branch=main&label=CodeQL)](https://github.com/Blackmesa-Canteen/proton-drive-exporter/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/Blackmesa-Canteen/proton-drive-exporter/badge)](https://scorecard.dev/viewer/?uri=github.com/Blackmesa-Canteen/proton-drive-exporter)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-blue)](LICENSE)
[![Node >= 22](https://img.shields.io/badge/node-%E2%89%A522-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](tsconfig.json)
[![Playwright](https://img.shields.io/badge/Playwright-Chromium-2EAD33?logo=playwright&logoColor=white)](https://playwright.dev/)
[![Container: ghcr.io](https://img.shields.io/badge/container-ghcr.io-2496ED?logo=podman&logoColor=white)](https://github.com/Blackmesa-Canteen/proton-drive-exporter/pkgs/container/proton-drive-exporter)
[![npm: not yet published](https://img.shields.io/badge/npm-not%20yet%20published-lightgrey?logo=npm)](CHANGELOG.md)

Export a whole Proton Drive account to your own disk: regular files, device backups, photos, and
Proton Docs and Sheets as real office files (docx, xlsx and friends). Files come through Proton's
official `proton-drive` CLI; Docs and Sheets, which that CLI skips, are downloaded through the
real Proton web editor, one document at a time, with the same clicks you would make.

> **Status: pre-alpha.** Phase 2 (Docs and Sheets) and the shared-with-me download are tested
> only against a local mock so far, not against real Proton. Not affiliated with Proton AG.

## Guarantees

- **Read-only toward your account.** Only read-only official CLI commands can run, and in the
  editor only the Download menu is clicked. Enforced in code and covered by tests.
- **Never sees your password, tokens or cookies.** You log in with Proton's own sign-in pages.
- **Talks only to Proton.** No telemetry; the browser blocks every page request outside `proton.me`.

## Install

**Container (recommended).** Install [podman](https://podman.io/) or Docker, then download the
wrapper script `pde` from a [release](https://github.com/Blackmesa-Canteen/proton-drive-exporter/releases)
(never from a branch, which can change under you) and check it against the release's checksums:

```sh
v=0.1.0   # the release you want
base="https://github.com/Blackmesa-Canteen/proton-drive-exporter/releases/download/v$v"
curl -fsSLO "$base/pde" && curl -fsSLO "$base/SHA256SUMS.txt"
grep '  pde$' SHA256SUMS.txt | sha256sum -c -   # macOS: ... | shasum -a 256 -c -
chmod +x pde
./pde --dry-run
```

Each `pde` runs the container image of its own release
(`ghcr.io/blackmesa-canteen/proton-drive-exporter:<version>`); `PDE_IMAGE` overrides that. With
the GitHub CLI, `gh attestation verify pde --repo Blackmesa-Canteen/proton-drive-exporter` also
proves the file was built by this repository's release workflow. The image includes the official
CLI and the browser. Details, image signature check and building the image yourself:
[docs/container.md](docs/container.md).

**Node.js 22 or newer** (not on npm yet; from a checkout). Install the official
[`proton-drive` CLI](https://proton.me/support/drive-cli) yourself and run `proton-drive auth login`
once; the tool refuses a binary whose checksum is not pinned in `cli-checksums.json`.

```sh
npm install -g pnpm@12 && pnpm install && pnpm build
pnpm exec playwright install chromium      # browser for Docs and Sheets
node dist/cli.js --help                    # later: npx proton-drive-exporter
```

## Usage

Shown with `./pde`; with Node, use `node dist/cli.js --out <dir>` instead.

```sh
./pde --dry-run --max-depth 2       # count files, Docs and Sheets; downloads nothing
./pde --only-docs --limit 2         # first real test: export two Docs/Sheets from that dry run
./pde                               # pick folders or sections, then export files and Docs/Sheets
./pde --path /my-files/Taxes        # only this Drive folder (repeatable), files and Docs/Sheets
./pde --verify                      # check the export on disk, offline
./pde --logout-after                # export, then remove the CLI session and browser profile
```

The container signs the official CLI in when needed: it prints Proton's sign-in URL for you to
open in your own browser. Without `--path` or `--include`, an interactive run lists your top-level
folders and devices and lets you tick what to export. Every run leaves a receipt, `report.md`, in
the output folder: what was exported, skipped or failed and why, and how to continue. Every flag and behaviour: [docs/usage.md](docs/usage.md).

`--verify` checks the export offline: downloaded files against the SHA-1 their uploader declared
to Proton where it is recorded (`--fetch-digests` fetches it for takeout files), Docs and Sheets
against the checksum taken when they were saved ([Integrity](docs/usage.md#integrity)).

## Headed vs headless

The browser runs headed by default, because logging in to the web editor (including two-factor)
is done by you, in that window; in the container you watch it at http://127.0.0.1:6080.
Once you are logged in, `--headless` works for later runs. In the container the browser and its
saved login stay on this machine (the viewer is local-only, with a one-time password); see
[docs/container.md](docs/container.md#the-viewer).

## Legal and fair use

Proton's [Terms of Service](https://proton.me/legal/terms) clause 2.10 forbids automated access
"in a manner that is distinguishable from the standard client behavior of human users", and permits
it "provided that the resulting traffic remains indistinguishable from the standard client behavior
of human users". This tool uses the official CLI and the official web editor, one document at a
time with a random 2-5 s pause, and leaves login and security to Proton. You are responsible for
your use; export only accounts and documents you are entitled to.

## Data at rest

Exported files are plaintext: export to an encrypted disk or folder (LUKS, gocryptfs). Error
screenshots in `<out>/_errors/` can show document content; `--no-screenshots` turns them off.

## Development and AI assistance

This project is written with the help of AI coding assistants (Anthropic's Claude models) under
human direction; every change is reviewed by the maintainer, who is responsible for the code.
Research, plan and hand-off brief are in `docs/history/INVESTIGATION.md`, `docs/history/PLAN.md` and `docs/facts.md`.

## Security and contributing

Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md), not in public issues.
Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

[MIT](LICENSE)
