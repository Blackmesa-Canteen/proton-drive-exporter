# Roadmap

Decisions by the maintainer on 2026-12-08. Items are small and concrete on purpose.

## Before v0.1.0

(The two items first planned for v0.2 were pulled into the release on 2026-12-08.)

- Done (2026-12-08): re-export a Doc or Sheet when it changed in Proton after the last export: record the node's
  `modificationTime` in the sidecar at export time; on resume, export again when Proton's time
  is newer (the previous file is kept with a collision suffix, never overwritten).
- Done (2026-12-08): resume summary at start: when the output folder already holds `exporter-manifest.json`, show
  what the previous run exported, skipped and failed, and how much remains, before asking to
  continue.
- Done (2026-12-08): first-run note in `scripts/pde`: say that the image (about 1.5 GB) is being pulled once
  before the first run, so a quiet minute does not look like a hang.
- Done (2026-12-08): integrity verification with the uploader's declared digests (`--verify`,
  `--fetch-digests`) and the end-of-run offer to verify (`--verify-after`).
- Done (2026-12-08): a human-readable receipt `report.md` in the output folder: what was exported, what was
  skipped or failed and why, verification results, the Docs/Sheets format limitations, how to
  re-run.
- Done (2026-12-08): interactive folder picker when no `--path` is given: list the top-level
  folders through the CLI shell session and let the user tick any number of them (multi-select,
  mapped to repeated `--path`, whole sections to `--include`). Names only: sizes would need one
  more call per folder.
- Still open from the picker item: group the dry-run summary by top-level folder.

## Not planned

- A translated TUI (the maintainer is bilingual but prefers one English interface for now).
- Automatic update checks: they would contact GitHub and break the "talks only to Proton"
  guarantee; updating stays a manual step documented in the README.
- Desktop notifications.
- Concurrent document export: one browser tab, one document at a time is a deliberate
  commitment (human pace, Proton Terms clause 2.10).
