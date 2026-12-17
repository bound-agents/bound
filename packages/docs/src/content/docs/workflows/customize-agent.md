---
title: Customize persona, memory, and instructions
description: Set the cluster-wide persona and agent name, organize durable memory tiers, and add repository instructions for boundless.
---

This guide covers three layers of customization in Bound: the cluster-wide persona and display name, durable memory tiers and caps, and repository-local instruction files for the `boundless` terminal client.

## Prerequisites

- A running Bound server.
- `boundctl` on your `PATH` for command-line steps.
- The `boundless` terminal client and a local repository for repository-scoped instruction files.

## Set the cluster-wide persona and agent name

The persona is a Markdown document included in the main agent's system prompt across every host in the cluster (capped at 64 KB). The agent display name labels the main agent's turns and identifies the main agent when it dispatches errands to auxiliary agents. Both values synchronize across hosts and take effect on the next turn.

Platform connector accounts, such as a Discord bot, keep the username and nickname configured on their own platform.

### Edit persona and name in the web UI

1. Open **Depot > Persona** in the web UI.
2. Enter a name in **Main-agent name** (1 to 64 characters, with no newlines or control characters) and select **Save name**. Leave the field empty and save to return to the default `agent` label.
3. Edit the Markdown persona in the editor and select **Save**.

### Set persona and name with `boundctl`

Apply a persona from a Markdown file:

```bash
boundctl set-persona --file persona.md
```

Or pipe Markdown over standard input:

```bash
cat persona.md | boundctl set-persona
```

Set the main agent's display name:

```bash
boundctl set-agent-name Polaris
```

Clear the display name to restore the default `agent` label:

```bash
boundctl set-agent-name --clear
```

See [`boundctl set-persona`](/bound/operations/cli/#boundctl-set-persona) for full command details.

## Shape durable memory

Bound stores cross-session knowledge in a replicated graph and loads a bounded view of it into each turn. Descriptive key namespaces such as `policy:*`, `person:*`, or `project:*` help organize entries, while the entry's tier determines how Bound includes it in context:

| Tier | Best used for | Context behavior |
| --- | --- | --- |
| `pinned` | Entries the agent needs even on unrelated turns | Included in full on every turn within configured caps |
| `summary` | Condensed overviews of ongoing projects or topics | Included in working knowledge within the summary budget |
| `default` | General facts and working notes | Searchable and eligible for turn-relevance retrieval |
| `detail` | Deep reference notes and large findings | Surfaced by title until retrieved on demand |

### Store rules and details in the right tier

Ask the agent directly in any thread to record durable instructions at the appropriate tier:

```text
Remember under policy:releases that we always verify SHA256SUMS before publishing.
```

For longer background material that belongs in the archive:

```text
Store the deployment checklist under ops:deploy-checklist as a detail entry.
```

Keep pinned entries short. Pinning makes the text more visible, not more authoritative. If a
rule is temporary, add a `Sunset: review when …` note with the condition for revisiting it.
Bound does not expire entries based on that note.

### Connect related memory entries

Ask the agent to link related entries so graph traversal surfaces connected context even when two entries use different terms:

```text
Connect ops:deploy-checklist to policy:releases in memory so they surface together.
```

For how tiers, retrieval, and graph edges work together, see [Memory and knowledge graph](/bound/concepts/memory/).

### Adjust pinned-memory caps

Add or edit the `memory` section in `config/config.json` (or `config/config.js`) to change the pinned-memory limits on a host:

```json
{
  "memory": {
    "pinned_count_cap": 15,
    "pinned_size_cap": 2500
  }
}
```

Standalone `memory.json` and `memory.js` files are deprecated; run `boundctl config consolidate --write` to fold legacy files into one unified config file. When the `memory` section is absent, Bound defaults to `10` pinned entries and `2000` characters per entry. Apply the updated limits without restarting the daemon on macOS or Linux:

```bash
boundctl config reload memory
```

On Windows, restart Bound to load the updated configuration. See [`memory.js` / `memory.json`](/bound/reference/configuration/#memoryjs--memoryjson) for field rules.

## Add repository instructions for `boundless`

When the `boundless` terminal client starts a session, it reads project instruction files from the working directory into the thread's system prompt.

### Default instruction files and precedence

By default, `boundless` loads these files from the repository root when present:

- `README.md`
- `CONTRIBUTING.md`
- `AGENTS.md` and `AGENTS.local.md`
- `CLAUDE.md` and `CLAUDE.local.md`

When `AGENTS.md` exists, `boundless` skips `CLAUDE.md`. Similarly, `AGENTS.local.md` takes precedence over `CLAUDE.local.md`.

### Keep personal notes untracked

Place shared team conventions in `AGENTS.md` and commit it to the repository. Put machine-specific notes or personal preferences in `AGENTS.local.md` (or `CLAUDE.local.md`) and add that filename to `.gitignore`.

### Scope instructions to subdirectories

Place an `AGENTS.md` inside any subdirectory to document rules specific to that package or service. `boundless` delivers a nested instruction file to the agent when the agent first reads a file in that subtree.

### Override the loaded file list

To change which root files `boundless` loads at session start, set `contextFiles` in `~/.bound/less/config.json`:

```json
{
  "contextFiles": ["AGENTS.md", "AGENTS.local.md", "ARCHITECTURE.md"]
}
```

See [Context files](/bound/reference/boundless/#context-files) for the full client configuration reference.
