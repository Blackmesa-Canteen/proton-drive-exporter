# Contributing

Thanks for your interest. Please read this before opening a pull request.

## The one rule: no write operations, ever

This tool is read-only toward the Proton account. Pull requests that add, enable or prepare any
write operation will be closed, however small or optional. That includes:

- Adding a `proton-drive` subcommand to `src/protonCli/allowlist.ts` other than read-only ones,
  or spawning the CLI any way other than `runProtonCli()` (no shell, no `exec`).
- Restoring, renaming, moving, trashing, uploading, sharing or editing anything in Drive.
- Typing into a document, sending keyboard input in the editor, or clicking anything other than
  the allowlisted Download menu entries.
- Reading, storing or logging passwords, tokens, cookies, keyring entries or keys.
- Calling Proton's HTTP API directly, or decoding Proton's private document format.

Changes to the allowlist, the spawn wrapper or the browser guard rails need a maintainer review
and a test proving the guarantee still holds.

## Development setup

Requirements: Node.js 22.12 or newer (`.nvmrc` names the version CI and the image use) and the
pnpm version pinned in `package.json` (`packageManager`). Node 25 and newer no longer ship
Corepack, so install pnpm with npm:

```sh
npm install -g pnpm@12   # the exact version is pinned in package.json (packageManager)
pnpm install
```

Before pushing, run:

```sh
pnpm lint        # eslint and prettier --check
pnpm typecheck   # tsc over src/ and test/
pnpm test        # vitest unit tests
pnpm build
pnpm test:e2e    # phase 2 against a local mock of the Docs editor (headless Chromium)
```

`pnpm format` fixes formatting. Unit tests never touch a real Proton account; nothing in CI may
either. Unit tests must stub `runDocsExport` (see `test/unit/runExport.test.ts`); the unit test
config points Playwright at a missing browser folder so a forgotten stub fails instead of
opening `docs.proton.me`.

`pnpm test:e2e` needs Playwright's Chromium once: `pnpm exec playwright install chromium`
(about 150 MB). Without it the suite is skipped with a message. The mock page in
`test/e2e-mock/page/` mirrors the Docs host UI test ids; keep it in step with
`src/docsExport/selectors.ts`. Browser code in `src/docsExport/` may only navigate and click
through `clickAllowed()`; ESLint rejects keyboard input, typing, script injection and cookie
access there.

## Dependencies

Keep them few and widely used. Versions are pinned exactly (`pnpm add --save-exact`) and the
lockfile is committed; CI installs with `--frozen-lockfile`. Explain any new dependency in the
pull request. `pnpm-workspace.yaml` sets a minimum release age of 3 days: pnpm refuses to resolve
a version published more recently, which blocks the window in which compromised releases usually
live. Do not add exclusions; wait instead. Dependabot proposes updates weekly and CI audits the
locked tree (`pnpm audit`).

## Commits and pull requests

- Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`,
  `test:`, `chore:`, `refactor:`, `ci:`). Signed commits are recommended.
- No DCO or CLA: by contributing you agree your work is released under the MIT licence.
- Update `CHANGELOG.md` under "Unreleased" for user-visible changes.
- Keep pull requests focused; include tests for new pure modules.
- Never commit exported documents, manifests from a real account, screenshots, browser profiles
  or logs containing personal data.

## Reporting bugs and security issues

Bugs: open an issue with steps to reproduce, without personal data. Security issues: follow
[SECURITY.md](SECURITY.md) and report privately.

By participating you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Releases (maintainer)

1. In one pull request: set `version` in `package.json` and `readonly PDE_VERSION=` in
   `scripts/pde` to the new version (CI fails if they differ), and move the `Unreleased`
   section of `CHANGELOG.md` to `## [x.y.z] - YYYY-MM-DD` with a new empty `Unreleased` above it.
2. After it is merged, tag that commit `vX.Y.Z` (signed: `git tag -s`) and push the tag.
3. `release.yml` checks both versions against the tag, attaches the npm tarball, the SBOM,
   `pde` and `SHA256SUMS.txt` to the GitHub release with build attestations, and publishes to
   npm; `container-image.yml` pushes and signs `ghcr.io/blackmesa-canteen/proton-drive-exporter:X.Y.Z`.
4. Check the release page, `gh attestation verify pde --repo Blackmesa-Canteen/proton-drive-exporter`
   and `cosign verify` of the image (see `docs/container.md`).

## AI agents

If you work with an AI coding agent, point it at `AGENTS.md` first. It holds the read-only
rules, the map of upstream Proton source files to read when the web UI changes, and the
verification every change must report.
