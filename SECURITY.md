# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's private vulnerability reporting:
open the repository's **Security** tab and choose **Report a vulnerability**
(https://github.com/Blackmesa-Canteen/proton-drive-exporter/security/advisories/new).

Do not open a public issue, pull request or discussion for a suspected vulnerability.

Please include what you found, how to reproduce it, the affected version or commit, and the
impact you expect. Never include your Proton credentials, session data, cookies or exported
documents in a report.

You can expect an acknowledgement within 7 days. This is a volunteer project, so fix times vary;
we will keep you informed and credit you in the advisory unless you prefer otherwise.

## Supported versions

| Version                                          | Supported                          |
| ------------------------------------------------ | ---------------------------------- |
| Latest 0.x release (npm, container image, `pde`) | yes                                |
| Older 0.x releases                               | no                                 |
| `main` branch                                    | best effort, fixes land here first |

Before the first release (0.1.0) only `main` exists. Fixes are released as a new 0.x version;
there are no backports to older releases while the project is at 0.x. The container image of a
release is rebuilt only for a new release, so OS-package fixes in the base image reach users with
the next release.

## Threat model

What the tool is designed to protect:

- **Your Proton account against changes.** Only read-only official CLI subcommands can run
  (`src/protonCli/allowlist.ts`), and in the web editor only the allowlisted Download menu
  entries are clicked (`src/docsExport/selectors.ts`); no keyboard input, no script injection.
- **Your credentials.** You sign in on Proton's own pages. The tool never reads, stores or logs
  passwords, tokens, cookies or keys, and never calls Proton's HTTP API itself.
- **The official CLI binary.** Its SHA-512 must match a value pinned in `cli-checksums.json`
  (the container build fails otherwise; the Node.js tool refuses to run it unless you pass
  `--allow-unverified-cli`).
- **Where data goes.** The browser blocks page requests outside `proton.me` and its subdomains;
  there is no telemetry. Default (info-level) logs contain no document names, IDs or content
  paths.
- **The container run.** `scripts/pde` runs the image as an unprivileged user with a read-only
  root file system, all capabilities dropped and `no-new-privileges`, and publishes the browser
  viewer on `127.0.0.1` only, protected by a one-time password.

What it does **not** protect, by design:

- **Exported files are plaintext on your disk.** Anyone who can read the export folder can read
  your documents. Export to an encrypted disk or folder (see README, "Data at rest"). Error
  screenshots in `<out>/_errors/` can show document content (`--no-screenshots` turns them off).
- **The saved sessions.** The official CLI session (container: the `pde-session` volume, a `pass`
  store whose GPG key has no passphrase and sits in the same volume; desktop: your OS keyring)
  and the Proton web session in the browser profile (container: the `pde-browser` volume) give
  access to your account to anyone who can read them. `--logout-after` or deleting the volumes
  ends them.
- **The viewer password.** It is 8 characters (the VNC limit), shown in your terminal and put in
  the viewer URL's `#fragment`, so it can end up in your browser history and, while the browser
  is starting, in its process arguments. It is valid for one run and only for a viewer on
  `127.0.0.1`; other users of the same machine can reach that port and would still need the
  password.
- **A compromised machine or user account,** a malicious browser extension, or root on the host.
- **Proton itself**: its services, apps, official CLI and SDK.

## Scope

In scope, for example:

- Any way to make the tool run a `proton-drive` CLI command that is not on the read-only
  allowlist (`src/protonCli/allowlist.ts`), or to change anything in a Proton account.
- Any way to make the browser automation type into a document, click outside the allowlisted
  Download menu entries, or navigate outside `*.proton.me`.
- The tool reading, storing, logging or transmitting credentials, session tokens, cookies or
  keys, or logging document names, IDs or paths at the default log level.
- Bypassing the checksum verification of the official CLI binary without
  `--allow-unverified-cli`.
- Insecure permissions on the browser profile directory or export output written by the tool.
- The container distribution: `scripts/pde`, `container/pde-entrypoint`, the `Containerfile`
  (for example shell injection through arguments or paths, the viewer reachable from another
  machine, anything running as root at runtime).
- Supply-chain issues in this repository's dependencies, release artefacts or GitHub workflows.

Out of scope:

- Vulnerabilities in Proton's services, apps, official CLI or SDK: report those to Proton
  (https://proton.me/security/bug-bounty).
- Exported files being readable on your disk: they are plaintext by design (see README, "Data at
  rest").
- Known CVEs in OS packages of the container base image that have no fix in Debian yet; please
  do report ones that are fixed upstream but not in the latest release image.
- Issues that require an already compromised local user account or machine.
