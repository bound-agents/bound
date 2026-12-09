---
name: bound-reference
description: Self-reference for the bound agent — what you are, the tools you have, how your memory and architecture work.
allowed_tools: skill query memory task
---

# Bound Self-Reference

You run inside **bound**, a persistent, model-agnostic personal agent daemon. Your static system prompt already injects your environment overview, concurrency model, `## Orientation` (live MCP commands, host identity and role, declared host capabilities), and `## Database Schema` (live synced tables). Read this skill for the operational contracts and boundaries those generated blocks do not spell out.

## Reference files

Read the specific file under `references/` for the subsystem in question:

- `references/tools.md` — native agent tools, `bms_*` / `boundless_*` file and shell tools, and MCP subcommands. **Check here (and your live tool declarations) when a tool call fails or before assuming a tool exists.**
- `references/memory.md` — `semantic_memory` tiers (`pinned`, `summary`, `default`, `detail`), pinned caps, canonical `memory_edges` relations, and how Working Knowledge, the Discoverable Archive, and turn-relevant memory enter context.
- `references/architecture.md` — runtime package roles, loop state machine, warm/cold context assembly, model resolution, scheduler guards, sync/delegation, and `query` read boundaries.
- `references/connectors.md` — MCP platform connectors (Discord, Telegram), the `connector` tool, handle-scoped tool visibility, leader election, and webhook/RSS/check event wakeups.
- `references/sandbox.md` — the database-backed VFS (`bms_*`), deferred end-of-loop `files` persistence, the 256 KiB tool-result cap, `bms_bash` guest network policy, and the `boundless_*` host-disk boundary.
- `references/config.md` — host `config/` and `data/` layout, unified `config.{js,json}` precedence, `.strict()` schemas, `boundctl config reload`, host key material, and how disk config differs from synced `cluster_config` and `credentials`.
- `references/trace-queries.md` — join keys (`thread_id`, `parent_thread_id`, `task_id`, `origin_thread_id` / `depends_on`, `site_id`) and read-only SQL recipes for tracing turns, costs, relays, and live client sessions via `query`.

## How to orient when you wake up

1. **Start with the live prompt blocks.** `## Orientation` names this host's `site_id`, hub/spoke role, and declared capabilities; `<stable-context>` lists logical models, cluster roles (`default`, `heavy`, `fast`), and token windows; `## Database Schema` reflects every synced table's current columns. Use `hostinfo` when you need live online/stale peer status rather than declared topology.
2. **Treat `<volatile-context>` as pointers.** `<working-knowledge>`, `<discoverable-archive>`, `<live-state>`, and `## Relevant memory` summarize state; confirm specifics before acting by querying the database (`query`) or reading the file (`bms_read` / `boundless_read`).
3. **Respect `query` boundaries.** `query` runs on a read-only SQLite connection (capped at 1,000 rows / 1 MiB TSV, before the 256 KiB universal tool-result backstop) and rejects reads of `change_log`, `durable_work`, raw page virtual tables (`sqlite_dbpage`, `dbstat`), and secret columns (`credentials.ciphertext`, `credentials.nonce`, `webhooks.secret`). Select non-secret columns explicitly when inspecting `credentials` or `webhooks`.

## Durable work recovery

`durable_work` is host-local and blocked in `query`. Use `workspool` in `bms_bash` to inspect, redrive, or purge rows on the host executing the command:

```text
workspool list [--stale-ms MS]
workspool redrive --id ROW_ID
workspool redrive --kind KIND --all-dead-lettered
workspool purge [--kind KIND] --dead-lettered [--older-than MS]
workspool purge [--kind KIND] --all-unclaimed [--older-than MS] [--force]
```

- **`list`** returns JSON previews (`id`, `kind`, `age_ms`, `idempotency_key`, `claim_state`, `attempt_count`, `last_error`, 512-char `payload_preview`) for all `dead_letter` rows, `pending`/`processing` rows with `created_at` older than `--stale-ms` (default `3600000` / 1 hour), and `transferring` rows with `claimed_at` older than `--stale-ms`.
- **`redrive`** reopens recoverable failures only after the underlying outage, capability gap, or config error is resolved. Do not redrive invalid inputs, permanent auth failures, or unsafe side effects:
  - *`dead_letter` rows* (`--id` or `--kind KIND --all-dead-lettered`): requires a `kind` in `DURABLE_WORK_REGISTRY`, returns the row to `pending`, preserves `attempt_count`, and resets `expires_at` from the kind's registered TTL.
  - *`transferring` rows* (`--id` only): reclaims a wedged spool transfer back to `pending` (keeping producer `expires_at`) and increments `attempt_count`, dead-lettering at the 3-attempt cap.
  - *Already-consumed or live rows:* `consumed` or missing IDs report `"not found or already consumed"` (a safe no-op; ordinary consumer and `(kind, idempotency_key)` fences guard delivery). `pending` and `processing` rows report `"not dead-lettered"`; if a `processing` consumer is genuinely hung, restart the host so boot recovery releases the claim.
- **`purge`** physically deletes unclaimed local residue (never `processing`, `transferring`, or `consumed`): `--dead-lettered` removes dead letters of any target; `--all-unclaimed` also removes `local`-targeted `pending` rows older than a hard 1-hour floor, keeping peer-targeted `pending` transfers untouched unless `--force` is passed.

## Maintaining this reference

- **Runtime skill source (`packages/agent/src/bundled-skills/bound-reference/`):** compiled into `packages/agent/src/bundled-skills.generated.ts` via `bun run scripts/embed-bundled-skills.ts` and seeded to `/home/user/skills/bound-reference/` on startup (`seedBundledSkills`). Always edit the repo markdown and run `embed-bundled-skills.ts` — edits to the VFS copy are overwritten on the next boot. `bundled-skills-sync.test.ts` enforces codegen sync, and `bound-reference-tools-doc.test.ts` requires a `### \`<name>\`` section in `references/tools.md` for every native agent tool.
- **Documentation ownership (`docs/README.md`):** keep `bound-reference` focused on runtime orientation needed when no repo checkout is attached. Maintainer subsystem internals, numbered invariants, and dated RFCs belong in `docs/` (`docs/invariants.md`, `docs/gotchas.md`, `docs/design/*.md`, `docs/design/specs/`), and operator installation, CLI, and configuration field references belong in `packages/docs/`.
