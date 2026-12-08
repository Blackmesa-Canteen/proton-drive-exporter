# Container design and operations

The image holds Node.js, the tool, Playwright's Chromium and Proton's official `proton-drive` CLI
(downloaded at build time; the build fails unless its SHA-512 matches `cli-checksums.json`). On
the host you need podman or Docker and the wrapper `scripts/pde`, published with every release as
the asset `pde`. Install commands: [README](../README.md#install); the overall picture:
[How it works](../README.md#how-it-works).

## The wrapper and its release

Take `pde` from a release, not from a branch: a release asset is fixed and listed in
`SHA256SUMS.txt`. That file comes from the same place, so it catches a broken or tampered
download, not a compromised release; `gh attestation verify pde --repo
Blackmesa-Canteen/proton-drive-exporter` checks the Sigstore-signed build provenance that the
release workflow records for every asset.

`pde` carries its release version (`readonly PDE_VERSION=`, checked against `package.json` by CI
and the release workflow) and runs `ghcr.io/blackmesa-canteen/proton-drive-exporter:<PDE_VERSION>`,
so script and image always match and a new release never changes what a downloaded script runs.
A checkout before the first release (`PDE_VERSION=0.0.0`) has no image and asks for `PDE_IMAGE`.
When the image is not present yet (`podman image exists`, `docker image inspect`), `pde` prints
`pde: first run: pulling the image <image> (about 1.5 GB, once)` on stderr before the pull.

Every argument goes to the tool unchanged ([usage.md](usage.md)); no argument means a full export.

| Variable           | Effect                                                                                              |
| ------------------ | --------------------------------------------------------------------------------------------------- |
| `PDE_IMAGE`        | image to run instead of the release's own; a digest (`...@sha256:...`) is the strongest pin         |
| `PDE_EXPORT_DIR`   | output folder on the host (default `./proton-drive-export`; no `:`, `,` or newline)                 |
| `PDE_NO_AUTO_OPEN` | `1`: never open the viewer tab; the sign-in prompt names the viewer address instead                 |
| `PDE_SHELL`        | `1`: bash in the same container (same volumes and options) instead of the entrypoint, for debugging |

```sh
PDE_IMAGE=ghcr.io/blackmesa-canteen/proton-drive-exporter@sha256:<digest> ./pde --dry-run  # what you verified
PDE_IMAGE=localhost/proton-drive-exporter:dev ./pde --dry-run                              # your own build
```

Set internally, not by you: `PDE_VIEWER_PASSWORD` (`pde` to the entrypoint, by name only),
`PDE_VIEWER_AUTO_OPEN=1` (`pde` to the tool: a tab will open on sign-in), `PDE_VIEWER_FLAG_FILE`
and `PDE_BROWSER_HINT` (entrypoint to the tool: where to raise the open flag, and the viewer
address for prompts).

## What the entrypoint does

`pde-entrypoint` runs under `tini` as the unprivileged user `pde` (uid 1000) and adds
`--out /data/export` unless you pass `--out`. Before starting the tool:

1. **Session store.** On first use it creates a GPG key and a `pass` store in the `pde-session`
   volume ([trade-off](#the-session-store-trade-off)).
2. **CLI login.** It runs the preflight's read-only `proton-drive filesystem list /`. Only when
   the CLI says it is not signed in (0.9.0: `You need to login first`) does it run
   `proton-drive auth login`, which prints Proton's sign-in URL: open it in any browser, on any
   device; the CLI polls Proton until you are done (no local callback port). Other failures are
   left to the tool's preflight.
3. **Viewer.** Only for runs that open a browser, it starts Xvfb and the web viewer and prints
   `Browser window: open http://127.0.0.1:6080/vnc.html?autoconnect=1&resize=scale#password=... (password: ...)`
   on stderr.

`--help`, `--version` and `--verify` skip steps 1 and 2 (so `--verify --fetch-digests` relies on
a session from an earlier run); `--only-docs` skips step 2. Step 3 is skipped for `--help`,
`--version`, `--verify`, `--dry-run`, `--skip-docs` and `--headless`. `--logout-after` is the
tool's own: `proton-drive auth logout` (removes the session from `pass`) and deletion of the
browser profile in `pde-browser`.

## Volumes and folders

| In the container | On the host                          | Holds                                                     |
| ---------------- | ------------------------------------ | --------------------------------------------------------- |
| `/data/export`   | `$PDE_EXPORT_DIR` (bind mount, 0700) | the export: plaintext files, manifests, error screenshots |
| `/data/session`  | volume `pde-session`                 | GPG key, `pass` store with the CLI session, CLI cache     |
| `/data/browser`  | volume `pde-browser`                 | Playwright profile with the Proton web session            |

Inside: `GNUPGHOME=/data/session/gnupg`, `PASSWORD_STORE_DIR=/data/session/pass`,
`PROTON_DRIVE_CACHE_DIR=/data/session/cli`, browser profile
`/data/browser/proton-drive-exporter/browser-profile` (`XDG_DATA_HOME=/data/browser`), all mode 0700. To remove everything local, including the GPG key: `podman volume rm pde-session
pde-browser` (or `docker volume rm ...`).

## The session store trade-off

On a desktop the official CLI keeps its session in the OS keyring. A container has none, and
`PROTON_DRIVE_CREDENTIALS_STORE=unsafe_file` (plaintext) is refused by the entrypoint and the
tool, so the image sets `PROTON_DRIVE_CREDENTIALS_STORE=pass`: the session is stored with
[`pass`](https://www.passwordstore.org/), encrypted to a GPG key. With no way to type a
passphrase into the container, that key has **no passphrase** and sits in the same volume as the
ciphertext, so the encryption protects little: **treat `pde-session` like the session itself.**
The same goes for `pde-browser`, which holds the Proton web session cookies. Both are reachable
only by your user (rootless podman) or root (Docker); deleting them ends the local sessions. The
tool itself never reads either.

## The viewer

- Xvfb (1320x1050, enough for Chromium's 1288x1031 window) is the display; no window manager.
- x11vnc serves it on 127.0.0.1:5900 inside the container only, with a random 8-character
  password (the VNC maximum) for each run, passed in a file that x11vnc deletes after reading,
  never as an argument (arguments are visible to every host user in `/proc`).
- websockify serves noVNC 1.7.0 (upstream release, pinned by SHA-256) and proxies to x11vnc.
  `pde` publishes it on `127.0.0.1:6080` only, never on all interfaces: the viewer is plain
  HTTP. Two runs at once would both need port 6080; run one at a time.
- `pde` makes the password itself (8 letters and digits from `/dev/urandom`) and passes it as
  `PDE_VIEWER_PASSWORD`; the entrypoint makes its own when that is unset. The address carries it
  in the `#fragment` (noVNC 1.7.0 reads it there via `getConfigVar` and keeps it in memory), which
  the browser never sends to the server. It may stay in your browser history; it is useless
  after the run.

**Opening on demand.** The viewer tab opens only when the tool needs you; a run whose profile is
signed in opens nothing.

- The entrypoint serves noVNC from a copy on tmpfs (`$RUNTIME_DIR/web`) and sets
  `PDE_VIEWER_FLAG_FILE=$RUNTIME_DIR/web/open.flag`; the VNC password file is outside that folder.
- While the tool shows its sign-in prompt it writes that file (a timestamp), so
  `http://127.0.0.1:6080/open.flag` answers 200; it removes the file when you answer.
- `pde` runs a background watcher that requests that URL once a second. On the first 200 it
  opens the viewer address with `xdg-open` (Linux), `open` (macOS) or `start` (Git Bash on
  Windows), or prints it when none exists. It opens again only after a 404 in between, so each
  sign-in request opens at most one tab. It never reads the container's output and stops with
  `pde`. `PDE_NO_AUTO_OPEN=1`, `PDE_SHELL=1` or a missing `curl` turn it off.

## Hardening and platform notes

`pde` runs `run --rm -i --security-opt no-new-privileges --cap-drop ALL --read-only --shm-size 1g
-p 127.0.0.1:6080:6080` (Chromium needs the larger `/dev/shm`). With the read-only root, Xvfb,
the viewer, gpg, pass, the CLI and headed Chromium were tested to work; podman mounts tmpfs on
`/tmp`, `/run` and `/var/tmp` itself, and with Docker `pde` adds a `/tmp` tmpfs. Chromium runs
without its own sandbox (Playwright's default), so no extra privileges are needed.

- **Rootless podman** (recommended): `--userns=keep-id:uid=1000,gid=1000` maps your host user to
  the container user `pde`, so exported files belong to you.
- **SELinux** (Fedora, RHEL): with podman the export folder is mounted with `:Z` (relabelled).
  Independently of the engine, `pde` refuses `/`, your home folder or a folder above it,
  `/tmp`, `/var/tmp` and system folders as export folder; use a dedicated folder.
- **Docker** (not tested by the maintainer): the export folder must be writable by uid 1000 on the
  host. Rootless Docker maps uid 1000 to a subordinate uid and cannot write it; use podman there.

## The image

- Base `node:26-trixie-slim`, pinned by digest; multi-stage, the runtime stage gets production
  dependencies only. Debian security updates are applied at build time.
- Playwright's Chromium (and the headless shell for `--headless`) at the version pinned in
  `package.json`, in `/opt/ms-playwright`.
- `proton-drive` in `/usr/local/bin` for `linux-x64` or `linux-arm64`. Build arguments:
  `PROTON_DRIVE_CLI_VERSION` (default `0.9.0`, kept equal to the newest version in
  `cli-checksums.json`), `VERSION` (image label).
- Runs as `pde` (uid 1000); nothing runs as root. npm and corepack are removed and setuid/setgid
  bits stripped. `tini` is PID 1 and signals the whole process group, so stopping the container
  stops the tool, the browser and the viewer.
- About 1.5 GB, mostly Chromium (about 700 MB with the headless shell), its libraries and fonts,
  and the official CLI (about 90 MB).

```sh
podman build -t localhost/proton-drive-exporter:dev -f Containerfile .
PDE_IMAGE=localhost/proton-drive-exporter:dev ./scripts/pde --dry-run
podman run --rm -p 127.0.0.1:6080:6080 localhost/proton-drive-exporter:dev viewer   # display + viewer only
```

## Verifying the image signature

Published images are signed with [cosign](https://docs.sigstore.dev/) keyless signing by the
workflow that builds them:

```sh
cosign verify ghcr.io/blackmesa-canteen/proton-drive-exporter:0.1.0 \
  --certificate-identity 'https://github.com/Blackmesa-Canteen/proton-drive-exporter/.github/workflows/container-image.yml@refs/tags/v0.1.0' \
  --certificate-oidc-issuer 'https://token.actions.githubusercontent.com'
gh attestation verify oci://ghcr.io/blackmesa-canteen/proton-drive-exporter:0.1.0 --owner Blackmesa-Canteen
```

A release image carries `@refs/tags/v<version>` in the identity, an image built from `main`
`@refs/heads/main`. Version tags in a registry can be moved; to run exactly what you verified,
use the digest `cosign verify` prints: `PDE_IMAGE=ghcr.io/blackmesa-canteen/proton-drive-exporter@sha256:...`.
