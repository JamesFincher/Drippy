# syntax=docker/dockerfile:1.7
# BloodWorker (https://bloodworker.dev) multi-stage, multi-arch image
# Supports linux/amd64 and linux/arm64 natively with zero QEMU emulation.
#
# Targets:
#   - base-toolchain : Debian bookworm-slim + clang + lld (wasm-ld)
#   - blood-layer    : + pinned Blood v0.0.25 + pre-warmed verify package cache
#   - builder-slim   : + Node 22 + BloodWorker CLI (headless / Cloudflare Containers)
#   - dev (default)  : + wrangler (workerd) + optional cf CLI + non-root vscode user

ARG BLOOD_VERSION=0.0.25
ARG NODE_IMAGE=node:22-bookworm-slim
ARG INSTALL_CF_CLI=1

# ---------------------------------------------------------------------------
# Helper: Official multi-arch Node 22 runtime binary & npm for Stage 3
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS node-runtime

# ---------------------------------------------------------------------------
# Stage 1: Base LLVM/Clang + lld (wasm-ld) toolchain on Debian bookworm-slim
# ---------------------------------------------------------------------------
FROM debian:bookworm-slim AS base-toolchain

ENV DEBIAN_FRONTEND=noninteractive \
    BLOOD_WASM_LD=/usr/bin/wasm-ld \
    BLOOD_CC=/usr/bin/clang

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      git \
      clang \
      lld \
      libc6-dev \
      xz-utils; \
    rm -rf /var/lib/apt/lists/*; \
    if [ ! -e /usr/bin/wasm-ld ]; then \
      WASM_LD="$(find /usr/bin -maxdepth 1 \( -type f -o -type l \) -name 'wasm-ld-*' | sort -V | tail -n 1)"; \
      test -n "${WASM_LD}"; \
      ln -sf "${WASM_LD}" /usr/bin/wasm-ld; \
    fi; \
    /usr/bin/wasm-ld --version; \
    /usr/bin/clang --version

# ---------------------------------------------------------------------------
# Stage 2: Pinned Blood toolchain + pre-warmed ~/.cache/blood (verify pkg)
# ---------------------------------------------------------------------------
FROM base-toolchain AS blood-layer

ARG BLOOD_VERSION=0.0.25

ENV BLOOD_VERSION=${BLOOD_VERSION} \
    BLOOD_HOME=/root/.blood \
    BLOOD_CACHE_DIR=/root/.cache/blood \
    PATH="/root/.blood/bin:${PATH}"

# Install exact pinned Blood release (installer verifies SHA256SUMS.txt fail-closed)
RUN set -eux; \
    INSTALL_TMP="$(mktemp -d)"; \
    chmod 0700 "${INSTALL_TMP}"; \
    curl -fsSL "https://github.com/anomalyco/blood/raw/v${BLOOD_VERSION}/tools/install/install.sh" \
      -o "${INSTALL_TMP}/install-blood.sh"; \
    TMPDIR="${INSTALL_TMP}" sh "${INSTALL_TMP}/install-blood.sh" \
      --version "${BLOOD_VERSION}" \
      --root /root/.blood; \
    rm -rf "${INSTALL_TMP}"; \
    blood --version

# Pre-warm ~/.cache/blood with the locked official `verify` package so first build needs zero network
COPY blood-core/package.lock /tmp/blood-prewarm/package.lock

RUN set -eux; \
    printf '%s\n' \
      'Package {' \
      '    name: "prewarm"' \
      '    version: "0.0.1"' \
      '    entry: "prewarm.main"' \
      '    test_deps: [Dep { name: "verify", source: .Blood }]' \
      '}' > /tmp/blood-prewarm/package.blood; \
    (cd /tmp/blood-prewarm && blood pkg fetch); \
    rm -rf /tmp/blood-prewarm; \
    test -d /root/.cache/blood

# ---------------------------------------------------------------------------
# Stage 3: Headless builder-slim (Cloudflare Containers / CI compile target)
# ---------------------------------------------------------------------------
FROM blood-layer AS builder-slim

COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node-runtime /usr/local/lib/node_modules /usr/local/lib/node_modules

RUN set -eux; \
    ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm; \
    ln -sf ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx; \
    node --version; \
    npm --version

COPY package.json /opt/bloodworker/package.json
COPY bin /opt/bloodworker/bin
COPY cli /opt/bloodworker/cli
COPY runtime /opt/bloodworker/runtime
COPY skills /opt/bloodworker/skills

RUN set -eux; \
    printf '#!/usr/bin/env sh\nexec node /opt/bloodworker/bin/bloodworker.mjs "$@"\n' \
      > /usr/local/bin/bloodworker; \
    printf '#!/usr/bin/env sh\nexec node /opt/bloodworker/bin/bloodworker.mjs "$@"\n' \
      > /usr/local/bin/bw; \
    printf '#!/usr/bin/env sh\nexec node /opt/bloodworker/bin/drippy.mjs "$@"\n' \
      > /usr/local/bin/drippy; \
    chmod 0755 \
      /usr/local/bin/bloodworker \
      /usr/local/bin/bw \
      /usr/local/bin/drippy \
      /opt/bloodworker/bin/bloodworker.mjs \
      /opt/bloodworker/bin/drippy.mjs; \
    chmod -R a+rX /opt/bloodworker; \
    bloodworker --version; \
    bw --version; \
    drippy --version

WORKDIR /work

# ---------------------------------------------------------------------------
# Stage 4: Default DevContainer & `bloodworker --docker` image (non-root)
# ---------------------------------------------------------------------------
FROM builder-slim AS dev

ARG INSTALL_CF_CLI=1

LABEL org.opencontainers.image.title="BloodWorker" \
      org.opencontainers.image.description="BloodWorker (Blood 0.0.25 + Cloudflare Workers) zero-friction development and build container" \
      org.opencontainers.image.url="https://bloodworker.dev" \
      org.opencontainers.image.source="https://github.com/JamesFincher/Drippy" \
      org.opencontainers.image.licenses="MIT"

# Install wrangler (with bundled workerd) and optional Cloudflare `cf` CLI
RUN set -eux; \
    npm install -g wrangler; \
    if [ "${INSTALL_CF_CLI}" = "1" ]; then \
      npm install -g cf || echo "warning: optional cf CLI install skipped" >&2; \
    fi; \
    npm cache clean --force; \
    wrangler --version

# Create non-root vscode user (uid 1000, gid 1000) and world-accessible /opt/blood, /cache/blood,
# and /tmp/bloodworker-home so arbitrary host UIDs (macOS 501, CI 1001, rootless Podman) never hit EACCES
RUN set -eux; \
    groupadd --gid 1000 vscode; \
    useradd --uid 1000 --gid 1000 -m -s /bin/bash vscode; \
    mkdir -p /cache /tmp/bloodworker-home /work; \
    cp -a /root/.blood /opt/blood; \
    cp -a /root/.cache/blood /cache/blood; \
    rm -rf /root/.blood /root/.cache/blood; \
    chown -R 1000:1000 /home/vscode /work; \
    chmod 0755 /home/vscode /cache; \
    chmod 1777 /tmp/bloodworker-home; \
    chmod -R a+rX /opt/blood /opt/bloodworker; \
    chmod -R a+rwX /cache/blood; \
    ln -sf /opt/blood/bin/blood /usr/local/bin/blood; \
    git config --system --add safe.directory '*'

ENV HOME=/home/vscode \
    BLOOD_HOME=/opt/blood \
    BLOOD_CACHE_DIR=/cache/blood \
    PATH="/opt/blood/bin:/usr/local/bin:${PATH}"

USER vscode
WORKDIR /work

RUN set -eux; \
    blood --version; \
    bloodworker --version; \
    wrangler --version; \
    wasm-ld --version; \
    test -d /cache/blood; \
    test -w /cache/blood; \
    test -d /tmp/bloodworker-home; \
    test -w /tmp/bloodworker-home

EXPOSE 8787

CMD ["bloodworker", "doctor"]
