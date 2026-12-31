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

Initialize configuration with the container image. Choose the preset that matches this node's role (`--hub` for a relay-only hub, or a model backend preset such as `--bedrock`, `--ollama`, or `--umans`). Replace `alice` with your operator name; `--name` sets the default web user, not the host name:

```bash
docker run --rm --entrypoint bound \
  -v /srv/bound/config:/app/config \
  -v /srv/bound/data:/app/data \
  ghcr.io/bound-agents/bound:latest \
  init --hub --name alice --config-dir /app/config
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

2. Create `/srv/bound/upgrade.sh` on the host and make it executable (`chmod +x /srv/bound/upgrade.sh`). Set `IMAGE_REPO` to the repository in the `image:` line of the `bound` service:

   ```bash
   #!/bin/sh
   set -eu

   # Deployment settings
   COMPOSE_FILE="/srv/bound/compose.yml"
   SERVICE="bound"
   CONTAINER="bound"
   BASE_REPO="ghcr.io/bound-agents/bound"
   # "bound-rollout" for the image built from Dockerfile.rollout, or "$BASE_REPO" when
   # compose.yml runs the published image directly.
   IMAGE_REPO="bound-rollout"
   # Space-separated image references to keep after they become obsolete.
   KEEP_IMAGES=""
   # The images this hook owns, its rollback image, the report of its last cleanup, and
   # the logs of containers that failed their healthcheck.
   STATE_DIR="/srv/bound/rollout"
   # How many failed-container logs to keep, the most of each log to keep (the newest
   # part), the free space to leave on the state directory's filesystem, and the most
   # seconds a log read may take.
   KEEP_LOGS=5
   LOG_MAX_KB=1024
   LOG_MIN_FREE_KB=65536
   LOG_TIMEOUT=20
   HEALTH_TIMEOUT=300

   VERSION="${BOUND_ROLLOUT_VERSION:-}"
   NEW_IMAGE="$IMAGE_REPO:$VERSION"
   OWNED="$STATE_DIR/owned-images"
   ROLLBACK_FILE="$STATE_DIR/rollback-image"
   CLEANUP_LOG="$STATE_DIR/cleanup.log"
   LOG_DIR="$STATE_DIR/failed-logs"
   ESC="$(printf '\033')"
   OUTCOME_WRITTEN=0

   # Replaces $1 with stdin only after the whole write succeeds, so a full disk keeps the
   # earlier file.
   replace_file() {
     if cat > "$1.tmp" && mv "$1.tmp" "$1"; then return 0; fi
     rm -f "$1.tmp" 2>/dev/null || true
     return 1
   }

   # Image retention needs a writable state directory. Without one the upgrade still runs
   # and reports its outcome, and cleanup waits for a later upgrade.
   RETAIN=1
   if ! { mkdir -p "$STATE_DIR" && touch "$OWNED" && [ -w "$STATE_DIR" ]; } 2>/dev/null; then
     RETAIN=0
     echo "image cleanup skipped: cannot write to $STATE_DIR" >&2
   fi
   PREV_IMAGE="$(docker inspect --format='{{.Config.Image}}' "$CONTAINER" 2>/dev/null || true)"

   # Hides the user and password in URLs such as https://user:token@host/.
   redact() {
     sed -E 's#([A-Za-z][A-Za-z0-9+.-]*://)[^/@[:space:]]+@#\1***@#g'
   }

   # Flattens text to one line without ANSI escapes or control characters.
   clean() {
     sed "s/${ESC}\[[0-9;]*[A-Za-z]//g" | tr '\n\r\t' '   ' | tr -d '\000-\037\177' | redact
   }

   json_escape() {
     sed 's/\\/\\\\/g; s/"/\\"/g'
   }

   # Writes the outcome. A failure's error is $2, cut to 700 characters, then the end of
   # $3, 2,000 characters in all. Log text is newest last, so a long $3 loses its start.
   # If the full outcome cannot be written, a short one is tried, unless an earlier
   # outcome is already in place.
   write_outcome() {
     head="$(printf '%s' "${2:-}" | clean | awk '{ printf "%s", substr($0, 1, 700) }')"
     tail="$(printf '%s' "${3:-}" | clean | awk -v max=$((1999 - ${#head})) '{
       s = $0
       if (length(s) > max) s = "..." substr(s, length(s) - max + 4)
       printf "%s", s
     }')"
     err="$(printf '%s %s' "$head" "$tail" | json_escape)"
     version="$(printf '%s' "$VERSION" | json_escape)"
     if [ "$1" = "true" ]; then
       full="$(printf '{"version":"%s","ok":true}' "$version")"
       short="$full"
     else
       full="$(printf '{"version":"%s","ok":false,"error":"%s"}' "$version" "$err")"
       short="$(printf '{"version":"%s","ok":false,"error":"upgrade failed; the hook could not write the full error"}' "$version")"
     fi
     OUTCOME_FULL=0
     if printf '%s\n' "$full" | replace_file "$BOUND_ROLLOUT_OUTCOME_FILE"; then
       OUTCOME_WRITTEN=1
       OUTCOME_FULL=1
     elif [ "$OUTCOME_WRITTEN" = 0 ]; then
       if printf '%s\n' "$short" | replace_file "$BOUND_ROLLOUT_OUTCOME_FILE"; then
         OUTCOME_WRITTEN=1
       else
         echo "could not write the rollout outcome to $BOUND_ROLLOUT_OUTCOME_FILE" >&2
       fi
     fi
     return 0
   }

   # Joins the last non-empty lines of $1 (default 3) with "; ".
   last_lines() {
     printf '%s\n' "$1" | grep -v -E '^[[:space:]]*$' | tail -n "${2:-3}" |
       awk 'NR > 1 { printf "; " } { printf "%s", $0 }'
   }

   # Saves the newest LOG_MAX_KB of the container's log where only its owner can read it,
   # keeps the newest KEEP_LOGS logs, and says where the log went. It saves nothing when
   # less than LOG_MIN_FREE_KB would stay free, and stops reading after LOG_TIMEOUT.
   save_full_log() {
     free="$(df -Pk "$STATE_DIR" 2>/dev/null | awk 'NR == 2 { print $4 }')"
     case "$free" in "" | *[!0-9]*) return 1 ;; esac
     max=$((free - LOG_MIN_FREE_KB))
     [ "$max" -le "$LOG_MAX_KB" ] || max="$LOG_MAX_KB"
     [ "$max" -gt 0 ] || return 1
     file="$LOG_DIR/$VERSION-$(date -u +%Y%m%dT%H%M%SZ).log"
     if (umask 077 && mkdir -p "$LOG_DIR" && chmod 700 "$LOG_DIR" &&
       timeout "$LOG_TIMEOUT" docker logs "$CONTAINER" 2>&1 | tail -c $((max * 1024)) > "$file"); then
       ls -1t "$LOG_DIR" | tail -n +$((KEEP_LOGS + 1)) |
         while IFS= read -r old; do rm -f "$LOG_DIR/$old"; done || true
       printf 'full log in %s' "$file"
     else
       rm -f "$file" 2>/dev/null || true
       return 1
     fi
   }

   # Records why the new container is unhealthy: its state, where its full log went, and
   # its last log lines without stack frames. The outcome is written before the log is
   # saved, and names the saved log only once the save has finished.
   report_failure() {
     state="$(docker inspect --format='status={{.State.Status}} exit={{.State.ExitCode}} health={{if .State.Health}}{{.State.Health.Status}}{{end}}' "$CONTAINER" 2>&1 || true)"
     logs="$(timeout "$LOG_TIMEOUT" docker logs --tail 200 "$CONTAINER" 2>&1 | sed "s/${ESC}\[[0-9;]*[A-Za-z]//g" | grep -v -E '^[[:space:]]*at ' || true)"
     lines="$(last_lines "$logs" 8)"
     write_outcome false "new container $NEW_IMAGE failed healthcheck: $state; could not save its full log; last log lines:" "$lines"
     if saved="$(save_full_log 2>/dev/null)"; then
       write_outcome false "new container $NEW_IMAGE failed healthcheck: $state; $saved; last log lines:" "$lines"
       # Keep the outcome true: a log the outcome does not name is removed.
       [ "$OUTCOME_FULL" = 1 ] || rm -f "${saved#full log in }"
     fi
   }

   remember_image() {
     [ "$RETAIN" = 1 ] || return 0
     # Only tagged references; `docker image ls` prints repo:<none> for untagged images.
     case "${1##*:}" in "" | "<none>" | */*) return 0 ;; esac
     grep -qxF "$1" "$OWNED" && return 0
     { cat "$OWNED"; printf '%s\n' "$1"; } | replace_file "$OWNED" && return 0
     RETAIN=0
     echo "image cleanup skipped: could not update $OWNED" >&2
   }

   fetch_image() {
     if [ "$IMAGE_REPO" = "$BASE_REPO" ]; then
       BOUND_VERSION="$1" docker compose -f "$COMPOSE_FILE" pull "$SERVICE" 2>&1
     else
       BOUND_VERSION="$1" docker compose -f "$COMPOSE_FILE" build --pull "$SERVICE" 2>&1
     fi
   }

   roll_back() {
     [ -n "$PREV_IMAGE" ] || return 0
     if [ "$IMAGE_REPO" = "$BASE_REPO" ]; then build=""; else build="--build"; fi
     BOUND_VERSION="${PREV_IMAGE##*:}" docker compose -f "$COMPOSE_FILE" up -d $build --no-deps "$SERVICE" || true
   }

   contains() {
     case " $1 " in *" $2 "*) return 0 ;; esac
     return 1
   }

   # Removes owned images that are no longer needed. Keeps the new and rollback releases,
   # KEEP_IMAGES, and every image a container uses, running or stopped.
   retire_obsolete_images() {
     echo "cleanup after upgrade to $VERSION at $(date -u +%Y-%m-%dT%H:%M:%SZ)"
     active="$(docker inspect --format='{{.Config.Image}}' "$CONTAINER")" || return 1
     if [ "$active" != "$NEW_IMAGE" ]; then
       echo "skipped: $CONTAINER runs $active, expected $NEW_IMAGE"
       return 0
     fi
     if [ -z "$ROLLBACK_IMAGE" ]; then
       echo "skipped: the image before this upgrade is unknown"
       return 0
     fi
     repos="$(printf '%s|%s' "$IMAGE_REPO" "$BASE_REPO" | sed 's/[.]/\\./g')"
     if grep -v -x -E "($repos):[A-Za-z0-9_][A-Za-z0-9_.-]*" "$OWNED" | grep -q .; then
       echo "skipped: $OWNED lists images outside $IMAGE_REPO and $BASE_REPO"
       return 0
     fi
     containers="$(docker ps -aq)" || return 1
     protected=""
     for c in $containers; do
       protected="$protected $(docker inspect --format='{{.Image}}' "$c")" || return 1
     done
     for ref in $NEW_IMAGE $ROLLBACK_IMAGE $KEEP_IMAGES; do
       protected="$protected $(docker image inspect --format='{{.Id}}' "$ref" 2>/dev/null || true)"
     done
     keep_versions="$VERSION ${ROLLBACK_IMAGE##*:}"
     kept=""
     rc=0
     while IFS= read -r ref; do
       [ -n "$ref" ] || continue
       # An owned image that no longer exists drops out of the record.
       id="$(docker image inspect --format='{{.Id}}' "$ref" 2>/dev/null </dev/null)" || continue
       if contains "$keep_versions" "${ref##*:}" || contains "$KEEP_IMAGES" "$ref" || contains "$protected" "$id"; then
         kept="$kept$ref
   "
       elif err="$(docker image rm "$ref" 2>&1 >/dev/null </dev/null)"; then
         echo "removed: $ref"
       else
         echo "failed: $ref: $(last_lines "$err" | redact)"
         kept="$kept$ref
   "
         rc=1
       fi
     done < "$OWNED"
     if ! printf '%s' "$kept" | replace_file "$OWNED"; then
       echo "failed: could not update $OWNED; it keeps its earlier list"
       rc=1
     fi
     return "$rc"
   }

   # Drop untagged entries, such as the repo:<none> lines of `docker image ls`.
   if [ "$RETAIN" = 1 ] && grep -q -E '^[[:space:]]*$|:$|:<none>$' "$OWNED"; then
     if ! grep -v -E '^[[:space:]]*$|:$|:<none>$' "$OWNED" | replace_file "$OWNED"; then
       RETAIN=0
       echo "image cleanup skipped: could not update $OWNED" >&2
     fi
   fi

   case "$VERSION" in
     "" | [!A-Za-z0-9_]* | *[!A-Za-z0-9_.-]*)
       write_outcome false "refusing to deploy invalid version \"$VERSION\""
       exit 0
       ;;
   esac

   # The release kept for rollback. Rerunning the hook for the deployed version keeps the
   # rollback image of the upgrade that deployed it; the file holds "deployed rollback".
   ROLLBACK_IMAGE="$PREV_IMAGE"
   if [ "$PREV_IMAGE" = "$NEW_IMAGE" ]; then
     ROLLBACK_IMAGE=""
     if read -r deployed previous 2>/dev/null < "$ROLLBACK_FILE" && [ "$deployed" = "$NEW_IMAGE" ]; then
       ROLLBACK_IMAGE="$previous"
     fi
   fi

   # Record what this deployment owns before building or pulling anything.
   remember_image "$NEW_IMAGE"
   [ "$IMAGE_REPO" = "$BASE_REPO" ] || remember_image "$BASE_REPO:$VERSION"
   case "$PREV_IMAGE" in
     "$IMAGE_REPO":*)
       remember_image "$PREV_IMAGE"
       [ "$IMAGE_REPO" = "$BASE_REPO" ] || remember_image "$BASE_REPO:${PREV_IMAGE##*:}"
       ;;
   esac

   if ! out="$(fetch_image "$VERSION")"; then
     write_outcome false "could not fetch $NEW_IMAGE:" "$(last_lines "$out")"
     exit 0
   fi

   if ! out="$(BOUND_VERSION="$VERSION" docker compose -f "$COMPOSE_FILE" up -d --no-deps "$SERVICE" 2>&1)"; then
     write_outcome false "docker compose up failed for $NEW_IMAGE:" "$(last_lines "$out")"
     roll_back
     exit 0
   fi

   # Wait for the new container to report healthy. The first boot of a new release can run
   # schema migrations before the web server answers.
   i=0
   while [ "$i" -lt $((HEALTH_TIMEOUT / 2)) ]; do
     status="$(docker inspect --format='{{.State.Health.Status}}' "$CONTAINER" 2>/dev/null || echo starting)"
     if [ "$status" = "healthy" ]; then
       write_outcome true
       # The outcome is final before cleanup starts, so a cleanup failure cannot change it.
       if [ "$RETAIN" = 1 ]; then
         [ -z "$ROLLBACK_IMAGE" ] || printf '%s %s\n' "$NEW_IMAGE" "$ROLLBACK_IMAGE" | replace_file "$ROLLBACK_FILE" ||
           echo "could not record the rollback image in $ROLLBACK_FILE" >&2
         retire_obsolete_images > "$CLEANUP_LOG" 2>&1 || echo "image cleanup failed; see $CLEANUP_LOG" >&2
       fi
       exit 0
     fi
     sleep 2
     i=$((i + 1))
   done

   # Roll back to the previous image if the new container never became healthy. Write the
   # failure first: the restored daemon reads it at boot and halts the rollout. Saving the
   # failed container's log comes before the rollback, because the rollback replaces the
   # container, and LOG_TIMEOUT bounds how long it can delay it.
   report_failure || true
   roll_back
   ```

   Bound treats an outcome file it cannot parse as a failed upgrade: it logs a warning with the
   path and parse error, halts the rollout, and deletes the file. A failed outcome names the
   container's state, where its full log was saved, and its newest log lines without stack frames,
   so the rollout halt shows the error that stopped the new release.

   The hook writes each outcome to a temporary file and moves it into place only after the whole
   write succeeds, so a full disk never leaves an empty or partial outcome. If the full outcome
   does not fit, the hook writes a short one that says the upgrade failed without the error text.
   If even that fails, the hook prints `could not write the rollout outcome` to its own output and
   still rolls back; with no outcome file, the host stays `upgrading` until the 30-minute limit
   halts the rollout.

   The halt, including those log lines, is copied into the cluster's rollout state, which every
   host replicates and which the rollout advisory shows. The hook hides credentials in URLs
   (`https://user:token@host` becomes `https://***@host`) but no other secret a log line prints.
   The full log stays on this host in `/srv/bound/rollout/failed-logs`: the directory is readable
   only by its owner, each log is mode `600`, and the hook keeps the newest `KEEP_LOGS` of them.
   The hook saves the log after it writes the failed outcome and before it rolls back. It keeps
   the newest `LOG_MAX_KB` of each log, stops reading after `LOG_TIMEOUT` seconds, and saves
   nothing when less than `LOG_MIN_FREE_KB` would stay free. If the log cannot be saved, the
   outcome says so and the rollback goes ahead.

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

### Retire old images

Each upgrade builds or pulls a new image, and Docker keeps the old ones until something removes them. Once the new container passes its healthcheck, `upgrade.sh` removes the images it owns that are no longer needed. The hook owns the references listed in `/srv/bound/rollout/owned-images`: each image it builds or pulls, and the image the container ran before an upgrade. It records only tagged references and drops untagged entries such as `repo:<none>`.

Cleanup keeps these images:

- **Rollback:** The new release and the release the container ran before the upgrade, including the base image of each derived image. The hook stores that rollback image in `/srv/bound/rollout/rollback-image`, so rerunning it for the version already deployed keeps the older release.
- **Pins:** Every reference in `KEEP_IMAGES`.
- **Containers:** Any image a container uses, running or stopped.

The hook deletes each obsolete image with `docker image rm`, without `--force`, and leaves images it does not own alone. It skips cleanup when the container runs a different image than the one it deployed, when the rollback image is unknown, or when `owned-images` lists a reference outside `IMAGE_REPO` and `BASE_REPO`. A failed upgrade removes nothing, so its rollback image is still on disk. The hook refuses a version that is empty or not a valid image tag before it records or fetches anything.

Cleanup starts after the hook writes its outcome, so a cleanup failure leaves a successful rollout recorded as successful. Each run replaces `/srv/bound/rollout/cleanup.log` with one line per removed or failed image, or the reason it skipped. A reference that fails to delete stays in `owned-images`, and the next upgrade retries it. The hook replaces `owned-images` and `rollback-image` only after a complete write; if a write fails, for example on a full disk, the old file stays and the hook reports it in `cleanup.log` or its own output. When it cannot create or write `/srv/bound/rollout`, it skips cleanup, says so in its output, and still upgrades and writes the outcome.

#### Adopt retention on an existing installation

1. Replace `/srv/bound/upgrade.sh` with the script above, keeping your values for the settings at the top. If `compose.yml` runs a published image directly, set `IMAGE_REPO` to that image's repository, such as `IMAGE_REPO="$BASE_REPO"`; with the default `bound-rollout`, the running image is never the one the hook expects, and every cleanup is skipped. The next rollout runs the script.
2. Add any image to keep indefinitely, such as a version another tool pins, to `KEEP_IMAGES`.
3. Optional: To retire releases that earlier upgrades left behind, list the tagged images in both repositories:

   ```bash
   docker image ls --filter dangling=false --format '{{.Repository}}:{{.Tag}}' bound-rollout > bound-images
   docker image ls --filter dangling=false --format '{{.Repository}}:{{.Tag}}' ghcr.io/bound-agents/bound >> bound-images
   ```

4. Remove every line for an image another deployment on this host uses, then install the list:

   ```bash
   sudo mkdir -p /srv/bound/rollout
   sudo cp bound-images /srv/bound/rollout/owned-images
   ```

5. After the next successful upgrade, read `/srv/bound/rollout/cleanup.log` and compare `docker system df` with its earlier output.

#### Limits

- **Shared repositories:** The hook protects other deployments' images only while a container uses them. If two deployments on one host build or pull the same repository, one deployment's cleanup can remove a release the other keeps for rollback. Give each deployment its own `IMAGE_REPO` and `STATE_DIR`, or list the other deployment's rollback image in `KEEP_IMAGES`.
- **Pins:** A `KEEP_IMAGES` entry keeps only that reference. Pinning `bound-rollout:0.0.280` keeps the derived image and the layers it shares with its base, but not the `ghcr.io/bound-agents/bound:0.0.280` tag, so rebuilding the pin pulls the base again. Pin both references to keep the base tag.

#### Tags and build cache

Removing a tag frees the layers that no other image shares. Building `Dockerfile.rollout` also leaves build cache, which `docker image ls` does not list and the hook does not remove. `docker system df` reports images and build cache separately, and `docker builder du` itemizes the cache. `docker builder prune` clears build cache for every build on the host, so run it only when no other build relies on that cache.

## Related pages

- [Run Bound as a service](/bound/operations/run-as-service/)
- [Configure a multi-host cluster](/bound/operations/multi-host/)
- [CLI and operations](/bound/operations/cli/)
- [Security, sandboxes, and filesystems](/bound/concepts/security-boundaries/)
