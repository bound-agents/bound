# Memory Reference

Memory lives in the synced `semantic_memory` and `memory_edges` tables, partitioned by `agent_id` (`NULL` for the main agent, the identity's id for each aux). Aux agents are walled to their own namespace; the main agent can pass `agent_name` to reach an active aux identity's namespace.

## Tiers

Tier, not key naming, decides how an entry is surfaced. Key prefixes such as `_standing:` or `_feedback:` never auto-pin; pass `tier: "pinned"` explicitly.

- **`pinned`** — full bodies render in `<working-knowledge>` every turn and survive compaction. For operating rules, corrections, and policy pointers.
- **`summary`** — a parent gloss over child entries. Connecting a `summarizes` edge demotes a `default` target to `detail`; removing the last such edge, or forgetting the parent, restores the children to `default`.
- **`default`** — surfaced by turn relevance, recency, and graph traversal; candidates for consolidation.
- **`detail`** — listed by key in `<discoverable-archive>`.

`store` without `tier` keeps an existing entry's tier, so demotion needs an explicit lower tier.

## Pinned caps

Two per-namespace caps come from the `memory` config section: a count cap on pinned entries and a size cap on each pinned value. Updating an already-pinned entry does not consume a slot, and demotion is always allowed. `_heartbeat_instructions` and `_consolidation_instructions` are exempt from the count cap but must fit the size cap at any tier. When you hit a cap, shorten, consolidate, demote, or forget an existing pinned entry.

## Edges

`connect` writes a directed, weighted edge. SQLite triggers enforce the canonical relations:

`related_to, informs, supports, extends, complements, contrasts-with, competes-with, cites, summarizes, synthesizes`

Put free-text qualifiers in `context`, never in `relation`. Link new entries with one or two edges so traversal and turn-relevant retrieval can reach them.

## How memory reaches context

For the main agent:

- **`<working-knowledge>`** (stable prefix) — pinned bodies plus a bounded number of summary glosses; overflow summaries list by key in the archive. `<working-knowledge-updates>` on the varying tail flags mid-thread changes.
- **`<discoverable-archive>`** (stable prefix) — key-only catalog of detail entries, clustered as it grows.
- **`## Relevant memory — matched to this turn`** (varying tail) — keyword and graph matches drawn from every tier, skipping entries already rendered in full.

`search` returns short snippets. Read full bodies with `query` against `semantic_memory` filtered by `deleted = 0` and namespace, and confirm exact values before acting on them.
