# proton-drive-exporter container image. Works with `podman build` and `docker build`.
# See docs/container.md for how it is used and why it is built this way.

# Base image: node:26-trixie-slim, pinned to its multi-arch index digest (Node 26.14.0 when
# checked on 2026-12-08). Dependabot or a manual `podman pull` + `podman image inspect` refreshes
# it; most OS-package CVEs reported by image scanners are fixed only by such a refresh.

# ---------------------------------------------------------------------------------------------
# Build: compile TypeScript, then install production dependencies only into a clean folder.
# ---------------------------------------------------------------------------------------------
FROM docker.io/library/node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS build
ENV CI=true
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# Node 25+ images no longer ship corepack; install the pnpm version pinned in package.json.
RUN npm install -g "pnpm@$(node -p "require('./package.json').packageManager.split('@')[1]")" \
    && pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
RUN pnpm build

WORKDIR /prod
RUN cp /src/package.json /src/pnpm-lock.yaml /src/pnpm-workspace.yaml ./ \
    && pnpm install --prod --frozen-lockfile --ignore-scripts \
    && cp -r /src/dist ./dist

# ---------------------------------------------------------------------------------------------
# Runtime: Node, Playwright Chromium, a virtual display with a web viewer, gpg + pass for the
# official CLI's session, and the official CLI itself (checksum-verified).
# ---------------------------------------------------------------------------------------------
FROM docker.io/library/node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS runtime

# The publishing workflow passes the version; keep this default equal to the newest key in
# cli-checksums.json.
ARG PROTON_DRIVE_CLI_VERSION=0.9.0
ARG TARGETARCH
ARG VERSION=dev

LABEL org.opencontainers.image.title="proton-drive-exporter" \
      org.opencontainers.image.description="Read-only, offline export of a Proton Drive account, including Proton Docs and Sheets as office files." \
      org.opencontainers.image.source="https://github.com/Blackmesa-Canteen/proton-drive-exporter" \
      org.opencontainers.image.url="https://github.com/Blackmesa-Canteen/proton-drive-exporter" \
      org.opencontainers.image.documentation="https://github.com/Blackmesa-Canteen/proton-drive-exporter/blob/main/docs/container.md" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${VERSION}" \
      ch.proton.drive.cli.version="${PROTON_DRIVE_CLI_VERSION}"

ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    DEBIAN_FRONTEND=noninteractive

# Display, viewer, session store and tools. No window manager: Chromium renders without one
# (checked when this file was written, see docs/container.md).
# Debian security updates are applied at build time: the pinned base image digest can be days
# or weeks behind the security archive, and the release workflow builds without cache for tags.
RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && apt-get install -y --no-install-recommends \
       ca-certificates curl jq tini gnupg pass xvfb x11vnc websockify \
    && rm -rf /var/lib/apt/lists/*

# noVNC web viewer from the upstream release (Debian's novnc package depends on Debian's own,
# end-of-life Node.js 18). Pinned by SHA-256.
ARG NOVNC_VERSION=1.7.0
ARG NOVNC_SHA256=b1003a11b6e6e8d8f7f5e5586daae7f8ca651d8aee0aa155ff9ac841c48f52c6
RUN set -eu; \
    curl -fsSL --proto '=https' --tlsv1.2 -o /tmp/novnc.tar.gz \
      "https://github.com/novnc/noVNC/archive/refs/tags/v${NOVNC_VERSION}.tar.gz"; \
    echo "${NOVNC_SHA256}  /tmp/novnc.tar.gz" | sha256sum -c -; \
    mkdir -p /usr/share/novnc; \
    tar -xzf /tmp/novnc.tar.gz -C /usr/share/novnc --strip-components=1 --no-same-owner \
      "noVNC-${NOVNC_VERSION}/vnc.html" "noVNC-${NOVNC_VERSION}/app" \
      "noVNC-${NOVNC_VERSION}/core" "noVNC-${NOVNC_VERSION}/vendor" \
      "noVNC-${NOVNC_VERSION}/defaults.json" "noVNC-${NOVNC_VERSION}/mandatory.json" \
      "noVNC-${NOVNC_VERSION}/LICENSE.txt"; \
    printf '{"resize": "scale"}\n' >/usr/share/novnc/defaults.json; \
    rm -f /tmp/novnc.tar.gz

WORKDIR /app
COPY --from=build /prod/package.json /prod/pnpm-lock.yaml ./
COPY --from=build /prod/node_modules ./node_modules
COPY --from=build /prod/dist ./dist
COPY cli-checksums.json ./

# Chromium and its system libraries, at the Playwright version pinned in package.json.
# The browser download comes from Playwright's CDN; a transient failure must not fail the build.
RUN for attempt in 1 2 3; do \
      node node_modules/playwright/cli.js install --with-deps chromium && break; \
      [ "$attempt" = 3 ] && exit 1; echo "browser download failed (attempt $attempt), retrying in 20 s"; sleep 20; \
    done \
    && rm -rf /var/lib/apt/lists/* \
    && chmod -R a+rX "${PLAYWRIGHT_BROWSERS_PATH}"

# The official proton-drive CLI, verified against the SHA-512 pinned in cli-checksums.json.
RUN set -eu; \
    arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "$arch" in \
      amd64) target=linux-x64 ;; \
      arm64) target=linux-arm64 ;; \
      *) echo "unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    expected="$(jq -er --arg v "$PROTON_DRIVE_CLI_VERSION" --arg t "$target" '.versions[$v].sha512[$t]' cli-checksums.json)"; \
    curl -fsSL --proto '=https' --tlsv1.2 -o /tmp/proton-drive \
      "https://proton.me/download/drive/cli/${PROTON_DRIVE_CLI_VERSION}/${target}/proton-drive"; \
    actual="$(sha512sum /tmp/proton-drive | cut -d' ' -f1)"; \
    if [ "$actual" != "$expected" ]; then \
      echo "proton-drive ${PROTON_DRIVE_CLI_VERSION} ${target}: SHA-512 mismatch" >&2; \
      echo "expected $expected" >&2; echo "actual   $actual" >&2; exit 1; \
    fi; \
    install -m 0755 /tmp/proton-drive /usr/local/bin/proton-drive; \
    rm -f /tmp/proton-drive

COPY container/pde-entrypoint /usr/local/bin/pde-entrypoint

# The node image already has uid/gid 1000 as "node"; rename it to pde.
# Hardening: npm (and the npx/corepack shims, if present) is not used at runtime and only adds
# attack surface and scanner findings; setuid/setgid bits are removed because nothing in this
# image may gain privileges (the wrapper also sets no-new-privileges and drops all capabilities).
RUN chmod 0755 /usr/local/bin/pde-entrypoint \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
       /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    && find / -xdev -type f -perm /6000 -exec chmod a-s {} + \
    && usermod -l pde -d /home/pde -m node \
    && groupmod -n pde node \
    && mkdir -p /data/export /data/session /data/browser \
    && chown -R pde:pde /data \
    && chmod 0700 /data/session /data/browser

ENV HOME=/home/pde \
    DISPLAY=:99 \
    XDG_DATA_HOME=/data/browser \
    XDG_CACHE_HOME=/tmp/pde-cache \
    XDG_CONFIG_HOME=/tmp/pde-config \
    GNUPGHOME=/data/session/gnupg \
    PASSWORD_STORE_DIR=/data/session/pass \
    PROTON_DRIVE_CACHE_DIR=/data/session/cli \
    PROTON_DRIVE_CREDENTIALS_STORE=pass \
    NODE_ENV=production

USER pde
WORKDIR /data
VOLUME ["/data/export", "/data/session", "/data/browser"]
EXPOSE 6080

ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/usr/local/bin/pde-entrypoint"]
CMD ["--help"]
