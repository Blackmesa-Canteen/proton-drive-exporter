# Guidance for AI coding agents (and humans) working on this repository

Read this before changing anything. The maintainer reviews every change; your report must say
exactly what you ran and what you did not verify.

## 1. Non-negotiable rules

- **Read-only toward the Proton account.** Only the official CLI subcommands allowlisted in
  `src/protonCli/allowlist.ts` may run. In the browser, only the clicks and hovers allowlisted in
  `src/docsExport/selectors.ts`; never keyboard input, script injection, or cookie or storage
  access. ESLint enforces this; do not weaken the rules.
- **Never handle credentials.** No password, token, cookie or key is read, stored or logged.
  Login always happens in Proton's own pages, by the person.
- **Never call Proton's HTTP API yourself.** Drive access goes through the official CLI binary;
  Docs and Sheets through the official web editor. No reverse engineering of the private editor
  packages or document format (maintainer's decision, `docs/history/INVESTIGATION.md`).
- **Never touch real account data in tests or reports.** Unit and mock end-to-end tests run
  without Proton. Redact names, e-mails and IDs in recorded CLI output (`test/fixtures/real/README.md`).
  `/my-files/pde-test` on the maintainer's account is throwaway test data and the only place you
  may list with real calls, and only when the brief allows it. Never run `takeout run`,
  `filesystem download`, `photo download` or `auth logout` on your own initiative.
- **Dependencies:** exact pins; `pnpm-workspace.yaml` enforces a 3-day minimum release age, no
  exclusions. Add a dependency only with a reason stated in the report.
- No `git commit` unless asked. Never add `Co-Authored-By` or "generated with" lines.

## 2. When the Proton web UI changes (or an export breaks): read the upstream source first

The browser automation relies on Proton's open-source web client. Do not guess selectors or
flows from screenshots; read the current code, then record what you found in `docs/facts.md`
under "Verified facts" or "Unknowns".

Upstream repositories (public; read with `gh api repos/<owner>/<repo>/contents/<path>` and
`base64 -d`, or the raw GitHub URL):

| What                                                                                                                                                                      | Where (ProtonMail/WebClients, branch `main`)                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Docs header, title dropdown, Download menu test ids (`document-name-dropdown`, `dropdown-download`, `download-docx` …), the spreadsheet early return (`sheet-name-input`) | `applications/docs/src/app/components/document/DocumentLayout/DocumentHeader/DocumentTitleDropdown/DocumentTitleDropdown.tsx`                                          |
| Header readiness (renders only after the document loader succeeds)                                                                                                        | `.../DocumentHeader/DocumentHeader.tsx`                                                                                                                                |
| Connection/sync status test ids (`network-status-connecting`, `changes-info-e2e-encrypted`, `changes-info-saving`, `changes-info-error`, `network-status-offline`)        | `.../DocumentHeader/ConnectionStatus.tsx`, `websocket-status.tsx`                                                                                                      |
| Sheets editor menubar labels ("File", "Download", "Microsoft Excel (.xlsx)" …)                                                                                            | `applications/docs-editor/src/app/Containers/adapters/sheets/sheetsMessages/menus.ts`                                                                                  |
| Sheets File-menu → host bridge (`handleFileMenuAction({type:'download', format})`)                                                                                        | `applications/docs-editor/src/app/Containers/adapters/sheets/utils/create-sheets-file-menu-actions.ts`                                                                 |
| Export formats and the export/download implementation                                                                                                                     | `packages/docs-shared/lib/ExportableDataType.ts`, `packages/docs-core/lib/EditorController/EditorController.ts`, `packages/docs-core/lib/UseCase/ExportAndDownload.ts` |
| Trashed-document modal (uncloseable; no download)                                                                                                                         | `.../DocumentTitleDropdown/TrashedDocumentModal.tsx`                                                                                                                   |
| Editor URL scheme (`docs.proton.me/doc?type=doc\|sheet&mode=open&volumeId=&linkId=`)                                                                                      | ProtonDriveApps/sdk `client/js/src/internal/nodes/nodesAccess.ts` (`getNodeUrl`)                                                                                       |
| Official CLI commands, flags, manifests, path rules                                                                                                                       | ProtonDriveApps/sdk `cli/README.md`, `cli/CHANGELOG.md`, `cli/src/commands/**`, `cli/src/cli/paths.ts`                                                                 |
| CLI download page and checksums                                                                                                                                           | https://proton.me/download/drive/cli/index.html (pinned in `cli-checksums.json`)                                                                                       |

The closed parts (`@proton-docs/docs-editor`, `@proton-docs/sheets-editor`, on Proton's private
registry) cannot be read, so everything inside the editor iframe is known only through the open
adapter files above and runtime observation. Treat such facts as assumptions until a real run
confirms them.

Procedure:

1. Reproduce with the mock first (`test/e2e-mock`), then read the upstream file(s) above.
2. Update `src/docsExport/selectors.ts` (the single place for selectors and the click
   allowlist) and mirror the change in the mock page so the end-to-end tests prove it.
3. Record the verified fact with the upstream file path and date in `docs/facts.md`.
4. The weekly `selector-drift` workflow diffs the upstream test ids; keep its list in sync.

## 3. Verification you must run and report

`corepack pnpm lint`, `typecheck`, `test`, `build`, `test:e2e` (needs `pnpm exec playwright
install chromium`). Report exit codes and counts, not adjectives. Anything not verified against real
Proton is an assumption: say so.

## 4. Where things are

- `docs/facts.md`: verified facts and open unknowns (update after every real run).
  `docs/review-log.md`: what was reviewed and accepted. `docs/history/`: the original
  investigation and plan. `docs/usage.md`, `docs/container.md`: user documentation.
- `src/run.ts`: stage order. `src/protonCli`: the only place that spawns the official CLI
  (allowlist, shell session). `src/takeout`: phase 1 (takeout, `--path`, shared-with-me, trash
  inventory, dry run, `--fetch-digests`). `src/docsExport`: phase 2 (browser, selectors,
  sidecars). `src/report`: manifests, `report.md`, verify. `src/tui`: terminal UI, pure
  formatting functions with tests.
- `container/`, `scripts/pde`, `Containerfile`: the container distribution. `.github/`: CI,
  security automation, image publishing, upstream drift checks.
