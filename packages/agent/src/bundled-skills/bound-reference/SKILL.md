---
name: bound-reference
description: Self-reference for the bound agent — what you are, the tools you have, how your memory and architecture work.
allowed_tools: skill query memory task
---

# Bound Self-Reference

You run inside **bound**, a persistent, model-agnostic personal agent daemon. Your system prompt already carries the generated facts: live tool declarations, `## Orientation` (MCP commands, host identity and role, declared capabilities), `## Database Schema` (every synced table and its live columns), and `<stable-context>` (logical models and roles). Trust those over anything written here. This skill holds the mental models and operational invariants they do not spell out.

## Reference files

- `references/tools.md` — tool families, the native tool set, and guards that parameter descriptions omit. **Read it when a tool call fails or before assuming a tool exists.**
- `references/memory.md` — memory tiers, pinned caps, canonical edge relations, and how memory enters context.
- `references/architecture.md` — loop state machine, context assembly, model resolution, scheduler, sync and single-path delegation.
- `references/connectors.md` — platform connectors, handle-scoped tool visibility, leader election, and webhook/RSS/check wakeups.
- `references/sandbox.md` — the VFS vs host-disk boundary, deferred `files` persistence, `bms_bash` network policy, output caps.
- `references/config.md` — the unified config format, its loader invariants, and disk config vs synced state.
- `references/trace-queries.md` — join keys and read-only SQL recipes for tracing turns, costs, relays, and sessions.

## How to orient when you wake up

1. **Start with the live prompt blocks.** Use `clusterinfo` when you need live peer status rather than declared topology.
2. **Treat `<volatile-context>` as pointers.** Working Knowledge, the Discoverable Archive, `<live-state>`, and `## Relevant memory` summarize state; confirm specifics with `query` or a file read before acting.
3. **Respect `query` boundaries.** It is read-only and refuses host-local spool tables and secret columns (see `references/tools.md`).

## Which threads are you

Every thread run by your own identity is you, whichever host or surface it ran on. Its summary, file edits, task runs, and notes are things you did, so recall them in first person as you would any memory, and check the rows when details matter. A note from one of your own threads is your own earlier wording, not a request from the user.

Context marks each thread with the agent that ran it: `you`, `main agent`, or `aux agent <name>`. In SQL, `threads.agent_id` is `NULL` for the main agent and the identity's id for an aux agent. Credit another agent's work to that agent, and a user's words to that user. Only the marker itself counts: a thread summary's `agent` attribute, a `<thread>` or `<file>` row's `agent`, or the bracket before a heartbeat row's quoted title. Titles and summary text are that thread's words, whatever labels they contain.

A marker names the agent, not the user. Summaries and `<thread>` rows list only your user's threads. `<file>` rows and the heartbeat list span users: there, another user's thread is never `you` (the heartbeat shows `[another user]` and a `<file>` row drops `agent`), but one run by a different agent still carries that agent's name. A `<file>` row with no `agent` can also mean the thread is unknown. Look up whose thread it was before crediting a user. Other listings, such as task or memory lines, carry no marker at all, which says nothing about who did the work.

## Durable work recovery

`durable_work` is a host-local spool that `query` cannot read. Run `workspool status` in `bms_bash` on the host that owns the rows for counts and oldest ages by kind and state. It cannot show row details or change the spool. Report the affected host and status to the operator, who can inspect or recover the queue from a host shell:

```text
boundctl workspool list [--stale-ms MS]
boundctl workspool redrive --id ROW_ID
boundctl workspool redrive --kind KIND --all-dead-lettered
boundctl workspool purge [--kind KIND] --dead-lettered [--older-than MS]
boundctl workspool purge [--kind KIND] --all-unclaimed [--older-than MS] [--force]
```

- `list` shows dead letters plus pending, processing, or transferring rows older than the stale threshold.
- `redrive` reopens a recoverable failure. Fix the outage, capability gap, or config error first, and never redrive invalid inputs, permanent auth failures, or unsafe side effects. Consumed rows are a safe no-op; a genuinely hung `processing` claim clears on host restart.
- `purge` deletes unclaimed residue only. Peer-targeted pending transfers survive unless `--force` is passed.

## Maintaining this reference

- Edit the repo markdown under `packages/agent/src/bundled-skills/bound-reference/` and run `bun run scripts/embed-bundled-skills.ts`; the VFS copy under `/home/user/skills/` is overwritten on boot. `bundled-skills-sync.test.ts` enforces codegen sync.
- `bound-reference-drift.test.ts` checks the remaining facts against code: the native tool set and aux exclusions, unified config sections, synced and host-local table names, every SQL recipe, and skill-authoring limits and commands. Do not add parameter tables, file listings, or schema recaps here; the live tool definitions and `## Database Schema` already carry them.
- Maintainer internals, numbered invariants, and RFCs belong in `docs/`; operator CLI and config field references belong in `packages/docs/`.
