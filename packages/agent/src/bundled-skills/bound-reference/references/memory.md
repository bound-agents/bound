# Memory Reference

Your memory lives in the synced `semantic_memory` and `memory_edges` tables,
partitioned by `agent_id` (`NULL` for the main agent, `<agents.id>` for each
auxiliary identity). Operate on it with the `memory` tool: auxiliary agents are
walled to their own namespace, while the main agent can pass `agent_name` to
read or write an active auxiliary identity's namespace.

## Tiers

`memory.store` takes an optional `tier` (default `"default"` on creation;
omitted on update preserves the entry's existing tier). Tier — not key naming —
governs how an entry is stored and surfaced:

- **`pinned`** — durable across context compaction; full bodies render in
  `<working-knowledge>` every turn. Use for operational rules, feedback
  corrections, policy pointers, and explicit pins.
- **`summary`** — parent entry summarizing child entries. Connecting a
  `summarizes` edge auto-demotes a `default`-tier target to `detail`; removing
  the last `summarizes` edge or forgetting the `summary` parent restores
  `detail` children to `default`.
- **`default`** — ordinary entries surfaced by turn relevance, recency, and
  graph traversal; candidates for scheduled consolidation.
- **`detail`** — background detail whose keys list in `<discoverable-archive>`.

The historical `_standing:` / `_feedback:` / `_policy:` prefixes do not auto-pin
entries — pass `tier: "pinned"` explicitly.

## Pinned-memory caps

`memory.store` (and operator curation via `/api/memory` and `boundctl memory`)
enforces two per-namespace caps configured under `memory` in `config.{js,json}`
(legacy `memory.{js,json}`), defaulting to `pinned_count_cap = 10` and
`pinned_size_cap = 2000` characters:

- **Count cap** — creating a new pinned entry or promoting a non-pinned entry to
  `pinned` fails once the namespace reaches `pinned_count_cap`. Updating an
  entry that is already `pinned` does not consume another slot.
- **Size cap** — any `pinned` write whose `value` exceeds `pinned_size_cap`
  characters is rejected. Non-pinned tiers have no per-entry character cap,
  except for the system keys (`_heartbeat_instructions`,
  `_consolidation_instructions`), whose `value` is checked against
  `pinned_size_cap` regardless of tier.

**Demotion is allowed even when over cap** (except that `_heartbeat_instructions`
and `_consolidation_instructions` must still fit within `pinned_size_cap` on
demotion too): pass an explicit lower `tier` (`"summary"`, `"default"`, or
`"detail"`) to `memory.store` — do not omit `tier`, because omitting it keeps
the existing `"pinned"` tier. When you hit a cap, shorten, consolidate, demote,
or `forget` an existing pinned entry. Those two system keys are also exempt from
`pinned_count_cap`.

## Key conventions

Keys are free-form within `(agent_id, key)`, and consistent colon-delimited
prefixes keep the graph and consolidation passes organized: `_standing:*`
(operating rules), `_feedback:correction:*` (logged corrections), `_outcome:*`
(run outcomes), `curiosity:*` and `research:*` (investigations), `_summary:*`
(consolidation summaries), `person:*` (user preferences), and `bound:*` /
`bound_issue:*` (repository tracking).

## Edges

`memory.connect` creates or updates a directed edge in `memory_edges` (`weight`
0–10, default `1.0`). SQLite triggers enforce the 10 canonical `relation` values:

`related_to, informs, supports, extends, complements, contrasts-with,
competes-with, cites, summarizes, synthesizes`

Put free-text qualifiers in `context`, never in `relation`. Link new entries
with 1–2 edges so graph traversal (`traverse`, `neighbors`) and turn-relevant
retrieval can reach them.

## How memory reaches your context

Main-agent context assembly (`agent_id IS NULL`) renders memory in three places:

- **Working Knowledge (`<working-knowledge>`, stable prompt prefix)** — full
  `pinned` bodies plus up to 50 `summary` glosses (`<working-knowledge-updates>`
  on the varying tail marks mid-thread deltas). Summaries beyond 50 spill as
  key-only `<older-summaries>` entries inside `<discoverable-archive>`.
- **Discoverable Archive (`<discoverable-archive>`, stable prompt prefix)** —
  key-only catalog of `detail` entries (flat, clustered, or top-`M` per cluster
  as archive size grows).
- **Relevant memory (`## Relevant memory — matched to this turn`, varying
  tail)** — up to 15 keys matched to the current turn by keyword and graph
  traversal across all tiers, excluding entries already rendered in full in
  Working Knowledge.

`memory search` returns up to 20 FTS5 matches with 100-character snippets. To
read a full entry body, run `query` against `semantic_memory` filtered by
`deleted = 0` and namespace (`agent_id IS NULL` for main-agent memory). Treat
rendered summaries and snippets as pointers — confirm exact values in SQLite
before acting on specifics.
