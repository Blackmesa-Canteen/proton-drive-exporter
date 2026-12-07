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

| Version          | Supported |
| ---------------- | --------- |
| `main` branch    | yes       |
| 0.x pre-releases | no        |

Once 0.1.0 is released, the latest 0.x release will be supported.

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
- Supply-chain issues in this repository's dependencies or GitHub workflows.

Out of scope:

- Vulnerabilities in Proton's services, apps, official CLI or SDK: report those to Proton
  (https://proton.me/security/bug-bounty).
- Exported files being readable on your disk: they are plaintext by design (see README, "Data at
  rest").
- Issues that require an already compromised local user account or machine.
