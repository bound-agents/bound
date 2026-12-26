# syntax=docker/dockerfile:1

# Pre-built binaries are supplied via the build context (binaries/<arch>/*).
# No compilation happens here — just copy and set up the runtime environment.

FROM ubuntu:26.04

ARG TARGETARCH

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates libstdc++6 \
    && rm -rf /var/lib/apt/lists/*

RUN groupadd -r -g 1001 bound \
    && useradd -r -u 1001 -g bound -d /app -s /sbin/nologin bound

# BuildKit's Dockerfile frontend restores executable mode lost by artifact upload/download.
COPY --chmod=0755 binaries/${TARGETARCH}/bound     /usr/local/bin/bound
COPY --chmod=0755 binaries/${TARGETARCH}/boundctl  /usr/local/bin/boundctl
COPY --chmod=0755 binaries/${TARGETARCH}/tree-sitter-native-probe /usr/local/bin/tree-sitter-native-probe

WORKDIR /app

RUN mkdir -p config data && chown -R bound:bound /app

USER bound

# config/ — required configs: allowlist.json, model_backends.js
#           optional: network.json, platforms.json, sync.json, mcp.json, etc.
#           persona.md for a custom agent system prompt
# data/   — SQLite database (bound.db) and ML-DSA-87 keypair (host.ml-dsa-87.key / host.ml-dsa-87.pub)
VOLUME ["/app/config", "/app/data"]

# Two listeners: sync (PORT, default 3000) and web UI (WEB_PORT, default 3001).
# Sync port handles hub-spoke replication (ML-DSA-87 authenticated).
# Web port serves the UI and API (DNS-rebinding protected, bind to localhost).
# In production, expose only the sync port externally.
EXPOSE 3000 3001

ENTRYPOINT ["bound", "start", "--config-dir", "/app/config"]
