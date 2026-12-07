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
