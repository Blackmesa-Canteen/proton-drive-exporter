# Test fixtures

Synthetic data only. UIDs, names and e-mail addresses are made up. Nothing here has been
compared with output of the real `proton-drive` binary yet (HANDOFF.md section 3); replace the
files with scrubbed real output once it exists.

- `takeout/manifest.json` and `takeout/<section>/manifest.json` (my-files, devices, photos)
  follow the shapes in HANDOFF.md section 1 (read from the official CLI source). UNVERIFIED:
  - the contents of the run manifest's `sections` object;
  - the fields of `items[]` and `errors[]` beyond `path` and `uid` (`size` is invented);
  - that `skippedItems[].path` is relative to the section folder and includes the item's own
    name, and that device paths start with the device name (`Laptop/...`).
- `filesystem-list.stdout.txt` mimics the streamed array printed by `filesystem list --json`.
- `dry-run/tree.json` maps a remote path to the elements `filesystem list <path> --json` would
  print, for the dry-run walk. UNVERIFIED:
  - the size fields (`activeRevision.claimedSize`, `activeRevision.storageSize`,
    `totalStorageSize`) come from the SDK `NodeEntity` type; which ones the CLI prints is unknown;
  - the shape of `/devices` entries (here SDK-`Device`-like: `name` as a Result, `type` = OS);
  - lowercase `type` values (`file`, `folder`).
