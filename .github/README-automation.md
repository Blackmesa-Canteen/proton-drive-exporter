# GitHub automation

## Workflows

All workflows set `permissions: contents: read` at the top level and grant extra
permissions per job only. Every action is pinned to a full commit SHA with the tag in a
trailing comment; Dependabot (`github-actions` ecosystem) keeps those pins current.

| File                                 | Trigger                                         | What it does                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------ | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workflows/ci.yml`                   | push to `main`, pull requests                   | Job `build`: `pnpm install --frozen-lockfile`, check that `PDE_VERSION` in `scripts/pde` equals `version` in `package.json`, lint, typecheck, test, build on Node 22 and 26. Job `e2e-mock` (after `build`): installs Chromium, runs `pnpm test:e2e`, uploads `test-results/` on failure only (7 days). Job `gitleaks`: secret scan of the full git history |
| `workflows/codeql.yml`               | push/PR to `main`, weekly                       | CodeQL analysis for JavaScript/TypeScript, results in code scanning                                                                                                                                                                                                                                                                                         |
| `workflows/dependency-review.yml`    | pull requests                                   | Fails on vulnerabilities of moderate severity or higher and on GPL/AGPL licences; posts a PR summary                                                                                                                                                                                                                                                        |
| `workflows/audit.yml`                | weekly, pull requests, manual                   | `pnpm audit --audit-level=moderate` over the locked dependency tree, so vulnerabilities disclosed after pinning are caught between Dependabot updates                                                                                                                                                                                                       |
| `workflows/scorecard.yml`            | push to `main`, weekly                          | OpenSSF Scorecard, SARIF to code scanning, published results for the badge                                                                                                                                                                                                                                                                                  |
| `workflows/dependabot-automerge.yml` | Dependabot PRs                                  | Approves and enables auto-merge for patch/minor dev-dependency and GitHub Actions updates only                                                                                                                                                                                                                                                              |
| `workflows/selector-drift.yml`       | weekly, manual                                  | Compares the upstream Docs menu `data-testid` values with the ones `src/docsExport/selectors.ts` needs; opens or updates the issue "Upstream Docs test ids changed" on drift                                                                                                                                                                                |
| `workflows/release.yml`              | tag `v*`                                        | Checks the tag against `package.json` and `scripts/pde` (`PDE_VERSION`); test, build, CycloneDX SBOM (Syft), SHA-256 checksums of the tarball, SBOM and `pde`, build attestations for them, GitHub release with `pde` attached, `npm publish <packed tarball> --provenance`                                                                                 |
| `workflows/container-image.yml`      | push to `main`, tag `v*`, pull requests, manual | Builds `Containerfile` for linux/amd64 and linux/arm64 with the newest CLI version from `cli-checksums.json`; pushes `ghcr.io/<owner>/proton-drive-exporter` (not on PRs) with SBOM and max-mode provenance, signs the digest with keyless cosign and adds a GitHub build attestation; writes the digest to the step summary                                |
| `workflows/cli-version-check.yml`    | weekly, manual                                  | Parses https://proton.me/download/drive/cli/index.html; if a new CLI version is listed, adds its SHA-512 hashes to `cli-checksums.json`, bumps the `Containerfile` default and opens the PR `deps: pin proton-drive CLI <version>` (label `dependencies`). Fails if a pinned version's hashes changed upstream. Never auto-merged                           |
| `dependabot.yml`                     | weekly                                          | npm, github-actions and docker (Containerfile base image) updates; npm grouped minor/patch, majors separate                                                                                                                                                                                                                                                 |

Other files: `CODEOWNERS`, `PULL_REQUEST_TEMPLATE.md`, `ISSUE_TEMPLATE/` (issue forms; blank issues disabled).

## Settings the owner must enable manually

Workflows cannot configure these.

1. **Branch protection (or ruleset) on `main`**: require a pull request, require the
   `Lint, typecheck, test, build` check from CI (and ideally CodeQL and Dependency review),
   require linear history, block force pushes. Auto-merge only waits for checks that are required.
2. **Secret scanning and push protection**: Settings > Code security.
3. **Private vulnerability reporting**: Settings > Code security. `SECURITY.md` and the issue
   chooser point to it.
4. **Dependabot alerts and security updates**: Settings > Code security. The dependency
   graph must be on for Dependency review to work.
5. **Actions permissions**: Settings > Actions > General > allow GitHub-owned and verified
   actions (or an allowlist of the actions listed in the workflows). Set default
   `GITHUB_TOKEN` permissions to read-only.
6. **Allow auto-merge**: Settings > General > Pull Requests, and allow squash merging.
   Also enable "Allow GitHub Actions to create and approve pull requests" if the
   auto-approve step is rejected.
7. **npm publishing**: either create the `NPM_TOKEN` repository secret (granular token
   with publish rights for this package), or configure npm trusted publishing for this
   repository and workflow and remove `NODE_AUTH_TOKEN` from `release.yml`.
8. **OpenSSF Scorecard badge**: requires a public repository; `publish_results` is on.
9. **Container image (GHCR)**: after the first push of `container-image.yml`, set the
   package `proton-drive-exporter` to public visibility (GitHub profile or organisation >
   Packages > the package > Package settings > Change visibility) and link it to this
   repository. New GHCR packages are private by default, and the first push cannot change that.
10. **Allow GitHub Actions to create and approve pull requests**: Settings > Actions >
    General > Workflow permissions. `cli-version-check.yml` needs it to open its PR (the
    workflow's `GITHUB_TOKEN` is otherwise refused with a 403).
11. **Immutable releases**: Settings > General > Releases, enable "Release immutability", so the
    assets of a published release (`pde`, `SHA256SUMS.txt`, the tarball) and its tag cannot be
    changed afterwards. The README tells users to download `pde` from a release for that reason.
12. **Tag ruleset** for `v*`: Settings > Rules > Rulesets, restrict creation, update and deletion
    of release tags to the maintainer, so only they can trigger `release.yml` and the `latest`
    and version tags of the image.
13. Recommended: signed tags and 2FA on the GitHub and npm accounts.

## Notes

- Dependabot PRs for runtime dependencies and for major versions are never auto-merged.
- `release.yml` fails if the tag does not match `version` in `package.json`. It publishes the
  tarball it packed and checksummed (not a repack), and builds the SBOM with
  `anchore/sbom-action` because `cyclonedx-npm` depends on npm's `npm ls` / lockfile and this
  project uses pnpm.
- `gitleaks` runs without a licence key: `GITLEAKS_LICENSE` is only needed for
  organisation-owned repositories. Add it as a secret if the repository moves to an organisation.
  `gitleaks-action` is on the v3 line (Node 24); the v2 line stopped working on GitHub-hosted
  runners when Node 20 was removed.
- `selector-drift.yml` does not fail on drift; the issue is the signal. It fails only if the
  upstream file cannot be downloaded. The required ids are listed in the workflow and must be
  kept in sync with `src/docsExport/selectors.ts`. It also checks that `download-pdf` (never
  clicked) still exists upstream. Nothing closes the issue automatically.
- `dependabot-automerge.yml` matches `package-ecosystem == 'github_actions'` (underscore), the
  spelling `fetch-metadata` emits.
- `container-image.yml` only builds on pull requests (no login, push or signing). On other
  events it signs the image digest with keyless cosign (GitHub OIDC) and also records a GitHub
  build attestation (`actions/attest-build-provenance`), hence `id-token: write` and
  `attestations: write` on that job. The image name is lowercased in a step because
  the owner name contains upper-case letters and GHCR rejects those.
- `cli-version-check.yml` never updates a CLI version that is already pinned: identical hashes
  mean "up to date", different hashes fail the job on purpose (a published binary changed in
  place; investigate). The PR it opens is **never auto-merged** by any workflow; the maintainer
  must compare the hashes with the official page by hand first. Pull requests opened with
  `GITHUB_TOKEN` do not start other workflows, so push an empty commit to the PR branch (or close
  and reopen the PR) to run the required CI checks. The page also lists freebsd targets, which the
  parser ignores; the eight pinned targets (linux x64/arm64 plus musl, macos, windows) must all be
  present or the job fails and the parser needs an update.
- `dependabot.yml` has a `docker` entry for `/`, so base-image tag bumps in `Containerfile` get
  PRs. Without that entry Dependabot would not look at container base images at all (the `npm`
  and `github-actions` ecosystems do not cover them). Docker PRs are not matched by
  `dependabot-automerge.yml`, so they always need a human.
