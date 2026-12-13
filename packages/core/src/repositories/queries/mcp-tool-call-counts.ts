import type { Database } from "bun:sqlite";
import { sql } from "kysely";
import { getAll, queryBuilder } from "../../query-builder";

interface McpToolCallCountRow {
	server: string;
	tool: string;
	calls: number;
}

/**
 * Per-tool call counts for MCP servers (#512). An MCP call persists as a
 * `tool_use` block inside a `tool_call` message: the block's `name` is the
 * server command and `input.subcommand` is the MCP tool. Blocks without a
 * string subcommand (help listings) are not calls and are not counted.
 * Malformed message content is skipped instead of failing the scan.
 */
/** `server → tool → calls` across live messages, restricted to `serverNames`. */
export function countMcpToolCalls(
	db: Database,
	serverNames: readonly string[],
): Record<string, Record<string, number>> {
	const out: Record<string, Record<string, number>> = {};
	if (serverNames.length === 0) return out;
	const serversJson = JSON.stringify(serverNames);
	const rows = getAll<McpToolCallCountRow>(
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
	for (const row of rows) {
		const byTool = out[row.server] ?? {};
		byTool[row.tool] = row.calls;
		out[row.server] = byTool;
	}
	return out;
}
