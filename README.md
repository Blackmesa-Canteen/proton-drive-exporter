# proton-drive-exporter

[![CI](https://img.shields.io/github/actions/workflow/status/Blackmesa-Canteen/proton-drive-exporter/ci.yml?branch=main&label=CI)](https://github.com/Blackmesa-Canteen/proton-drive-exporter/actions/workflows/ci.yml)
[![CodeQL](https://img.shields.io/github/actions/workflow/status/Blackmesa-Canteen/proton-drive-exporter/codeql.yml?branch=main&label=CodeQL)](https://github.com/Blackmesa-Canteen/proton-drive-exporter/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/Blackmesa-Canteen/proton-drive-exporter/badge)](https://scorecard.dev/viewer/?uri=github.com/Blackmesa-Canteen/proton-drive-exporter)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-blue)](LICENSE)
[![Node >= 22.12](https://img.shields.io/badge/node-%E2%89%A522.12-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](tsconfig.json)
[![Playwright](https://img.shields.io/badge/Playwright-Chromium-2EAD33?logo=playwright&logoColor=white)](https://playwright.dev/)
[![Container: ghcr.io](https://img.shields.io/badge/container-ghcr.io-2496ED?logo=podman&logoColor=white)](https://github.com/Blackmesa-Canteen/proton-drive-exporter/pkgs/container/proton-drive-exporter)
[![npm: not yet published](https://img.shields.io/badge/npm-not%20yet%20published-lightgrey?logo=npm)](CHANGELOG.md)

Export a whole Proton Drive account to your own disk: files, device backups, photos, and Proton
Docs and Sheets as office files (docx, xlsx and others). Files come through Proton's official
`proton-drive` CLI; Docs and Sheets, which that CLI skips, are downloaded one at a time through
the real Proton web editor, with the clicks you would make.

> **Status: pre-alpha.** Docs and Sheets export has run against real Proton only on a small test
> folder; the shared-with-me download is tested against mocks only. Not affiliated with Proton AG.

## Guarantees

- **Read-only toward your account.** Only allowlisted read-only CLI subcommands can run, and in
  the editor only the Download menu entries are clicked. Enforced in code and tests.
- **Never sees your password, tokens or cookies.** You sign in on Proton's own pages.
- **Talks only to Proton.** No telemetry; the browser aborts every page request outside `proton.me`.

## Install

**Container (recommended).** Needs [podman](https://podman.io/) or Docker. Download the wrapper
`pde` from a [release](https://github.com/Blackmesa-Canteen/proton-drive-exporter/releases), not
from a branch, and check it:

```sh
v=0.1.0   # the release you want
base="https://github.com/Blackmesa-Canteen/proton-drive-exporter/releases/download/v$v"
curl -fsSLO "$base/pde" && curl -fsSLO "$base/SHA256SUMS.txt"
grep '  pde$' SHA256SUMS.txt | sha256sum -c -   # macOS: ... | shasum -a 256 -c -
chmod +x pde
./pde --dry-run
```

Each `pde` runs the image of its own release, which bundles the official CLI and Chromium; to
update, download the newer release's `pde` the same way. Signature checks, volumes, building the
image: [docs/container.md](docs/container.md).

**Node.js 22.12 or newer** (from a checkout; not on npm yet). Install the official
[`proton-drive` CLI](https://proton.me/support/drive-cli) and run `proton-drive auth login` once;
the tool refuses a binary whose SHA-512 is not pinned in `cli-checksums.json`.

```sh
npm install -g pnpm@12 && pnpm install && pnpm build
pnpm exec playwright install chromium      # browser for Docs and Sheets
node dist/cli.js --help
```

## Usage

```sh
./pde --dry-run --max-depth 2       # count files, Docs and Sheets; downloads nothing
./pde --only-docs --limit 2         # first real test: two Docs/Sheets from that dry run
./pde                               # pick folders or sections, then export everything in them
./pde --path /my-files/Taxes        # only this Drive folder (repeatable)
./pde --verify                      # check the export on disk, offline
./pde --logout-after                # export, then remove the CLI session and browser profile
```

With Node, use `node dist/cli.js --out <dir>` instead of `./pde`. Every run leaves `report.md`
in the output folder: what was exported, skipped or failed, and how to continue. All options and
behaviours: [docs/usage.md](docs/usage.md).

## How it works

```mermaid
flowchart TB
  gh["GitHub release and ghcr.io<br/>one-time download of pde and image"]
  subgraph Host["Host"]
    term["Your terminal"]
    pde["scripts/pde<br/>host wrapper"]
    tab["Viewer tab in your browser"]
  end
  subgraph Container["Container: read-only root, no capabilities"]
    entry["pde-entrypoint<br/>gpg + pass session store<br/>in volume pde-session"]
    tool["proton-drive-exporter<br/>Node"]
    vnc["Xvfb + x11vnc + noVNC<br/>only when a browser is needed"]
    cli["official proton-drive CLI<br/>allowlisted read-only subcommands"]
    chrome["Playwright Chromium<br/>profile in volume pde-browser<br/>origin allowlist: proton.me<br/>click allowlist, no keyboard"]
  end
  subgraph Proton["Proton: the only peer at run time"]
    drive["Proton Drive"]
    editor["docs.proton.me editor<br/>Doc: title menu, Download<br/>Sheet: File, Download"]
  end
  subgraph Out["Output folder"]
    files["section/path/... files"]
    docs["docx, xlsx ... next to them<br/>+ .manifest.json sidecars"]
    meta["exporter-manifest.json<br/>section manifest.json<br/>dry-run.json, report.md, _errors/"]
  end
  gh -.-> pde
  term --> pde -->|"podman or docker run"| entry --> tool
  term -.->|"Node path: same tool, no wrapper"| tool
  entry -.->|"auth login if signed out"| cli
  tool -->|"listings: one shell session<br/>files: takeout run, filesystem download"| cli
  tool -->|"one document at a time"| chrome
  tab -->|"127.0.0.1:6080, one-time password"| vnc
  vnc --- chrome
  cli --> drive
  chrome --> editor
  drive ~~~ files
  cli --> files
  chrome -->|"download, saved with sidecar"| docs
  tool --> meta
  meta -.->|"--verify reads offline"| tool
  classDef guard stroke:#d33,stroke-width:3px
  class cli,chrome guard
```

Red borders mark where read-only is enforced: the tool refuses to spawn any CLI subcommand outside
its allowlist, and its browser code can only click or hover allowlisted menu entries, never send a
key. On the Node path there is no container: you install the CLI and Chromium yourself, and the
browser window opens on your desktop.

## Legal and fair use

Proton's [Terms of Service](https://proton.me/legal/terms) clause 2.10 forbids automated access
"in a manner that is distinguishable from the standard client behavior of human users", and
permits it "provided that the resulting traffic remains indistinguishable from the standard client
behavior of human users". This tool uses the official CLI and web editor, one document at a time
with a random 2-5 s pause. You are responsible for your use; export only what you are entitled to.

## Data at rest

Exported files are plaintext: export to an encrypted disk or folder (LUKS, gocryptfs). Error
screenshots in `<out>/_errors/` can show document content; `--no-screenshots` turns them off.

## Development and AI assistance

Written with AI coding assistants (Anthropic's Claude models) under human direction; the
maintainer reviews every change and is responsible for the code. Design history and verified
facts: [docs/history/](docs/history/), [docs/facts.md](docs/facts.md).

## Security, contributing, licence

Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md), not in public
issues. Contributions: [CONTRIBUTING.md](CONTRIBUTING.md), [AGENTS.md](AGENTS.md). Licence: [MIT](LICENSE).
