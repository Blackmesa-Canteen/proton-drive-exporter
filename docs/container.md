# Running in a container

The container image bundles everything the tool needs: Node.js, the tool, Playwright's Chromium,
and Proton's official `proton-drive` CLI (downloaded at build time and checked against the SHA-512
pinned in `cli-checksums.json`; the build fails on a mismatch). You need only podman or Docker and
the wrapper script `scripts/pde`, which every release also publishes as the asset `pde`.

```sh
v=0.1.0   # the release you want
base="https://github.com/Blackmesa-Canteen/proton-drive-exporter/releases/download/v$v"
curl -fsSLO "$base/pde" && curl -fsSLO "$base/SHA256SUMS.txt"
grep '  pde$' SHA256SUMS.txt | sha256sum -c -   # macOS: ... | shasum -a 256 -c -
chmod +x pde
./pde --dry-run
```

Download the script from a release, not from the `main` branch: a branch can change between two
downloads, a release asset is fixed and listed in `SHA256SUMS.txt`. The checksum file comes from
the same place as the script, so it protects against a broken or tampered download path, not
against a compromised release; for that, `gh attestation verify pde --repo
Blackmesa-Canteen/proton-drive-exporter` checks the Sigstore-signed build provenance that the
release workflow records for every asset.

`./pde` passes every argument unchanged to the tool (see [usage.md](usage.md)); with no argument it
runs a full export. These environment variables change its behaviour:

| Variable           | Default                                                                          |
| ------------------ | -------------------------------------------------------------------------------- |
| `PDE_IMAGE`        | `ghcr.io/blackmesa-canteen/proton-drive-exporter:<PDE_VERSION>` (see below)      |
| `PDE_EXPORT_DIR`   | `./proton-drive-export` (must not contain `:`, `,` or a newline)                 |
| `PDE_NO_AUTO_OPEN` | unset; `1` stops `./pde` from opening the viewer when you must sign in           |
| `PDE_SHELL`        | unset; `1` opens a shell in the same container setup instead of running the tool |

### Which image runs

The script carries the version of the release it belongs to (`readonly PDE_VERSION=` near the
top; it always equals `version` in `package.json`, which CI and the release workflow check) and
runs `ghcr.io/blackmesa-canteen/proton-drive-exporter:<PDE_VERSION>`, the image built from the
same tag. Script and image therefore always match, and a new release never changes what an
already downloaded script runs. A copy of `scripts/pde` from a checkout before the first release
(`PDE_VERSION=0.0.0`) has no image to run and asks for `PDE_IMAGE`.

Override with `PDE_IMAGE`, for example:

```sh
PDE_IMAGE=ghcr.io/blackmesa-canteen/proton-drive-exporter@sha256:<digest> ./pde --dry-run  # exactly what you verified
PDE_IMAGE=localhost/proton-drive-exporter:dev ./pde --dry-run                              # your own build
```

Version tags are not immutable in a registry; the digest form is the strongest pin (see
[Verifying the image signature](#verifying-the-image-signature)).

The first `./pde` pulls the image (about 1.5 GB) before anything else happens. When the image is
not present locally yet (`podman image exists`, `docker image inspect`), the wrapper first prints
`pde: first run: pulling the image <image> (about 1.5 GB, once)` on stderr, so a quiet minute does
not look like a hang.

## What happens in a run

```text
 host                               container (uid 1000, read-only root, no capabilities)
 ----                               ---------------------------------------------------------
 ./pde --only-docs ... ───────────▶ pde-entrypoint
                                      1. session store ready? (gpg + pass, first run only)
                                      2. CLI signed in? `proton-drive filesystem list /`
                                         no ─▶ `proton-drive auth login` prints a sign-in URL
 your browser, any device ◀─────────────────── open it, sign in; the run continues
                                      3. browser needed? start Xvfb :99 + viewer
 your browser                                  Xvfb :99 ◀── Chromium (Playwright) ──▶ *.proton.me
   http://127.0.0.1:6080 ──▶ websockify+noVNC :6080 ──▶ x11vnc 127.0.0.1:5900 ──▶ Xvfb :99
                                      4. node /app/dist/cli.js --out /data/export ...
                                           └─ spawns proton-drive ──▶ proton.me
                                                  └─ pass ─▶ gpg   (volume pde-session)
 ./proton-drive-export ◀── bind mount ── /data/export
```

1. **Session store.** On the first run the entrypoint silently creates a GPG key and a `pass`
   store in the `pde-session` volume (see below).
2. **Login.** It checks the official CLI's session with the same read-only command as the tool's
   preflight. Only when the CLI says it is not signed in (0.9.0 prints `You need to login first`)
   does it run `proton-drive auth login`. That prints Proton's sign-in URL; open it in your own
   browser, on any device, and sign in there. The CLI polls Proton until you are done; there is no
   local callback port. Any other failure (no network, for example) is left to the tool's
   preflight to report. `--help`, `--version` and `--verify` skip steps 1 and 2; `--only-docs`
   skips step 2.
3. **Viewer.** Only when the run opens a browser (not for `--dry-run`, `--verify`, `--skip-docs`,
   `--help`, `--version` or `--headless`) the entrypoint starts a virtual display and a web
   viewer, and prints once:
   `Browser window: open http://127.0.0.1:6080/vnc.html?autoconnect=1&resize=scale#password=... (password: ...)`.
   Nothing opens by itself at that point. Only when the tool asks you to sign in to the Proton web
   editor does `./pde` open that address in your default browser (see
   [The viewer](#the-viewer)); sign in there (including two-factor) and press Enter in the
   terminal. Open the address yourself whenever you want to watch the export.
4. **Export.** The tool runs with `--out /data/export` unless you pass `--out` yourself.

Logging out is the tool's own `--logout-after`: it runs `proton-drive auth logout` (removes the
session from the `pass` store) and deletes the browser profile in the `pde-browser` volume.

## Volumes and folders

| In the container | On the host (via `./pde`)            | Holds                                                     |
| ---------------- | ------------------------------------ | --------------------------------------------------------- |
| `/data/export`   | `$PDE_EXPORT_DIR` (bind mount, 0700) | the export: plaintext files, manifests, error screenshots |
| `/data/session`  | volume `pde-session`                 | GPG key, `pass` store with the CLI session, CLI cache     |
| `/data/browser`  | volume `pde-browser`                 | Playwright profile with the Proton web session            |

Inside `/data/session`: `GNUPGHOME=/data/session/gnupg`, `PASSWORD_STORE_DIR=/data/session/pass`,
`PROTON_DRIVE_CACHE_DIR=/data/session/cli`. The browser profile is
`/data/browser/proton-drive-exporter/browser-profile` (`XDG_DATA_HOME=/data/browser`). All of these
are mode 0700.

To remove everything local, including the GPG key, delete the volumes:
`podman volume rm pde-session pde-browser` (or `docker volume rm ...`).

## The session store trade-off

On a desktop the official CLI keeps its session in the OS keyring (libsecret). A container has no
keyring, and `PROTON_DRIVE_CREDENTIALS_STORE=unsafe_file` (a plaintext file) is refused by this
tool. The image therefore sets `PROTON_DRIVE_CREDENTIALS_STORE=pass`: the CLI stores its session
with [`pass`](https://www.passwordstore.org/), encrypted to a GPG key.

There is no way to type a passphrase into a container without an interactive agent, so that key
has **no passphrase**, and key and ciphertext live in the same volume. The encryption therefore
protects against little: **treat the `pde-session` volume like the session itself.** It is only
reachable by your user (rootless podman) or by root (Docker), and deleting the volume ends the
local session. The same holds for `pde-browser`, which contains the Proton web session cookies.
The tool itself never reads either.

## The viewer

- Xvfb (1320x1050, enough for Chromium's 1288x1031 window) is the display; no window manager is
  needed, Chromium renders without one.
- x11vnc serves that display on 127.0.0.1:5900 **inside** the container only, protected by a
  random 8-character password generated for each run (VNC passwords cannot be longer). The
  entrypoint hands it to x11vnc in a file that x11vnc deletes after reading it, never as a
  command-line argument (arguments are visible to every user of the host in `/proc`).
- websockify serves noVNC 1.7.0 (from the upstream release, pinned by SHA-256) and proxies to
  x11vnc. It is the only published port, and `./pde` publishes it on `127.0.0.1:6080` only, never
  on all interfaces: the viewer is plain HTTP and must not leave your machine.
- Two runs at the same time would both want port 6080; run one at a time.
- The browser runs inside the container on this machine; the viewer is reachable only from this
  machine, with a one-time password. Choosing 'remember me' keeps the login in the pde-browser
  volume on this disk; --logout-after removes it.

### Opening the viewer when you are needed

The viewer tab opens only when the tool needs you, that is when it asks you to sign in; a run
whose browser profile is already signed in opens nothing.

- The entrypoint serves noVNC from a copy on the container's tmpfs (`$RUNTIME_DIR/web`, a few MB)
  instead of `/usr/share/novnc`, and tells the tool its path as
  `PDE_VIEWER_FLAG_FILE=$RUNTIME_DIR/web/open.flag`. The VNC password file is outside that folder.
- While the tool shows its sign-in prompt, it writes that file (content: a timestamp), so
  `http://127.0.0.1:6080/open.flag` answers 200; it removes the file when you answer the prompt.
- `./pde` makes the one-time viewer password itself (8 letters and digits from `/dev/urandom`) and
  hands it to the container as `PDE_VIEWER_PASSWORD` (by name, so it never appears on a command
  line); the entrypoint uses it, or makes its own when the variable is not set.
- Before starting the container, `./pde` starts a small background watcher that asks
  `http://127.0.0.1:6080/open.flag` once a second (quietly). The first time it answers 200, the
  watcher opens `http://127.0.0.1:6080/vnc.html?autoconnect=1&resize=scale#password=<pw>` with
  `xdg-open` (Linux), `open` (macOS) or `start` (Git Bash on Windows), or prints that address when
  none of these exists. It opens again only after the flag was gone (404) and comes back, so each
  sign-in request opens at most one tab. It never reads the container's output, and it stops when
  `./pde` exits.
- `PDE_NO_AUTO_OPEN=1` turns the watcher off; without `curl` on the host it is off too. The sign-in
  prompt then names the viewer address instead of a tab.

noVNC 1.7.0 still honours a `password` setting from the address (checked in the image:
`app/ui.js` `initSetting('password')` reads it through `getConfigVar`, the fragment before the
query, and keeps it in memory, not in local storage). The password therefore goes in the
`#fragment`, which the browser never sends to the server, and the tab connects without typing.
It is a one-time password for a viewer that only listens on 127.0.0.1, so carrying it in the
address is acceptable; it may stay in your browser history but is useless after the run.

## Hardening and platform notes

`./pde` runs the container with `--rm --read-only --cap-drop ALL --security-opt
no-new-privileges --shm-size 1g` (Chromium needs the larger `/dev/shm`). The read-only root file
system was tested: Xvfb, the viewer, gpg, pass, the CLI and headed Chromium all work with it;
podman provides writable tmpfs mounts on `/tmp` and `/run`, and with Docker the wrapper adds a
`/tmp` tmpfs. Chromium runs without its own sandbox (Playwright's default), so no extra privileges
are needed.

- **Rootless podman** (recommended): `--userns=keep-id:uid=1000,gid=1000` maps your host user to
  the container user `pde` (uid 1000), so exported files belong to you whatever your host uid is.
- **SELinux** (Fedora, RHEL): with podman the export folder is mounted with `:Z`, which relabels it
  for this container. The wrapper refuses to do that to `/`, your home folder or system folders;
  point `PDE_EXPORT_DIR` at a dedicated folder.
- **Docker** (not tested by the maintainer): the container user is uid 1000, so the export folder
  must be writable by uid 1000 on the host (true when your own uid is 1000). Rootless Docker maps
  uid 1000 to a subordinate uid and will not be able to write the folder; use podman there.

## The image

- Base: `node:26-trixie-slim`, pinned by digest. Multi-stage: TypeScript is compiled in the build
  stage; the runtime stage gets only production dependencies.
- Playwright's Chromium (and its headless shell for `--headless`) at the version pinned in
  `package.json`, in `/opt/ms-playwright`.
- `proton-drive` in `/usr/local/bin`, for `linux-x64` (amd64) or `linux-arm64` (arm64). Build
  arguments: `PROTON_DRIVE_CLI_VERSION` (default: the newest version in `cli-checksums.json`),
  `VERSION` (image label).
- Runs as the unprivileged user `pde` (uid 1000) at runtime; nothing runs as root. npm is removed
  from the runtime stage and setuid/setgid bits are stripped.
- `tini` is PID 1 and forwards signals to the whole process group, so stopping the container stops
  the tool, the browser and the viewer cleanly.
- About 1.5 GB, most of it Chromium (about 700 MB with the headless shell), its system libraries
  and fonts, and the official CLI (about 90 MB).

Build it yourself and point the wrapper at it:

```sh
podman build -t localhost/proton-drive-exporter:dev -f Containerfile .
PDE_IMAGE=localhost/proton-drive-exporter:dev ./scripts/pde --dry-run
```

For testing the image, `viewer` as the only argument starts just the display and the viewer
(`podman run --rm -p 127.0.0.1:6080:6080 localhost/proton-drive-exporter:dev viewer`), and
`PDE_SHELL=1 ./pde` opens a shell in the same container setup.

## Verifying the image signature

Published images are signed with [cosign](https://docs.sigstore.dev/) keyless signing from the
GitHub Actions workflow that builds them. Check the signature before you run an image:

```sh
cosign verify ghcr.io/blackmesa-canteen/proton-drive-exporter:0.1.0 \
  --certificate-identity 'https://github.com/Blackmesa-Canteen/proton-drive-exporter/.github/workflows/container-image.yml@refs/tags/v0.1.0' \
  --certificate-oidc-issuer 'https://token.actions.githubusercontent.com'
gh attestation verify oci://ghcr.io/blackmesa-canteen/proton-drive-exporter:0.1.0 --owner Blackmesa-Canteen
```

The identity names the workflow file and the ref it ran on: a release image carries
`@refs/tags/v<version>`, an image built from `main` carries `@refs/heads/main`. To run exactly what you verified, use
the digest that `cosign verify` prints: `PDE_IMAGE=ghcr.io/blackmesa-canteen/proton-drive-exporter@sha256:...`.
