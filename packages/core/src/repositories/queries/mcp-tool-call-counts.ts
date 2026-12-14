import type { Database } from "bun:sqlite";
import { sql } from "kysely";
import { getAll, queryBuilder } from "../../query-builder";

interface McpToolCallCountRow {
	server: string;
	tool: string;
	calls: number;
}

/**
 * Per-tool call counts for MCP servers (#512, #682), summed from two disjoint
 * persisted sources:
 *
 * - Direct calls: a `tool_use` block inside a `tool_call` message whose `name`
 *   is the server and whose `input.subcommand` is the MCP tool. Blocks without
 *   a string subcommand (help listings) are not calls.
 * - Shell calls: the `metadata.mcp_calls` list on a `tool_result` row, one
 *   `{server, tool}` entry per MCP dispatch a `bms_bash` command made. Only
 *   the MCP bridge records entries, and only when it sends a call, so help,
 *   disabled or unknown subcommands, and ordinary shell commands add nothing.
 *
 * The sources never describe the same call: a direct block is named for the
 * server and never runs through the shell wrapper that records `mcp_calls`.
 * Shell calls are counted from the release that records `mcp_calls`; older
 * `bms_bash` rows carry no record and are not backfilled. Malformed content or
 * metadata is skipped instead of failing the scan.
 */
/** `server → tool → calls` across live messages, restricted to `serverNames`. */
export function countMcpToolCalls(
	db: Database,
	serverNames: readonly string[],
): Record<string, Record<string, number>> {
	const out: Record<string, Record<string, number>> = {};
	if (serverNames.length === 0) return out;
	const serversJson = JSON.stringify(serverNames);
	const rows = [...countDirectCalls(db, serversJson), ...countShellCalls(db, serversJson)];
	for (const row of rows) {
		const byTool = out[row.server] ?? {};
		byTool[row.tool] = (byTool[row.tool] ?? 0) + row.calls;
		out[row.server] = byTool;
	}
	return out;
}

function countDirectCalls(db: Database, serversJson: string): McpToolCallCountRow[] {
	return getAll<McpToolCallCountRow>(
		db,
		queryBuilder
			.selectFrom("messages as m")
			.innerJoin(
				sql<{
					value: string;
				}>`json_each(CASE WHEN json_valid(m.content) AND json_type(m.content) = 'array' THEN m.content ELSE '[]' END)`.as(
					"b",
				),
				(join) => join.onTrue(),
			)
			.select([
				sql<string>`json_extract(b.value, '$.name')`.as("server"),
				sql<string>`json_extract(b.value, '$.input.subcommand')`.as("tool"),
				sql<number>`COUNT(*)`.as("calls"),
			])
			// Literal predicate, verbatim from the partial idx_messages_mcp_tool_calls
			// (#648), so the count reads only candidate rows instead of every live
			// message. Bound values would hide the predicate from the planner.
			.where(
				sql<boolean>`m.role = 'tool_call' AND m.deleted = 0 AND instr(m.content, '"subcommand"') > 0`,
			)
			.where(sql<boolean>`json_type(b.value) = 'object'`)
			.where(sql<boolean>`json_extract(b.value, '$.type') = 'tool_use'`)
			.where(
				sql<boolean>`json_extract(b.value, '$.name') IN (SELECT value FROM json_each(${serversJson}))`,
			)
			.where(sql<boolean>`json_type(b.value, '$.input.subcommand') = 'text'`)
			.where(sql<boolean>`json_extract(b.value, '$.input.subcommand') NOT IN ('', 'help')`)
			.groupBy([
				sql`json_extract(b.value, '$.name')`,
				sql`json_extract(b.value, '$.input.subcommand')`,
			]),
	);
}

/** Shell-dispatched calls recorded as `metadata.mcp_calls` on tool_result rows (#682). */
function countShellCalls(db: Database, serversJson: string): McpToolCallCountRow[] {
	return getAll<McpToolCallCountRow>(
		db,
		queryBuilder
			.selectFrom("messages as m")
			.innerJoin(
				sql<{
					value: string;
				}>`json_each(CASE WHEN json_valid(m.metadata) AND json_type(m.metadata, '$.mcp_calls') = 'array' THEN json_extract(m.metadata, '$.mcp_calls') ELSE '[]' END)`.as(
					"c",
				),
				(join) => join.onTrue(),
			)
			// json_each yields a non-object entry's value as SQL text, which
			// json_extract rejects as malformed JSON, and SQLite does not order WHERE
			// terms; every extraction guards on the entry's type itself.
			.select([
				sql<string>`CASE WHEN c.type = 'object' THEN json_extract(c.value, '$.server') END`.as(
					"server",
				),
				sql<string>`CASE WHEN c.type = 'object' THEN json_extract(c.value, '$.tool') END`.as(
					"tool",
				),
				sql<number>`COUNT(*)`.as("calls"),
			])
			// Literal predicate, verbatim from the partial idx_messages_mcp_shell_calls.
			.where(
				sql<boolean>`m.role = 'tool_result' AND m.deleted = 0 AND instr(m.metadata, '"mcp_calls"') > 0`,
			)
			.where(sql<boolean>`c.type = 'object'`)
			.where(
				sql<boolean>`(CASE WHEN c.type = 'object' THEN json_extract(c.value, '$.server') END) IN (SELECT value FROM json_each(${serversJson}))`,
			)
			.where(
				sql<boolean>`(CASE WHEN c.type = 'object' THEN json_type(c.value, '$.tool') END) = 'text'`,
			)
			.where(
				sql<boolean>`(CASE WHEN c.type = 'object' THEN json_extract(c.value, '$.tool') END) NOT IN ('', 'help')`,
			)
			.groupBy([sql`1`, sql`2`]),
	);
}
