# GitHub automation

## Workflows

All workflows set `permissions: contents: read` at the top level and grant extra
permissions per job only. Every action is pinned to a full commit SHA with the tag in a
trailing comment; Dependabot (`github-actions` ecosystem) keeps those pins current.

| File                                 | Trigger                       | What it does                                                                                                                                                                                                                                                                      |
| ------------------------------------ | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workflows/ci.yml`                   | push to `main`, pull requests | Job `build`: `pnpm install --frozen-lockfile`, lint, typecheck, test, build on Node from `.nvmrc`. Job `e2e-mock` (after `build`): installs Chromium, runs `pnpm test:e2e`, uploads `test-results/` on failure only (7 days). Job `gitleaks`: secret scan of the full git history |
| `workflows/codeql.yml`               | push/PR to `main`, weekly     | CodeQL analysis for JavaScript/TypeScript, results in code scanning                                                                                                                                                                                                               |
| `workflows/dependency-review.yml`    | pull requests                 | Fails on vulnerabilities of moderate severity or higher and on GPL/AGPL licences; posts a PR summary                                                                                                                                                                              |
| `workflows/scorecard.yml`            | push to `main`, weekly        | OpenSSF Scorecard, SARIF to code scanning, published results for the badge                                                                                                                                                                                                        |
| `workflows/dependabot-automerge.yml` | Dependabot PRs                | Approves and enables auto-merge for patch/minor dev-dependency and GitHub Actions updates only                                                                                                                                                                                    |
| `workflows/selector-drift.yml`       | weekly, manual                | Compares the upstream Docs menu `data-testid` values with the ones `src/docsExport/selectors.ts` needs; opens or updates the issue "Upstream Docs test ids changed" on drift                                                                                                      |
| `workflows/release.yml`              | tag `v*`                      | Test, build, CycloneDX SBOM (Syft), SHA-256 checksums, GitHub release, `npm publish <packed tarball> --provenance`                                                                                                                                                                |
| `dependabot.yml`                     | weekly                        | npm and github-actions updates, grouped minor/patch, majors separate                                                                                                                                                                                                              |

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
9. Recommended: signed tags and 2FA on the GitHub and npm accounts.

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
