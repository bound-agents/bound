import { findThreadById } from "@bound/core";
import { SYSTEM_TASK_OWNER, withEventLoopLabel } from "@bound/shared";
import { z } from "zod";
import { callerActingIdentities } from "../task-ownership.js";
import type { RegisteredTool, ToolContext, ToolResultWithMetadata } from "../types.js";
import { getSharedQueryWorkerPool, type QueryWorkerPool } from "./query-pool";
import { type ConversationScope, precheckQuery, type QuerySource } from "./query-sql";
import { defineToolSchema } from "./tool-schema";

const querySchema = z.object({
	sql: z
		.string()
		.describe(
			"A single read-only SQL statement: SELECT, WITH ... SELECT (including WITH RECURSIVE), EXPLAIN, VALUES, or a read-only PRAGMA",
		),
});

/**
 * Where the worker reads from. A file-backed database is reopened by path in
 * the worker; an in-memory database (tests, utilities) can't be shared across
 * threads, so the worker gets a `serialize()` snapshot.
 */
function sourceFor(db: ToolContext["db"], threadId?: string): QuerySource {
	const filename = db.filename;
	return filename && filename !== ":memory:"
		? { kind: "file", filename }
		: {
				kind: "snapshot",
				bytes: withEventLoopLabel("query.snapshot", () => db.serialize(), threadId),
			};
}

export interface QueryToolOptions {
	/** Pool to run statements on (default: the process-wide shared pool). */
	pool?: QueryWorkerPool;
	/**
	 * Grant cluster-wide reads without a calling thread. For harnesses and
	 * utilities that run outside an agent loop; agent tool registries never set it.
	 */
	authorization?: "operator";
}

type ScopeResolution = { ok: true; scope?: ConversationScope } | { ok: false; error: string };

/**
 * Which conversations the caller may read (#843). The system/operator principal
 * (heartbeat, system-owned tasks, webhook/check/RSS/connector delivery threads,
 * operator threads, and aux agents dispatched from them) reads every
 * conversation. Any other user reads only their own threads. A caller with no
 * resolvable thread is refused.
 */
function resolveQueryScope(ctx: ToolContext, options: QueryToolOptions): ScopeResolution {
	if (options.authorization === "operator") return { ok: true };
	const thread = ctx.threadId ? findThreadById(ctx.db, ctx.threadId) : null;
	if (!thread?.user_id) {
		return {
			ok: false,
			error: "Error: permission denied: query needs a calling thread owned by a known user",
		};
	}
	const identities = callerActingIdentities(ctx.db, {
		threadUserId: thread.user_id,
		taskId: ctx.taskId,
		operatorUserId: ctx.operatorUserId,
	});
	if (identities.has(SYSTEM_TASK_OWNER)) return { ok: true };
	return { ok: true, scope: { userIds: [...identities] } };
}

export function createQueryTool(ctx: ToolContext, options: QueryToolOptions = {}): RegisteredTool {
	const pool = options.pool ?? getSharedQueryWorkerPool();
	const budgetSeconds = Math.round(pool.budgetMs / 1000);
	const toolSchema = defineToolSchema(
		"query",
		`Execute one read-only SQL query (SELECT, WITH ... SELECT, EXPLAIN, VALUES) or read-only PRAGMA against the database on a read-only connection; returns TSV capped at 1000 rows. Each statement has a ${budgetSeconds}s wall-clock budget and is cancelled past it`,
		querySchema,
	);

	return {
		kind: "builtin",
		toolDefinition: toolSchema.definition,
		// Read-only: runs on a SQLITE_OPEN_READONLY / query_only connection.
		idempotent: true,
		readOnly: true,
		execute: async (raw: Record<string, unknown>): Promise<string | ToolResultWithMetadata> => {
			const parsed = toolSchema.safeParse(raw);
			if (!parsed.ok) return parsed.error;

			const pre = precheckQuery(parsed.value.sql);
			if (!pre.ok) return pre.error;

			const access = resolveQueryScope(ctx, options);
			if (!access.ok) return access.error;

			let source: QuerySource;
			try {
				source = sourceFor(ctx.db, ctx.threadId);
			} catch (error) {
				return `Error: Query error: ${error instanceof Error ? error.message : String(error)}`;
			}
			const outcome = await pool.run(source, pre.sql, access.scope);
			return outcome.metadata
				? { content: outcome.content, metadata: outcome.metadata }
				: outcome.content;
		},
	};
}
