# GitHub automation

## Workflows

All workflows set `permissions: contents: read` at the top level and grant extra
permissions per job only. Every action is pinned to a full commit SHA with the tag in a
trailing comment; Dependabot (`github-actions` ecosystem) keeps those pins current.

| File                                 | Trigger                       | What it does                                                                                         |
| ------------------------------------ | ----------------------------- | ---------------------------------------------------------------------------------------------------- |
| `workflows/ci.yml`                   | push to `main`, pull requests | `pnpm install --frozen-lockfile`, lint, typecheck, test, build on Node from `.nvmrc`                 |
| `workflows/codeql.yml`               | push/PR to `main`, weekly     | CodeQL analysis for JavaScript/TypeScript, results in code scanning                                  |
| `workflows/dependency-review.yml`    | pull requests                 | Fails on vulnerabilities of moderate severity or higher and on GPL/AGPL licences; posts a PR summary |
| `workflows/scorecard.yml`            | push to `main`, weekly        | OpenSSF Scorecard, SARIF to code scanning, published results for the badge                           |
| `workflows/dependabot-automerge.yml` | Dependabot PRs                | Approves and enables auto-merge for patch/minor dev-dependency and GitHub Actions updates only       |
| `workflows/release.yml`              | tag `v*`                      | Test, build, CycloneDX SBOM, SHA-256 checksums, GitHub release, `pnpm publish --provenance`          |
| `dependabot.yml`                     | weekly                        | npm and github-actions updates, grouped minor/patch, majors separate                                 |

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
- `release.yml` fails if the tag does not match `version` in `package.json`.
- PLAN.md section 7 also mentions `gitleaks` in CI; it is not included yet.
