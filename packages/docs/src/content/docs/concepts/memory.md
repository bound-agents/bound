---
title: Memory and knowledge graph
description: How Bound organizes durable knowledge and selects a limited memory view for each turn.
---

Bound stores durable memory entries in a replicated knowledge graph. The graph is larger
than any one model prompt, so Bound selects a limited view of it when preparing each turn.
That context model keeps durable knowledge available without loading every stored entry body
into every prompt.

## Entries and keys

A memory entry contains a key, content, and a tier. Descriptive key namespaces such as
`curiosity:*` or `person:*` help organize entries, while the tier alone sets how prominently
the entry appears: it is the pinning and context-selection signal.

The agent can create, retrieve, remove, and connect entries through its memory tool. See
[Agent tools](/bound/reference/agent-tools/) for action names and parameters. Operators can
curate the same entries directly from the web UI under **Depot > Memory** ([Web UI reference](/bound/interfaces/web-ui/#memory)),
with [`boundctl memory`](/bound/operations/cli/#manage-memory), or through the
[Memory HTTP API](/bound/reference/http-api/#memory).

## Memory tiers

Each tier gives an entry a different role in context:

| Tier | Context role |
| --- | --- |
| `pinned` | Includes the full body in working knowledge on every turn |
| `summary` | Supplies condensed working knowledge when selected within the summary budget |
| `default` | Remains searchable and eligible for relevance retrieval |
| `detail` | Remains archive detail, normally represented by its title until retrieved |

Pinning takes prompt space on unrelated turns and can change how the model handles them. It
changes how often the model sees an entry, not how authoritative the entry is. See the
[configuration reference](/bound/reference/configuration/) for memory limits and defaults.

## Knowledge graph

Typed edges connect memory keys. Each edge uses a standardized relationship label, a weight
from 0 through 10, and optional context. The graph lets related knowledge contribute to
retrieval even when two entries do not share the same keywords.

Keyword matching and graph traversal are complementary signals. They identify potentially
relevant entries, while the tier controls how those entries can appear in the assembled
context.

## Context model

Bound includes pinned entries and a bounded set of summaries in working knowledge, surfaces
entries relevant to the current turn, and keeps deeper details searchable by title. Searching
memory returns short snippets for matching entries. When a turn needs the full
body behind a title or search hit, the agent reads it on demand through the read-only `query`
tool, which keeps the default prompt small while the archive stays reachable.

## Live state

Each turn also includes Live State: short-lived operational pointers such as cross-thread
activity, task runs, file changes, and recently applied advisories. Live State helps the
agent notice current activity, while memory preserves durable knowledge that later turns can
retrieve.

Memory is one input to the broader [agent loop](/bound/concepts/agent-system/). In a
multi-host deployment, memory replication follows the [state and consistency
model](/bound/concepts/sync/).
