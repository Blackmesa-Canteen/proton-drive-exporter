# Pre-release security review

- **Date:** 2026-12-08
- **Version reviewed:** `0.0.0` (unreleased), git `5a75827` plus the working tree of that day
- **Purpose:** security and open-source hygiene check before the repository goes public (MIT)
  and the container image is published.
- **Scope:** git history and working tree (secrets, personal data), `package.json` and the npm
  tarball, `pnpm-lock.yaml` / `pnpm-workspace.yaml`, every workflow in `.github/`, `scripts/pde`,
  `container/pde-entrypoint`, `Containerfile`, `.dockerignore`, the image
  `localhost/proton-drive-exporter:dev`, the project documents (README, SECURITY, CONTRIBUTING,
  CODE_OF_CONDUCT, LICENSE). `src/` and `test/` were read, not changed (privacy checks only).
- **Not covered:** a code review of the TypeScript source beyond the privacy greps below; a run
  against real Proton; the GitHub repository settings (they do not exist until it is created);
  macOS and Docker runs of `scripts/pde`.

## Tools and commands

Scanners ran from containers on the host's podman 6.2.1 (`host-spawn podman ...` from a Fedora
toolbox); images were pulled by tag and mounted the repository read-only
(`--security-opt label=disable`, so nothing was relabelled).

| Tool       | Version           | Image (digest)                                                                                                                            |
| ---------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| gitleaks   | 8.30.1            | `ghcr.io/gitleaks/gitleaks:latest` `sha256:b109bc5f8f76a38196a3e413704fc5b9e3c32360bce4e4b603bd6f45b3721dbb`                              |
| actionlint | 1.7.12            | `docker.io/rhysd/actionlint:latest` `sha256:9d36088643581e728c969f35141f88139fec77280b2be23c1f66f8e40e1025e7`                             |
| ShellCheck | 0.12.0            | `docker.io/koalaman/shellcheck:stable` `sha256:f619045892a01fc24fca1f0e496db18fc4f8db6f71bd691d3042ad33bfac6514`                          |
| Trivy      | 0.77.0            | `docker.io/aquasec/trivy:latest` `sha256:2549d88efbca87517ad102cbd43e741624b5ecd04cb86fa17798774f5a80844c`                                |
| Grype      | 0.122.1           | `docker.io/anchore/grype:latest` `sha256:f51a9094a94d5842328a89f11175dfbec7ca7cf148c7fdd0030d1747cff7df7f` (DB v6.1.10, built 2026-12-07) |
| pnpm / npm | 12.26.0 / 11.19.0 | local (`corepack pnpm`), Node 24.21.0 in the toolbox                                                                                      |

Commands (`R` = repository root, `OUT` = a scratch folder):

```sh
# Secrets, full history (all refs) and the working tree (excluding node_modules, dist, .git and the local export)
podman run --rm --security-opt label=disable -v $R:/repo:ro -v $OUT:/out ghcr.io/gitleaks/gitleaks:latest \
  git /repo --log-opts=--all --redact --report-format json --report-path /out/gitleaks-history.json
podman run --rm --security-opt label=disable -v $R:/repo:ro -v $OUT:/out ghcr.io/gitleaks/gitleaks:latest \
  dir /repo --config /out/gitleaks-dir.toml --redact --report-format json --report-path /out/gitleaks-tree.json
git log --all -p | grep -oE '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' | sort | uniq -c
git log --all -p | grep -oE '[A-Za-z0-9_=-]{20,}~[A-Za-z0-9_=-]{20,}' | sort -u     # node UIDs
git log --all --format='%an <%ae> | %cn <%ce>' | sort | uniq -c

# Workflows and shell scripts
podman run --rm --security-opt label=disable -v $R:/repo:ro -w /repo docker.io/rhysd/actionlint:latest -no-color
podman run --rm --security-opt label=disable -v $R:/mnt:ro docker.io/koalaman/shellcheck:stable scripts/pde container/pde-entrypoint
podman run --rm --security-opt label=disable -v $R:/mnt:ro docker.io/koalaman/shellcheck:stable -o all -e SC2250 scripts/pde container/pde-entrypoint
bash -n scripts/pde; bash -n container/pde-entrypoint

# Dependencies and package
corepack pnpm audit --audit-level=moderate
npm pack --dry-run --json

# Image
podman save --format docker-archive -o $OUT/image-docker.tar localhost/proton-drive-exporter:dev
podman run --rm --security-opt label=disable -v $OUT:/out docker.io/aquasec/trivy:latest \
  image --input /out/image-docker.tar --scanners vuln --format json --output /out/trivy.json
podman save --format oci-archive -o $OUT/image.tar localhost/proton-drive-exporter:dev
podman run --rm --security-opt label=disable -v $OUT:/out docker.io/anchore/grype:latest \
  oci-archive:/out/image.tar -o json --file /out/grype.json
podman run --rm --read-only --cap-drop ALL --security-opt no-new-privileges --entrypoint bash \
  localhost/proton-drive-exporter:dev -c 'id; find / -xdev \( -perm -4000 -o -perm -2000 \) -type f'

# The fixes, verified on a rebuilt image (tag :audit, from this working tree)
podman build -t localhost/proton-drive-exporter:audit -f Containerfile .
```

## Results

| Check                                       | Result                                                                                                                                                                                                              |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| gitleaks, 47 commits, all refs              | no leaks                                                                                                                                                                                                            |
| gitleaks, working tree                      | no leaks                                                                                                                                                                                                            |
| E-mail-like strings, full history           | only `owner@`, `alice@`, `a@`, `someone@example.com` (placeholders) and the GitHub noreply address in commit metadata (all 47 commits, author and committer)                                                        |
| `test/fixtures/real/`                       | names, e-mails, `deprecatedShareId`, `sha1` are `<redacted>`; IDs are synthetic (`RealShape…`, `PdeTest…`); `pde-test` names are throwaway test data, as documented                                                 |
| Node UIDs in history                        | only synthetic ones (`RealShape…`, `PdeTest…`, `alice…`, `abcdefghijklmnopqrstuv`)                                                                                                                                  |
| Binaries / screenshots / exports in history | none; no path under `proton-drive-export/`, `_errors/`, `.env*` or a profile was ever committed                                                                                                                     |
| `.gitignore`                                | ignores `proton-drive-export/`, `export/`, `_errors/`, `browser-profile/`, `.env`, `.env.*` (checked with `git check-ignore -v`)                                                                                    |
| `.dockerignore` (= `.containerignore`)      | excludes `.git`, `node_modules`, `dist`, `test`, `docs`, `proton-drive-export`, `export*`, `_errors`, `.env*`                                                                                                       |
| `npm pack --dry-run`                        | 98 files: `LICENSE`, `README.md`, `cli-checksums.json`, `package.json`, `dist/**/*.js` and `.js.map`; nothing else                                                                                                  |
| `pnpm audit --audit-level=moderate`         | No known vulnerabilities found (exit 0)                                                                                                                                                                             |
| `minimumReleaseAge`                         | 4320 minutes (3 days) in `pnpm-workspace.yaml`, no exclusions                                                                                                                                                       |
| Lockfile frozen in CI                       | every `pnpm install` in workflows and the Containerfile uses `--frozen-lockfile`                                                                                                                                    |
| `uses:` pinned                              | 37 of 37 pinned to a 40-hex commit SHA with the tag in a comment                                                                                                                                                    |
| Workflow permissions                        | top level `contents: read` everywhere; write scopes only per job and only where needed                                                                                                                              |
| `cli-version-check` auto-merge              | never: it opens a PR with `GITHUB_TOKEN`; `dependabot-automerge.yml` acts only when the PR author is `dependabot[bot]`                                                                                              |
| Containerfile pins                          | base image by digest (both stages); official CLI by SHA-512 from `cli-checksums.json`; noVNC 1.7.0 by SHA-256                                                                                                       |
| actionlint                                  | before: 3 findings (SC2016, literal Markdown backticks); after: 0                                                                                                                                                   |
| ShellCheck (default)                        | before: 1 warning (SC2337 in the entrypoint); after: 0. With `-o all -e SC2250`: only SC2310 (info, intended predicate functions)                                                                                   |
| Image user                                  | `USER pde` (uid 1000); entrypoint `tini -g -- pde-entrypoint`; no process runs as root at runtime                                                                                                                   |
| Image setuid/setgid files                   | before: 11 (`su`, `passwd`, `mount`, `chsh`, …); after the fix: 0                                                                                                                                                   |
| Network (src)                               | only `https://docs.proton.me/doc…` (editor), `https://proton.me/download/drive/cli/index.html` (text in messages), `http://127.0.0.1:6080/open.flag` (viewer flag); no `fetch`, `http`, telemetry or analytics code |
| Default logs                                | info/warn calls interpolate counts, section names, error codes and the user's own `--path` value only; names, IDs and paths are at `debug` (`--verbose`)                                                            |

### Image vulnerabilities (`localhost/proton-drive-exporter:dev`, Debian 12.15, Node 26.14.0)

| Scanner | Ecosystem       | Critical | High | Medium | Low | Negligible / Unknown | With a fixed version                    |
| ------- | --------------- | -------- | ---- | ------ | --- | -------------------- | --------------------------------------- |
| Trivy   | Debian packages | 4        | 154  | 379    | 319 | 20                   | High 6, Medium 11                       |
| Trivy   | npm             | 0        | 20   | 6      | 0   | 0                    | all 26 (npm's own bundled `tar` 7.5.22) |
| Grype   | Debian packages | 21       | 170  | 321    | 68  | 247 / 28             | High 6, Medium 11, Low 1                |
| Grype   | npm             | 0        | 20   | 6      | 0   | 0                    | all 26 (same `tar`)                     |

The Debian counts differ because Grype also counts "won't fix" entries that Trivy rates lower.
The Debian criticals are in `curl`/`libcurl4`, `libc6`, `libglib2.0-0`, `libsqlite3-0` and
`libxml2`, all "won't fix" or "not fixed" in bookworm at scan time. Fixed versions exist for
`libpam*` (CVE-2025-6020), `zlib1g` and `libzstd1`; they reach the image with a base-image
refresh. All npm findings are in `/usr/local/lib/node_modules/npm`, which the runtime never uses;
npm is now removed from the runtime stage (verified on the rebuilt image: `npm` and `npx` absent,
the tool starts).

## Findings

Severity is for this project's threat model (see `SECURITY.md`): a local, single-user tool that
holds a Proton session and writes plaintext exports.

| #   | Severity | Item                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Medium   | README and `docs/container.md` told users to `curl` `scripts/pde` from the `main` branch: a mutable target, no integrity check.                                                                                                                                                                                                                                                                                                                                 | **Fixed.** Both now download `pde` from a release (`releases/download/v<version>/pde`) and check it with `SHA256SUMS.txt`; `gh attestation verify` is documented for provenance. `release.yml` attaches `pde`, includes it in `SHA256SUMS.txt` and attests all assets.                                                                                                                                                                                |
| 2   | Medium   | `scripts/pde` defaulted to the image tag `:latest`, so a script and the image it runs could come from different releases, and every new release changed what an old script ran.                                                                                                                                                                                                                                                                                 | **Fixed.** `readonly PDE_VERSION=` in the script (equal to `package.json` `version`); default image `…/proton-drive-exporter:<PDE_VERSION>`. CI and `release.yml` fail if the two differ. `0.0.0` (no release) refuses to guess and asks for `PDE_IMAGE`. Override documented in `docs/container.md`.                                                                                                                                                 |
| 3   | Medium   | Image OS packages: Trivy 4 critical / 154 high, Grype 21 critical / 170 high (Debian 12 bookworm); 6 high with a Debian fix available.                                                                                                                                                                                                                                                                                                                          | **Mitigated 2026-12-08.** The base digest was already current (2026-12-01); the fixes were in the Debian security archive, so the Containerfile now runs `apt-get upgrade` at build time. Rescan after the no-cache rebuild: fixable vulnerabilities 0 at every severity; remaining Trivy counts 4 critical / 148 high / 374 medium / 319 low are all unfixed-in-bookworm. Moving to `node:26-trixie-slim` is being evaluated to reduce them further. |
| 4   | Low      | The entrypoint passed the VNC password to `x11vnc -storepasswd` as a command-line argument, readable by any host user in `/proc/<pid>/cmdline` while it ran.                                                                                                                                                                                                                                                                                                    | **Fixed.** Written to a 0600 file in the 0700 runtime folder and read with `x11vnc -passwdfile rm:<file>` (deleted after reading). Verified on the rebuilt image: the password is in no process argument, the file is gone, a real RFB VNC-auth handshake succeeds with the right password and is rejected with a wrong one.                                                                                                                          |
| 5   | Low      | `gpg … \| grep -q` under `pipefail` (ShellCheck SC2337) and `awk '{…; exit}'` on the gpg output: SIGPIPE could make an existing key look absent (a second key is generated) or abort the entrypoint under `set -e`.                                                                                                                                                                                                                                             | **Fixed.** Here-string for `grep -q`; `awk` reads to the end. Verified with a throwaway volume: store created (0700 dirs), and with `.gpg-id` removed the existing key is reused (1 key).                                                                                                                                                                                                                                                             |
| 6   | Low      | `scripts/pde` export folder: a `:` or `,` in the path is parsed by `-v` as a separator (another target or mount options); `chmod 0700` ran before the refusal check; `/tmp`, `/var/tmp`, `/var/home` (Fedora Atomic home root) and any folder above `$HOME` were not refused although podman relabels with `:Z` recursively.                                                                                                                                    | **Fixed.** Paths with `:`, `,` or a newline are refused; system and shared temp folders and every ancestor of `$HOME` are refused; `chmod` runs after the checks. Tested with a stub engine (spaces, quotes, `$(id)`, newlines in arguments pass through verbatim).                                                                                                                                                                                   |
| 7   | Low      | `scripts/pde` exported `PDE_VIEWER_PASSWORD` to its whole environment, so the background watcher, `curl` and a browser started by `xdg-open` inherited it.                                                                                                                                                                                                                                                                                                      | **Fixed.** Kept in a shell variable; set only in the environment of the container engine command (`-e NAME` still reads it from there).                                                                                                                                                                                                                                                                                                               |
| 8   | Low      | Runtime image carried npm (26 advisories in its bundled `tar`) and 11 setuid/setgid binaries.                                                                                                                                                                                                                                                                                                                                                                   | **Fixed** in `Containerfile` (npm/npx/corepack removed, `chmod a-s` on every setuid/setgid file). Rebuilt and checked: 0 setuid/setgid files, no npm, `--version` works, viewer works.                                                                                                                                                                                                                                                                |
| 9   | Low      | Release assets had no provenance; users could not tie a download to the workflow.                                                                                                                                                                                                                                                                                                                                                                               | **Fixed.** `actions/attest-build-provenance` (already used and pinned in `container-image.yml`) attests the tarball, SBOM and `pde`; job has `attestations: write`.                                                                                                                                                                                                                                                                                   |
| 10  | Low      | `container-image.yml` builds release tags with `cache-from: type=gha`: the `apt-get install` layer can come from an older build, so a release image may miss Debian security updates even after a digest bump.                                                                                                                                                                                                                                                  | **Open, recommendation.** Build `v*` tags with `no-cache: true` (or `no-cache-filters: runtime`).                                                                                                                                                                                                                                                                                                                                                     |
| 11  | Low      | Build inputs not pinned by hash in this repository: Debian packages (`apt-get install` without versions), Playwright's Chromium download (pinned by Playwright version, fetched over TLS from Playwright's CDN), pnpm itself (`npm install -g pnpm@<version>`, no integrity pin; `minimumReleaseAge` does not apply).                                                                                                                                           | **Open, recommendation.** Acceptable for 0.1.0; for reproducibility consider `snapshot.debian.org` pinning and a `pnpm@<version>+sha512.<hash>` `packageManager` value verified in the build stage.                                                                                                                                                                                                                                                   |
| 12  | Low      | `dependabot-automerge.yml` auto-merges patch/minor GitHub Actions updates, including actions in workflows that hold `contents: write`, `packages: write` or OIDC tokens (`release.yml`, `container-image.yml`).                                                                                                                                                                                                                                                 | **Open, recommendation.** Consider limiting auto-merge to development npm dependencies, or to actions used only in read-only workflows. The SHA pins and the required CI checks limit the risk today.                                                                                                                                                                                                                                                 |
| 13  | Info     | The viewer password is 8 characters with VNC's DES challenge (protocol limit), shown in the terminal, kept in the URL `#fragment` (browser history) and, when `xdg-open` starts a new browser, in its arguments. Another local user who takes port 6080 first makes the container fail to start; the watcher could then open that user's page with the fragment, but the password protects nothing reachable.                                                   | **Accepted, documented** (`SECURITY.md`, threat model; `docs/container.md`). Loopback only, one run, `-localhost` x11vnc behind websockify.                                                                                                                                                                                                                                                                                                           |
| 14  | Info     | actionlint: 3 × SC2016 (literal backticks in single quotes for Markdown) in `container-image.yml` and `selector-drift.yml`.                                                                                                                                                                                                                                                                                                                                     | **Fixed** with targeted `# shellcheck disable=SC2016` comments; actionlint exit 0.                                                                                                                                                                                                                                                                                                                                                                    |
| 15  | Info     | Documentation drift: Containerfile comment and `docs/container.md` named `node:22-bookworm-slim` (the image uses `node:26`); the `audit.yml` row sat outside the workflow table in `.github/README-automation.md`; `CONTRIBUTING.md` had two "Dependencies" sections and said Corepack (absent in Node 25+); README said the browser blocks "every request" (Playwright routes page traffic only; browser-internal traffic is an open item in `docs/facts.md`). | **Fixed.**                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 16  | Info     | `SECURITY.md` listed `main` as the only supported version and had no threat model.                                                                                                                                                                                                                                                                                                                                                                              | **Fixed.** Supported versions (latest 0.x release; `main` best effort), private vulnerability reporting, scope (now including the container distribution) and a threat model (protected: account, credentials, CLI binary, data flow, container run; not protected: plaintext exports, sessions in the profile volumes, the viewer password).                                                                                                         |
| 17  | Info     | `CODE_OF_CONDUCT.md` names "the maintainer through their GitHub profile" as the reporting channel; GitHub has no private messages.                                                                                                                                                                                                                                                                                                                              | **Open, recommendation.** Add a dedicated e-mail address (for example a forwarding alias) as the private contact.                                                                                                                                                                                                                                                                                                                                     |
| 18  | Info     | `CHANGELOG.md` has no compare links at the bottom (`[Unreleased]: …/compare/v0.1.0...HEAD`), which Keep a Changelog recommends.                                                                                                                                                                                                                                                                                                                                 | **Open, recommendation** (file outside this review's write scope). Add them with the 0.1.0 entry.                                                                                                                                                                                                                                                                                                                                                     |
| 19  | Info     | `run.ts` warns `--path <value> names a folder by its UID…` at the default level: it repeats the user's own argument (possibly a UID).                                                                                                                                                                                                                                                                                                                           | **Accepted** (the user's own input, not account data read by the tool). Reported only; `src/` not changed.                                                                                                                                                                                                                                                                                                                                            |
| 20  | Info     | The npm tarball ships `dist/**/*.js.map` without the TypeScript sources they point to.                                                                                                                                                                                                                                                                                                                                                                          | **Accepted** (useful line numbers in stack traces; no secrets).                                                                                                                                                                                                                                                                                                                                                                                       |
| 21  | Info     | `selector-drift.yml` copies upstream `data-testid` strings into an issue body; a crafted upstream value could, for example, @-mention someone.                                                                                                                                                                                                                                                                                                                  | **Accepted** (values are restricted to `[^"]+` from a single Proton file; the issue is informational).                                                                                                                                                                                                                                                                                                                                                |

Checked and fine without changes: non-root user, `--read-only`, `--cap-drop ALL`,
`--security-opt no-new-privileges`, `--shm-size 1g`, `-p 127.0.0.1:6080:6080` in `scripts/pde`;
`set -euo pipefail` and no `eval` in both scripts; `"$@"` passed verbatim; `mktemp -d` and
`umask 077` for the runtime folder; 0700 for the session, browser and export folders; traps
(`EXIT` cleans up child processes, the runtime folder and the gpg agent; `INT`/`TERM` exit through
it); the official CLI's session is never in argv or logs (the tool never sees it); `unsafe_file`
credential store refused; LICENSE present and referenced (README, `package.json`, image label);
`package.json` has `repository`, `bugs`, `homepage`, `keywords`, `engines`, `files`; CODEOWNERS,
PR template and issue forms (blank issues disabled, security link to private reporting) present;
README badges point at existing workflow files (`ci.yml`, `codeql.yml`).

## Repository settings the owner must enable

From `.github/README-automation.md` (workflows cannot set these):

1. Branch protection or a ruleset on `main`: pull request required, required checks (CI `Lint,
typecheck, test, build` for both Node versions, ideally CodeQL, Dependency review and pnpm
   audit), linear history, no force pushes.
2. Secret scanning and push protection.
3. Private vulnerability reporting (`SECURITY.md` and the issue chooser link to it).
4. Dependabot alerts and security updates; dependency graph (needed by Dependency review).
5. Actions: allow GitHub-owned and verified actions (or an allowlist); default `GITHUB_TOKEN`
   permissions read-only.
6. Allow auto-merge and squash merging.
7. npm publishing: `NPM_TOKEN` secret, or npm trusted publishing (then drop `NODE_AUTH_TOKEN`).
8. OpenSSF Scorecard: public repository (badge).
9. GHCR: after the first push make the `proton-drive-exporter` package public and link it to
   the repository.
10. "Allow GitHub Actions to create and approve pull requests" (needed by `cli-version-check`
    and the Dependabot approval step).
11. **New:** release immutability (Settings > General > Releases), so `pde` and
    `SHA256SUMS.txt` of a published release cannot be replaced.
12. **New:** a tag ruleset for `v*` restricting who can create, move or delete release tags.
13. Signed tags; 2FA on the GitHub and npm accounts.

## Proposed release checklist for 0.1.0 (not performed)

1. Refresh the base image digest (finding 3) and rebuild; re-run Trivy/Grype and the image smoke
   test (`viewer`, `--version`, a `--dry-run` against the throwaway folder).
2. Optional before the first release: `no-cache` for tag builds (finding 10).
3. One pull request: `package.json` `version` → `0.1.0`; `scripts/pde` `readonly PDE_VERSION=0.1.0`;
   `CHANGELOG.md` `## [Unreleased]` → `## [0.1.0] - <date>` with a new empty `## [Unreleased]`
   above it, plus compare links; README "not yet published" badge and "later: npx" wording if
   npm publishing is set up.
4. Run `corepack pnpm lint`, `typecheck`, `test`, `build`, `test:e2e` locally; merge when CI is
   green.
5. Enable the repository settings above (at least 1–5, 7, 9, 11, 12) before tagging.
6. Tag the merge commit: `git tag -s v0.1.0 -m 'v0.1.0'`, `git push origin v0.1.0`.
7. Watch `release.yml` and `container-image.yml`. Then check: the release has the tarball,
   `sbom.cdx.json`, `pde` and `SHA256SUMS.txt`; `gh attestation verify pde --repo
Blackmesa-Canteen/proton-drive-exporter`; `cosign verify` of
   `ghcr.io/blackmesa-canteen/proton-drive-exporter:0.1.0` with identity
   `…/container-image.yml@refs/tags/v0.1.0`; make the GHCR package public.
8. Follow the README install steps on a clean machine with the released `pde` (checksum check,
   `./pde --dry-run`).
