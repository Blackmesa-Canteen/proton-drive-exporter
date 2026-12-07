# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Project scaffold: TypeScript (strict, ESM), pnpm, ESLint, Prettier, Vitest.
- Command line with all planned flags, validated into an `ExportConfig`.
- Read-only allowlist for official `proton-drive` CLI commands and a shell-free spawn wrapper.
- Schemas for takeout manifests and Drive node entities.
- Terminal UI skeleton: welcome screen and preflight panel (placeholder data).
- Preflight: locate the official `proton-drive` binary, verify its SHA-512 against
  `cli-checksums.json` (refused unless pinned or `--allow-unverified-cli`), read
  `version --json`, and probe the login with `filesystem list /`.
- Phase 1: `takeout run` with one `--include` per section, progress relayed from the official
  CLI, run and section manifests validated, and a queue of the Docs and Sheets that takeout skips
  (kind resolved with `filesystem info`). Written to `exporter-manifest.json`.
- `--dry-run`: a single, sequential, paced walk of `/my-files` and the devices with
  `filesystem list`, counting files, folders, bytes, Docs and Sheets without downloading anything;
  optional `dry-run.json`.
- ESLint: `node:child_process` may only be imported by `src/protonCli/spawn.ts`.
- Phase 2: Docs and Sheets exported through the real Proton web editor with Playwright, one
  document at a time in a single tab. Only the document menu, Download and the chosen format
  entry are clicked (selectors in `src/docsExport/selectors.ts`); no keyboard input, never PDF.
  Kind detection from the Download menu for documents of unknown kind.
- Phase 2 files are placed at `<out>/<section>/<path>.<ext>` without ever overwriting (`-1`,
  `-2` suffixes), with a `<file>.manifest.json` sidecar (IDs, kind, format, size, SHA-256,
  editor URL, tool version). Re-runs skip exports whose sidecar and SHA-256 still match.
- Pacing and guards: random pause from `--pace`, 3 attempts per document with 30 s / 2 min
  backoff and a 5 min cool-down after a failed document, stop (or ask) after 3 failed documents
  in a row, skip with a screenshot when a dialog blocks the editor or the document is in the
  trash, pause for a manual login in a headed interactive run (never automated).
- Browser: persistent Playwright profile in the user data folder (mode 0700, via `env-paths`),
  `--ephemeral-profile`, `--browser-channel`, origin allowlist that blocks every request (and
  WebSocket) outside `proton.me`, service workers blocked, a clear message when the browser is
  not installed.
- `--only-docs` (phase 2 from an existing `exporter-manifest.json`) and `--skip-docs` (phase 1
  only). `--logout-after` runs `proton-drive auth logout` and deletes the browser profile.
- `exporter-manifest.json` records the phase 2 status and report (exported, skipped, failed,
  stopped early, blocked requests).
- Mock end-to-end tests (`pnpm test:e2e`) against a local copy of the Docs host UI test ids.
- ESLint forbids keyboard input, typing, script injection, cookie access and direct clicks in
  `src/docsExport/`.

### Changed

- `exporter-manifest.json`: `phase2.status` is now `pending`, `completed`,
  `completed-with-errors` or `aborted` (was `not-implemented`), and `phase2.report` was added.
