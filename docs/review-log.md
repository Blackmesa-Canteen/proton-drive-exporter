Chronological record of what the maintainer reviewed and accepted, with follow-ups.
Facts live in `docs/facts.md`; rules in `AGENTS.md`.

# Review log and follow-ups

2026-12-08, M0 GitHub automation (reviewed and accepted)
- All `uses:` pinned to 40-char SHAs; four SHAs independently re-resolved and matched.
- Least-privilege permissions verified per workflow; auto-merge never checks out PR code.
- Follow-ups for M4 (release workflow tuning):
  - Publish the exact packed tarball (`npm publish release-assets/*.tgz --provenance`) so the
    published artefact matches `SHA256SUMS.txt`, instead of letting `pnpm publish` repack.
  - `@cyclonedx/cyclonedx-npm` relies on `npm ls`; confirm it works against pnpm's
    node_modules layout or switch to a pnpm-aware SBOM generator.
  - Add a gitleaks job to CI (PLAN.md section 7), and the mock-e2e Playwright job once the
    mock page exists.
  - `dependabot-automerge.yml` accepts both `github_actions` and `github-actions` spellings
    for `package-ecosystem`; confirm which one `fetch-metadata` emits and keep one.

2026-12-08, M0 scaffold (reviewed and accepted)
- Verified by the reviewer: `pnpm lint`, `pnpm typecheck`, `pnpm test` (108 tests), `pnpm build`
  all pass; `node dist/cli.js --version` works. Prettier fix applied to .github/README-automation.md.
- Allowlist, spawn wrapper (no shell, `--json` appended, refuses `unsafe_file` credential store),
  config validation (pace floor, format lists, pdf rejected) read and accepted.
- CODE_OF_CONDUCT.md diffed word-by-word against Contributor Covenant 2.1: identical except
  the contact placeholder, which points to the maintainer's GitHub profile.
- No credential, token or cookie handling anywhere in the tree.
- Accepted deviations: engines >=22.12.0 (commander 15 requirement); TypeScript 6.0.x (typescript-
  eslint support range); pnpm-workspace.yaml `allowBuilds: esbuild: false`; tsconfig.test.json for
  typecheck/eslint; .prettierignore for the planning docs.
- Follow-up for M1: tighten ESLint so `node:child_process` is importable only from
  src/protonCli/spawn.ts (currently only `exec`/`execSync` and the bare specifier are blocked).

2026-12-08, M1 preflight, takeout wrapper, Docs/Sheets queue, dry run (reviewed and accepted)
- Verified by the reviewer: lint, typecheck, 179 tests, build all pass; `dist/cli.js --dry-run`
  without the binary exits 1 with the download/verify instruction.
- Read and accepted: checksum verification streams SHA-512 and refuses unknown binaries before
  executing them; `locateCli` ignores relative PATH entries; takeout argv goes through the
  allowlist with one `--include` per section; queue kind resolution and the dry-run walk are
  sequential with a 200 ms pause; the interactive not-logged-in loop only re-probes, never logs in.
- The official binary was still absent, so every output-shape assumption (version JSON, login
  error text, takeout stdout, `filesystem info` JSON, skipped-item paths) remains UNVERIFIED and
  is documented in code. First task once the owner installs and logs in: run the dry run and the
  real takeout, record the real shapes, tick the unknowns in docs/facts.md, tighten the schemas.
- Accepted API shapes: `collectDocsQueue → {queue, invalid}`, `readSectionManifests →
  {sections, missing}`, `runTakeout → {runManifest, exitCode}`.

2026-12-08, M2 Docs/Sheets export through the web editor (reviewed and accepted)
- Verified by the reviewer: lint, typecheck, 264 unit tests, build, and 11 mock end-to-end tests
  pass (Chromium downloaded to ~/.cache/ms-playwright by `playwright install chromium`).
- Read and accepted: the single `clickAllowed()` with a hard test-id allowlist, ESLint rules that
  reject any other click, keyboard, typing, script injection, cookie or storage access in
  src/docsExport; origin allowlist aborting every request and WebSocket outside proton.me with
  service workers blocked; login pages pause for the user and are never automated; atomic
  no-overwrite placement with sha256 sidecars and resume; pacing with backoff and a
  consecutive-failure stop.
- Incident (agent-reported, reviewer-verified): during development a unit test lacking a phase 2
  stub launched a headed browser to docs.proton.me once at ~10:45. Nobody was logged in, nothing
  was downloaded, no credentials involved; the created profile directory was deleted (confirmed
  absent). Fix accepted: vitest sets PLAYWRIGHT_BROWSERS_PATH to a non-existent folder so unit
  tests can never launch a browser, and the test is stubbed.
- Everything about the real editor remains UNVERIFIED (facts.md, "Unknowns"). Next: first headed export of
  one real Doc and one real Sheet with the owner present, then tick or fix.

2026-12-08, M3 hardening (reviewed and accepted 2026-12-08: all five checks re-run by the maintainer; paths.ts, shared download argv, verify.ts and the redacted real fixtures read; grep confirms no names or emails in fixtures)
- Added: progress lines (non-interactive at most every 5 s, counts only), dry-run pace note and
  `--max-depth`, equivalent non-interactive command at the end of an interactive run,
  shared-with-me enumeration/download/manifest, trash inventory, `--verify`, `--limit`, `--uid`,
  `--only-docs` from `dry-run.json`, schemas tightened to the verified node shape.
- Verified with real read-only calls: only what the M3 section of facts.md lists. The shared-with-me download,
  the trash inventory on a non-empty trash, `--verify` on a real takeout and every phase 2 path
  were tested only with stubbed CLIs and fixtures.
- Deviation from the brief: shared roots are not "always addressed by UID" (0.9.0 resolves the
  root segment by name, see the M3 section of facts.md); duplicate names fall back to PLAN 3.1b "manual download needed".

2026-12-08, container (not yet reviewed)
- Added: `Containerfile` (node:22-bookworm-slim pinned by index digest; build stage compiles and
  installs prod deps; runtime has Playwright Chromium + headless shell at the package.json version,
  Xvfb, x11vnc, websockify, upstream noVNC 1.7.0 pinned by SHA-256, gnupg, pass, tini, and the
  official CLI downloaded and SHA-512-checked against cli-checksums.json, build fails on mismatch),
  `container/pde-entrypoint`, `scripts/pde`, `.dockerignore` (`.containerignore` is a symlink),
  `docs/container.md`, `docs/usage.md`; README rewritten.
- Design (maintainer decision): `scripts/pde` has no subcommands and forwards all arguments; only
  `PDE_IMAGE` and `PDE_EXPORT_DIR` (hidden `PDE_SHELL=1` for debugging). The entrypoint sets up
  gpg + pass silently, runs `auth login` only when `filesystem list /` reports not logged in, and
  starts Xvfb + viewer only for runs that open a browser. Logout is the existing `--logout-after`.
- Verified on the host (podman 6.2.1, amd64): image builds (about 1.53 GB); `proton-drive version`
  in the image prints `cli-drive@0.9.0+75612299` / `js@0.22.2+75612299`; `--help`; `--verify`
  on an empty export exits 1 "Nothing was checked"; the viewer answers 200 on 127.0.0.1:6080.
  Real CLI without a session prints `You need to login first` (stderr, exit 1); the auto-login
  path was tested only with a stub CLI and `--network none` (no sign-in was started).
- Assumptions checked: Chromium renders without a window manager (screenshot taken offline);
  its window is 1288x1031 at +10+10, so the screen is 1320x1050 rather than 1280x900; the
  read-only root works with podman's tmpfs on /tmp (Xvfb, viewer, gpg, pass, CLI, headed Chromium,
  all with --cap-drop ALL, no-new-privileges, keep-id).
- Not verified: Docker (only podman available), arm64 build, a real `auth login` with pass as the
  store (that the CLI's `pass insert` works with the passphrase-less key), the tool's own
  `--logout-after` in the container against a real session, and any real export.
- Deviations: tini runs with `-g` (signals to the process group, clean stop in 0.2 s); the viewer
  URL and password go to stderr, not stdout, so `--non-interactive` JSON on stdout stays clean;
  Debian's novnc package was replaced by upstream noVNC because it depends on Debian's EOL
  Node.js 18; a hidden `viewer` argument starts only the display and viewer for smoke tests.

2026-12-08, phase 2 fixes after the first real run (not yet reviewed)
- Login detection: a login URL is "login required" at once only with a visible login form
  (`loginFormSelector`, unverified against the real page), otherwise after `loginGraceMs` (20 s)
  on a login URL; an SSO hop through account.proton.me is waited out, also after readiness.
  `readyTimeoutMs` 60 s -> 120 s. Mock: `/doc?redirect=bounce|stuck`, `hopafter=<ms>`.
- Readiness uses Proton's own signals (facts.md, "Verified facts"): after the header, wait for
  `changes-info-e2e-encrypted` without connecting/saving spinners (`syncTimeoutMs` 20 s, then go
  on); offline or sync error is a retryable failure at once; `settleMs` 1.5 s -> 0.3 s. Status
  test ids are observed only and never clickable (unit test).
- exporter-manifest.json: `in-progress` before the first document and after each one; Ctrl-C
  (SIGINT handler during phase 2) writes `aborted` "interrupted by the user" with the finished
  documents, closes the browser and exits 130; an `exit` listener covers clack's raw-mode Ctrl-C
  (`process.exit(0)` from the spinner, no SIGINT) and Playwright's own SIGINT exit.
- Container: `./pde` makes the viewer password, passes it as `PDE_VIEWER_PASSWORD` and opens
  `vnc.html?autoconnect=1&resize=scale#password=...` once the viewer answers (`PDE_NO_AUTO_OPEN=1`
  to opt out); short safety notices in the phase 2 panel, before `auth login`, in the takeout
  panel and at the end of a run that exported files.
- Verified: mock e2e only (no real Proton); new hop/stuck/after-readiness/status tests fail on the
  previous exporter and pass now; the wrapper with a fake engine and fake `xdg-open`; the viewer
  with the new entrypoint in the dev image, where the fragment password auto-connects in headless
  Chromium (a wrong one is rejected). Not verified: a real login page against `loginFormSelector`,
  the real status test ids, `open`/`start` on macOS/Windows, the image rebuilt with these changes.

2026-12-08, second real container run: stale profile lock, viewer tab on demand (not yet reviewed)
- Stale lock: a run killed hard before the clean-shutdown fix left `SingletonLock` (symlink to
  `<hostname>-<pid>`), `SingletonCookie` and `SingletonSocket` in the `pde-browser` profile;
  Chromium treats a lock from another host name as live, so every new container refused to start.
  `clearStaleProfileLocks` (profile.ts) runs before `launchPersistentContext`: `rm` without
  recursion (never follows a link), debug log of what it removed, failures only logged. Deviation
  from the brief: a lock whose host name is this machine's and whose PID is alive is kept (a second
  native run started by mistake must not share the profile); every other lock is removed.
- `launchErrorMessage`: "not installed" only for `Executable doesn't exist` and (for
  `--browser-channel`) `Chromium distribution '...' is not found`; "profile appears to be in use"
  gets lock advice; otherwise the first meaningful line (no `browserType.*:` prefix, no call log,
  no colour codes or box characters, at most 200 chars).
- Viewer on demand: the entrypoint copies `/usr/share/novnc` to `$RUNTIME_DIR/web` (tmpfs), serves
  that, and exports `PDE_VIEWER_FLAG_FILE=$RUNTIME_DIR/web/open.flag`. `src/tui/viewerFlag.ts`
  writes it (ISO timestamp) around the login prompt and removes it when the prompt settles
  (also on throw; write errors are logged at debug and never stop the run). `scripts/pde` polls
  `/open.flag` once a second, opens the viewer on the first 200, re-arms after a 404, and stops
  when the wrapper's own PID is gone (no 30-minute cap any more).
- Wording: confirm prompt without the browser sentence; container panel line "The browser runs
  inside the container. Nothing pops up unless ..." before the two safety lines; login prompt
  "Sign in in the tab that just opened (<hint> if it did not) ..." with `PDE_VIEWER_AUTO_OPEN=1`.
  Deviations: the "Browser window" panel row is dropped because the note now carries the address;
  without auto-open (`PDE_NO_AUTO_OPEN=1`) the note reads "Open <hint> to watch it; sign in there
  if Proton asks."
- Verified: unit tests (lock files as two dangling symlinks and a live Unix socket; a lock symlink
  pointing at a real file outside the profile, which survives); with Playwright's full Chromium
  (new headless, `channel: 'chromium'`) and a planted `c5421ad6f869-51` lock, the raw launch fails
  with "profile appears to be in use" (the old classifier said "not installed"), and the tool's
  `openBrowserSession` starts after removing all three files. `scripts/pde` with a fake podman, a
  fake `xdg-open` and a Python stand-in viewer: no tab while the viewer is up without a flag, one
  tab per flag (two flags, two tabs), none with `PDE_NO_AUTO_OPEN=1`, the address printed per flag
  without an opener, no watcher left after exit.
- Not verified: the entrypoint in a rebuilt image (no podman here; `bash -n` and shellcheck only),
  that websockify answers 404 for a missing `open.flag` (expected: it serves `--web` with Python's
  `SimpleHTTPRequestHandler`). Observed: Playwright's headless shell ignores the profile lock;
  only full Chromium (the container's headed run) honours it.
- Follow-up: the panel's container note and the first safety line both start with "The browser
  runs inside the container"; consider merging them. (Done in the `--path` entry below.)

2026-12-08, scoped export `--path` (not yet reviewed)
- Added: `--path <remote>` (repeatable; `parseScopePath`: absolute, below `/my-files`, `/devices`
  or `/shared-with-me`, at least one segment below the section, no `.`/`..`, no control
  characters, `\/` kept escaped, repeated and trailing slashes dropped; `dedupeScopePaths` drops
  duplicates and paths inside another given path). With `--path`, phase 1 is
  `src/takeout/scoped.ts` instead of takeout: `filesystem info` per path (folder, file, or a
  Doc/Sheet that goes straight to the queue), the shared walker `walkFolder` below it (UID
  segments, 200 ms between all CLI calls, one in flight), `filesystem download -f skip -d merge
  <remote> <out>/<section>/<local parent>/` (local names via `cliLocalSegment`; shared roots use
  the `containerSegment(name)/name` layout of `--include shared-with-me`, without the duplicate
  suffix), then `<out>/<section>/manifest.json` merged (`mergeSectionManifest`: items/skippedItems
  keyed by uid, other entries and fields kept, errors inside this run's roots replaced, `scope`
  accumulates, `exporterScopedManifestVersion: 1`; an unreadable existing file is left alone and
  reported). Items are recorded only for targets whose download exited 0. A UID segment above the
  target is resolved to its name with one more `filesystem info`; if that fails the path is
  refused. A local folder containing `*?[{` is refused (the CLI would glob it).
  `exporter-manifest.json` gets optional `scope` and a phase 1 built from the scoped run
  (`takeoutExitCode: null`, `included` = sections of the scope), version stays 1. `--include` is
  ignored with `--path` (warning when given explicitly, new config field `includeExplicit`) except
  `trash`. `--dry-run --path` (`scopedDryRun`, `--max-depth` from each path), `--only-docs --path`
  (queue filtered by predicted local prefix; UID paths cannot be matched without the CLI and are
  warned about), `--verify` reads scoped section manifests even without a takeout run manifest and
  warns that it ignores `--path`. TUI: phase 1 panel "Phase 1: selected folders only" with
  `Scope`, one line per path in the summary, `Scope:` in the phase 1 and dry-run summaries,
  `--path` in the equivalent command (only `--include trash` kept). Also: the container phase 2
  panel no longer repeats "The browser runs inside the container" (the safety line now starts
  with "The viewer is reachable only from this machine"), and the takeout panel's `Then` row is
  aligned.
- Verified with real read-only calls (four, sequential, about 3 s each, exit 0, empty stderr), on
  the maintainer's throwaway folder only: `filesystem info /my-files/pde-test --json`,
  `filesystem list /my-files/pde-test --json`, `filesystem list /my-files/pde-test/office --json`,
  `filesystem list /my-files/pde-test/deep/level1/level2 --json`. Name paths below `/my-files`
  resolve, four levels deep too; `info` prints one object with `parentUid`. First real file nodes:
  `mediaType`, `totalStorageSize`, `activeRevision{claimedSize, storageSize, claimedDigests, ...}`.
  The converted Doc and Sheet in `office` (1 Doc, 1 Sheet seen) have `type: "file"` and
  `mediaType` `application/vnd.proton.doc` / `application/vnd.proton.sheet`, an `activeRevision`
  without `claimedSize` (`storageSize` 0). Redacted copies in `test/fixtures/real/` (names inside
  pde-test kept).
- Not verified: any real `filesystem download` (where exactly it writes, its `--json` stdout, its
  exit code when `-f skip` skips files), `/devices/<device>` paths (that the device root's node
  name equals the device name: the local folder of a device root follows the node name the CLI
  uses for the download), `/shared-with-me/...` paths, `\/` escaping against the real CLI, and the
  interactive panels (tested through the non-interactive output only).
- Deviations: `--verify` ignores `--path` (whole folder, with a warning). `.` segments are refused
  rather than collapsed. The phase 2 queue in `exporter-manifest.json` holds only the current
  run's paths (the section manifests accumulate; the exporter manifest describes one run).
