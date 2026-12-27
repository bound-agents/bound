---
title: Run Bound in a container
description: Deploy Bound as an always-on Docker container with persistent local storage, reverse-proxy guidance, and automated rollouts.
---

Use this guide to run Bound as a persistent container on Linux using the official multi-architecture image (`linux/amd64` and `linux/arm64`). The same image runs a standalone node, a hub, or a spoke depending on your `config/` files.

## Prerequisites

- Docker Engine with Docker Compose v2 on an `amd64` or `arm64` Linux host
- Local disk storage for Bound's database (never a network filesystem)
- Credentials for any model backends configured on this node

## Image overview

Each release publishes multi-architecture images to GitHub Container Registry:

- `ghcr.io/bound-agents/bound:<version>` (for example, `ghcr.io/bound-agents/bound:0.0.280`)
- `ghcr.io/bound-agents/bound:<major>.<minor>`
- `ghcr.io/bound-agents/bound:latest`

### Verify an image by digest

Install and authenticate the [GitHub CLI](https://cli.github.com/), then resolve the image tag to its immutable **multi-architecture index digest**. The attestation covers the index, not a selected platform's manifest inside it: a `linux/amd64` or `linux/arm64` digest extracted from inside the index will not verify against the index attestation. Set `VERSION` to an attested release version:

```bash
IMAGE=ghcr.io/bound-agents/bound
VERSION=0.0.346
DIGEST=$(docker buildx imagetools inspect "$IMAGE:$VERSION" --format '{{.Manifest.Digest}}')
gh attestation verify "oci://$IMAGE@$DIGEST" --repo bound-agents/bound --bundle-from-oci --signer-workflow bound-agents/bound/.github/workflows/release.yml --deny-self-hosted-runners
```

Stop if verification fails. Pull `"$IMAGE@$DIGEST"` to keep the verified image fixed even if a moving tag changes. To verify the exact release commit, add `--source-digest` with a trusted full commit SHA. The per-architecture tags (`v<VERSION>-amd64` and `v<VERSION>-arm64`) carry separate attestations for their own platform image digests. Resolve either *tag* to its digest and verify it using the same command; do not use a platform digest extracted from inside the multi-architecture index.

Runtime conventions built into the image:

| Setting | Value | Notes |
| --- | --- | --- |
| Bundled binaries | `bound`, `boundctl` | Compiled release binaries installed in `/usr/local/bin/` |
| Runtime user | `bound` (UID `1001`, GID `1001`) | Non-root user; host bind mounts must be readable/writable by UID `1001` |
| Entrypoint | `bound start --config-dir /app/config` | Working directory is `/app` |
| Config mount | `/app/config` | Holds `config.js` or `config.json` (or deprecated standalone section files) and OAuth token stores |
| Data mount | `/app/data` | Holds `bound.db` (SQLite WAL), host keypair (`host.ml-dsa-87.key` and `.pub`), `bound.pid`, and rollout state |
| Sync port | `3000` (`PORT`, `BIND_HOST`) | WebSocket sync (`/sync/ws`) and webhook ingress (`/webhook/:name`) |
| Web port | `3001` (`WEB_PORT`, `WEB_BIND_HOST`) | Web UI, HTTP API (`/api/*`), and Responses API (`/v1/responses`) |

:::caution[Use local storage for `/app/data`]
Bound runs SQLite in WAL mode. Mount `/app/data` on a local volume or local host directory. Never place `/app/data` on NFS, SMB, or another network filesystem, because WAL shared-memory locking can corrupt the database.
:::

## 1. Prepare host directories and configuration

Create the deployment directory and set ownership to UID/GID `1001`:

```bash
sudo mkdir -p /srv/bound/config /srv/bound/data
sudo chown -R 1001:1001 /srv/bound/config /srv/bound/data
```

Initialize configuration with the container image. Choose the preset that matches this node's role (`--hub` for a relay-only hub, or a model backend preset such as `--bedrock`, `--ollama`, or `--umans`):

```bash
docker run --rm --entrypoint bound \
  -v /srv/bound/config:/app/config \
  -v /srv/bound/data:/app/data \
  ghcr.io/bound-agents/bound:latest \
  init --hub --name bound-node --config-dir /app/config
```

Edit `/srv/bound/config/config.js` (or `config.json`) to configure `allowlist`, `models`, and any optional sections (`sync`, `keyring`, `mcp`, `platforms`). Standalone per-section files are deprecated; run `boundctl config consolidate --write` to migrate legacy files. For a spoke, add `--with-sync` to `init` and populate the `sync` and `keyring` sections per [Configure a multi-host cluster](/bound/operations/multi-host/).

## 2. Create `compose.yml`

Save `/srv/bound/compose.yml`:

```yaml
services:
  bound:
    image: ghcr.io/bound-agents/bound:${BOUND_VERSION:-latest}
    container_name: bound
    restart: unless-stopped
    stop_grace_period: 30s
    environment:
      # Sync listener: bind 0.0.0.0 so peers and webhooks can reach port 3000.
      # Omit or set to localhost on a standalone node that does not accept inbound sync.
      BIND_HOST: "0.0.0.0"
      PORT: "3000"
      # Web UI and API: bind all interfaces inside the container so Docker can forward
      # traffic, while pinning the published host port to 127.0.0.1:3001 below.
      WEB_BIND_HOST: "0.0.0.0"
      WEB_PORT: "3001"
      BOUND_ALLOW_UNSAFE_WEB_BIND: "1"
      # Add provider credentials as needed (or load them via env_file).
      # AWS_REGION: "us-east-1"
    ports:
      # Expose sync/webhooks on the host interface (or bind to a private/tailnet IP).
      - "3000:3000"
      # Keep the unauthenticated web UI bound to host loopback only.
      - "127.0.0.1:3001:3001"
    volumes:
      - /srv/bound/config:/app/config
      - /srv/bound/data:/app/data
    healthcheck:
      test:
        [
          "CMD",
          "bash",
          "-c",
          'exec 3<>/dev/tcp/127.0.0.1/3001 && printf "GET /api/status HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n" >&3 && head -n 1 <&3 | grep -q "200"',
        ]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 15s
```

:::danger[Protect the web UI and sync ports]
Setting `WEB_BIND_HOST=0.0.0.0` with `BOUND_ALLOW_UNSAFE_WEB_BIND=1` is required when Docker publishes port `3001` from inside the container, because host-to-container port forwarding crosses the container's network namespace. Always bind the host side to `127.0.0.1:3001:3001` (or an internal reverse-proxy network) so the unauthenticated web API is never exposed on a public interface. Restrict port `3000` with a firewall or reverse proxy to known peers and webhook senders.
:::

Mount `/srv/bound/config:/app/config:ro` if this node stores no OAuth token files (`mcp-auth.json`, `chatgpt-auth.json`, `copilot-auth.json`) inside `config/`. Keep it writable when OAuth backends or OAuth MCP servers run on this node.

## 3. Start and verify

Start the container:

```bash
docker compose -f /srv/bound/compose.yml up -d
```

`up` uses the `latest` image unless `BOUND_VERSION` is set. Once Bound is deployed, set
`BOUND_VERSION` to the release you want whenever you run `up`, or it can replace the container with an
older cached image. To start a stopped container without replacing it, use `start bound` instead.

Confirm the container reports `healthy` and inspect its logs:

```bash
docker compose -f /srv/bound/compose.yml ps
docker compose -f /srv/bound/compose.yml logs --tail 50 bound
```

Check the HTTP status endpoint from the host:

```bash
curl -s http://127.0.0.1:3001/api/status
```

A healthy node returns JSON with `host_info.uptime_seconds` and `host_info.active_loops`.

## Operate a containerized node

### Run `boundctl`

Run `boundctl` inside the running container. Because the container working directory is `/app`, default `config/` and `data/` paths resolve to `/app/config` and `/app/data`:

```bash
docker compose -f /srv/bound/compose.yml exec bound boundctl sync-status
docker compose -f /srv/bound/compose.yml exec bound boundctl config reload all
```

With a Docker-published web port, Bound sees the connection as coming from a non-loopback peer,
even if the host port is bound to `127.0.0.1`. The web UI can show rollout status, but changes
return HTTP `403`. From the Compose project directory, run `docker compose exec bound boundctl rollout ...`
to manage the rollout inside the container. See [`boundctl rollout`](/bound/operations/cli/#roll-out-a-release-across-the-cluster).

### Signals and configuration reload

- **Graceful shutdown:** `docker compose stop` sends `SIGTERM`. Bound flushes state, closes listeners, and exits `0`. `stop_grace_period: 30s` gives active operations time to finish before Docker sends `SIGKILL`.
- **Hot reload:** Send `SIGHUP` to reload configuration files without restarting the container:

```bash
docker compose -f /srv/bound/compose.yml kill -s HUP bound
```

### Reverse proxy setup

Place a TLS-terminating reverse proxy (such as Caddy or nginx) in front of a container that accepts remote sync connections, webhooks, or authenticated web access:

- **Sync and webhooks (`:3000`):** Forward WebSocket upgrades on `/sync/ws` and HTTP POST requests on `/webhook/:name`. Use long read/idle timeouts on `/sync/ws` so persistent peer connections stay open.
- **Web UI and API (`:3001`):** Require authentication at the proxy (for example, SSO, client certificates, or a private tailnet). Forward WebSocket upgrades on `/ws` and set the upstream `Host` header to `localhost:3001` so Bound's DNS-rebinding check accepts proxied requests.

If your reverse proxy rewrites `Host`, it must send the browser-facing host and port in `X-Forwarded-Host`. Configure the proxy to set this header rather than trusting a client-supplied value. Without it, browser API requests and WebSocket connections receive `403 Forbidden` after upgrading. Caddy sets `X-Forwarded-Host` by default.

Example Caddyfile fragment for the sync endpoint and an authenticated web endpoint:

```text
sync.example.com {
    reverse_proxy 127.0.0.1:3000
}

bound.example.com {
    # Add your authentication middleware here before proxying.
    reverse_proxy 127.0.0.1:3001 {
        header_up Host localhost:3001
    }
}
```

## Automated cluster rollouts with `BOUND_ROLLOUT_HOOK`

A containerized node cannot replace its own binary during a `boundctl rollout set <version>` upgrade. Instead, set `BOUND_ROLLOUT_HOOK` so Bound delegates container recreation to a helper process that outlives the container. The hook runs only after the target passes the host's [rollout trust check](/bound/operations/run-as-service/#what-a-host-will-install). See [Hosts that cannot replace their own binary](/bound/operations/run-as-service/#hosts-that-cannot-replace-their-own-binary) for the hook's environment variables and outcome file.

The official `ghcr.io/bound-agents/bound` image ships minimal runtime dependencies (`ca-certificates` and `libstdc++6`) to keep image size and attack surface small. Because `BOUND_ROLLOUT_HOOK` invokes `docker run` from inside the container, build a derived image that adds the `docker` CLI binary.

1. Save `/srv/bound/Dockerfile.rollout` alongside `compose.yml`:

   ```dockerfile
   ARG BOUND_VERSION=latest
   FROM ghcr.io/bound-agents/bound:${BOUND_VERSION}
   COPY --from=docker:cli /usr/local/bin/docker /usr/local/bin/docker
   ```

2. Create `/srv/bound/upgrade.sh` on the host and make it executable (`chmod +x /srv/bound/upgrade.sh`):

   ```bash
   #!/bin/sh
   set -eu

   IMAGE="ghcr.io/bound-agents/bound:${BOUND_ROLLOUT_VERSION}"
   COMPOSE_FILE="/srv/bound/compose.yml"
   PREV_IMAGE="$(docker inspect --format='{{.Config.Image}}' bound 2>/dev/null || true)"

   write_outcome() {
     ok="$1"
     # Strip ANSI escapes and control characters, then JSON-escape backslashes and quotes,
     # so docker's colored error output cannot corrupt the outcome file.
     err="$(printf '%s' "${2:-}" | sed 's/\x1b\[[0-9;]*[A-Za-z]//g' | tr -d '\000-\037\177' | sed 's/\\/\\\\/g; s/"/\\"/g')"
     tmp="${BOUND_ROLLOUT_OUTCOME_FILE}.tmp"
     if [ "$ok" = "true" ]; then
       printf '{"version":"%s","ok":true}\n' "$BOUND_ROLLOUT_VERSION" > "$tmp"
     else
       printf '{"version":"%s","ok":false,"error":"%s"}\n' "$BOUND_ROLLOUT_VERSION" "$err" > "$tmp"
     fi
     mv "$tmp" "$BOUND_ROLLOUT_OUTCOME_FILE"
   }

   # Build the derived rollout image (pulling the new base tag) and recreate the container.
   if ! BOUND_VERSION="$BOUND_ROLLOUT_VERSION" docker compose -f "$COMPOSE_FILE" build --pull bound; then
     write_outcome false "docker compose build failed for $IMAGE"
     exit 0
   fi

   if ! BOUND_VERSION="$BOUND_ROLLOUT_VERSION" docker compose -f "$COMPOSE_FILE" up -d --no-deps bound; then
     write_outcome false "docker compose up failed"
     exit 0
   fi

   # Wait up to 300 seconds for the new container to report healthy. The first boot of a
   # new release can run schema migrations before the web server answers.
   i=0
   while [ "$i" -lt 150 ]; do
     status="$(docker inspect --format='{{.State.Health.Status}}' bound 2>/dev/null || echo starting)"
     if [ "$status" = "healthy" ]; then
       write_outcome true
       exit 0
     fi
     sleep 2
     i=$((i + 1))
   done

   # Roll back to the previous image if the new container never became healthy. Write the
   # failure first: the restored daemon reads it at boot and halts the rollout.
   write_outcome false "new container failed healthcheck"
   if [ -n "$PREV_IMAGE" ]; then
     PREV_TAG="${PREV_IMAGE##*:}"
     BOUND_VERSION="$PREV_TAG" docker compose -f "$COMPOSE_FILE" up -d --build --no-deps bound || true
   fi
   ```

   Bound treats an outcome file it cannot parse as a failed upgrade: it logs a warning with the
   path and parse error, halts the rollout, and deletes the file.

3. Find the host's Docker socket GID (`stat -c '%g' /var/run/docker.sock`) and update the `bound` service in `/srv/bound/compose.yml` to build `Dockerfile.rollout`, add that GID via `group_add` so the non-root `bound` user (UID `1001`) can talk to `/var/run/docker.sock`, mount the socket, and set `BOUND_ROLLOUT_HOOK`:

   ```yaml
   services:
     bound:
       build:
         context: .
         dockerfile: Dockerfile.rollout
         args:
           BOUND_VERSION: ${BOUND_VERSION:-latest}
       image: bound-rollout:${BOUND_VERSION:-latest}
       group_add:
         # Replace with the GID from: stat -c '%g' /var/run/docker.sock
         - "${DOCKER_GID:?Set DOCKER_GID to the docker socket GID}"
       environment:
         BOUND_ROLLOUT_HOOK: >-
           docker run -d --rm
           -v /var/run/docker.sock:/var/run/docker.sock
           -v /srv/bound:/srv/bound
           -v /srv/bound/data:/app/data
           -e BOUND_ROLLOUT_VERSION
           -e BOUND_ROLLOUT_TAG
           -e BOUND_ROLLOUT_OUTCOME_FILE
           docker:cli sh /srv/bound/upgrade.sh
       volumes:
         - /srv/bound/config:/app/config
         - /srv/bound/data:/app/data
         - /var/run/docker.sock:/var/run/docker.sock
   ```

:::caution[Docker socket access]
Mounting `/var/run/docker.sock` grants container-management privileges on the host. Use `BOUND_ROLLOUT_HOOK` only on hosts where that trust boundary is acceptable, or upgrade the container manually with `BOUND_VERSION=<version> docker compose up -d`.
:::

## Related pages

- [Run Bound as a service](/bound/operations/run-as-service/)
- [Configure a multi-host cluster](/bound/operations/multi-host/)
- [CLI and operations](/bound/operations/cli/)
- [Security, sandboxes, and filesystems](/bound/concepts/security-boundaries/)
