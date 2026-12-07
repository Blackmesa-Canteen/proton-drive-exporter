# Test fixtures

Synthetic data only. UIDs, names and e-mail addresses are made up.

- `takeout/manifest.json` and `takeout/my-files/manifest.json` follow the shapes in HANDOFF.md
  section 1 (read from the official CLI source). The contents of the run manifest's `sections`
  object, and the fields of `items[]` and `errors[]` beyond `path` and `uid`, are not verified
  against a real run yet (HANDOFF.md section 3). Replace them with a scrubbed real manifest once
  one exists.
- `filesystem-list.stdout.txt` mimics the streamed array printed by `filesystem list --json`.
