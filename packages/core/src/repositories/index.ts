/**
 * Read repository layer for synced tables. The read-side CI guard
 * (scripts/validate-read-centralization.ts) ratchets inline reads outside this
 * directory down against a baseline. Writes go through
 * insertRow/updateRow/softDelete in ../change-log.ts (invariant #1); the
 * exceptions here are create-webhook-binding.ts, check-bindings.ts, and the owner-only status
 * transitions in mcp-auth-challenges.ts, which call those same helpers.
 *
 * Conventions for every module here:
 *  - Standalone exported functions, `db: Database` as the first argument. No classes.
 *    (Mirrors the existing ../relay.ts and ../dispatch.ts thin-wrapper modules.)
 *  - Single-row finders return `SyncedTableRowMap[T] | null` (the row interface from
 *    @bound/shared); list finders return `T[]`.
 *  - bun:sqlite `.get()` returns `null` (NOT undefined) on an empty read — type the
 *    cast as `... | null` and guard for null at the call site (invariant #8).
 *  - Per-table modules (threads.ts, messages.ts, ...) hold single-table finders.
 *  - Cross-table JOINs / aggregates live under ./queries/, named by the operation.
 */
export * from "./advisories";
export * from "./agents";
export * from "./api-usage";
export * from "./change-log";
export * from "./change-log-suppliers";
export * from "./check-bindings";
export * from "./checks";
export * from "./client-sessions";
export * from "./cluster-config";
export * from "./cluster-guest-installs";
export * from "./cluster-guest-layer";
export * from "./cluster-mcp";
export * from "./cluster-mcp-bms";
export * from "./cluster-network-policy";
export * from "./connector-handles";
export * from "./connector-senders";
export * from "./create-webhook-binding";
export * from "./credentials";
export * from "./database-health";
export * from "./durable-work";
export * from "./effective-model-hint";
export * from "./external-turns";
export * from "./files";
export * from "./host-meta";
export * from "./hosts";
export * from "./mcp-auth-challenges";
export * from "./mcp-server-toggles";
export * from "./mcp-tool-toggles";
export * from "./memory-edges";
export * from "./messages";
export * from "./model-prompt-additions";
export * from "./model-routing";
export * from "./queries/attached-session-hosts";
export * from "./queries/connector-bindings-with-task";
export * from "./queries/cross-thread-summaries";
export * from "./queries/event-tasks-with-pending-intake";
export * from "./queries/file-modification-notices";
export * from "./queries/find-dark-connector-handles";
export * from "./queries/find-system-producer-binding";
export * from "./queries/find-task-infra-binding";
export * from "./queries/find-thread-archive-blocker";
export * from "./queries/finished-task-run";
export * from "./queries/get-check-with-task";
export * from "./queries/get-rss-feed-with-task";
export * from "./queries/get-webhook-with-task";
export * from "./queries/interrupted-tool-use";
export * from "./queries/mcp-tool-call-counts";
export * from "./queries/memory-consolidation";
export * from "./queries/memory-graph-neighbors";
export * from "./queries/memory-graph-overview";
export * from "./queries/memory-summary-children";
export * from "./queries/memory-with-source";
export * from "./queries/model-reference-health";
export * from "./queries/outbox-audit";
export * from "./queries/prunable-empty-threads";
export * from "./queries/recent-task-runs-with-host";
export * from "./queries/recent-threads-with-messages";
export * from "./queries/recovery-state";
export * from "./queries/thread-cost";
export * from "./queries/thread-user-display-name";
export * from "./queries/threads-directory-listing";
export * from "./resume-waits";
export * from "./rss-feeds";
export * from "./semantic-memory";
export * from "./skill-toggles";
export * from "./skills";
export * from "./sync-recovery-transfer";
export * from "./sync-state";
export * from "./tasks";
export * from "./threads";
export * from "./turns";
export * from "./users";
export * from "./web-search-config";
export * from "./webhooks";
export * from "./workspace-bindings";
