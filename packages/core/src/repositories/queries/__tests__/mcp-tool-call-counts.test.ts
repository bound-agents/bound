import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "../../../schema";
import { countMcpToolCalls } from "../mcp-tool-call-counts";

let db: Database;
let seq = 0;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	seq = 0;
});
afterEach(() => db.close());

function seedMessage(
	role: string,
	content: string,
	deleted = 0,
	metadata: string | null = null,
): void {
	seq++;
	db.run(
		`INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted, metadata)
		VALUES (?, 'thread-1', ?, ?, ?, ?, 'site-a', ?, ?)`,
		[
			`m-${seq}`,
			role,
			content,
			`2026-01-01T00:00:${String(seq).padStart(2, "0")}.000Z`,
			"2026-01-01T00:00:00.000Z",
			deleted,
			metadata,
		],
	);
}

/** A bms_bash tool_result row carrying the MCP dispatches its command made (#682). */
function seedShellResult(calls: unknown, deleted = 0, extra: Record<string, unknown> = {}): void {
	seedMessage("tool_result", "ok", deleted, JSON.stringify({ ...extra, mcp_calls: calls }));
}

const toolUse = (name: string, input: Record<string, unknown>) => ({
	type: "tool_use",
	id: `call-${seq}-${name}`,
	name,
	input,
});

describe("countMcpToolCalls (#512)", () => {
	it("counts tool_use blocks per server and subcommand", () => {
		seedMessage(
			"tool_call",
			JSON.stringify([
				{ type: "text", text: "looking" },
				toolUse("github", { subcommand: "search", query: "x" }),
				toolUse("github", { subcommand: "search" }),
			]),
		);
		seedMessage("tool_call", JSON.stringify([toolUse("github", { subcommand: "create_issue" })]));
		seedMessage("tool_call", JSON.stringify([toolUse("linear", { subcommand: "list" })]));

		expect(countMcpToolCalls(db, ["github", "linear"])).toEqual({
			github: { search: 2, create_issue: 1 },
			linear: { list: 1 },
		});
	});

	it("ignores unrequested servers, help listings, deleted rows, other roles, and malformed content", () => {
		seedMessage("tool_call", JSON.stringify([toolUse("bash", { subcommand: "ls" })]));
		seedMessage("tool_call", JSON.stringify([toolUse("github", { subcommand: "help" })]));
		seedMessage("tool_call", JSON.stringify([toolUse("github", {})]));
		seedMessage("tool_call", JSON.stringify([toolUse("github", { subcommand: 7 })]));
		seedMessage("tool_call", JSON.stringify([toolUse("github", { subcommand: "search" })]), 1);
		seedMessage("tool_result", JSON.stringify([toolUse("github", { subcommand: "search" })]));
		seedMessage("tool_call", '{"subcommand": "search", not json');
		seedMessage("tool_call", JSON.stringify({ name: "github", subcommand: "search" }));

		expect(countMcpToolCalls(db, ["github"])).toEqual({});
	});

	it("returns an empty map when no servers are requested", () => {
		seedMessage("tool_call", JSON.stringify([toolUse("github", { subcommand: "search" })]));
		expect(countMcpToolCalls(db, [])).toEqual({});
	});

	// #648: the scan walked every live message (2 GB of content on a 4 GB db)
	// for 24 s. The partial index holds only candidate MCP tool_call rows.
	it("reads candidate rows from the MCP tool-call index, never the whole table", () => {
		const issued: string[] = [];
		const original = db.query.bind(db);
		db.query = ((sql: string) => {
			issued.push(sql);
			return original(sql);
		}) as typeof db.query;
		try {
			countMcpToolCalls(db, ["github"]);
		} finally {
			db.query = original;
		}
		expect(issued).toHaveLength(2);
		const details = (
			db.prepare(`EXPLAIN QUERY PLAN ${issued[0]}`).all('["github"]') as Array<{ detail: string }>
		).map((row) => row.detail);
		expect(details).toContain("SCAN m USING INDEX idx_messages_mcp_tool_calls");
		expect(details.some((d) => /^SCAN m$|idx_messages_live_thread_created/.test(d))).toBe(false);
	});

	it("still counts every candidate row the index admits", () => {
		for (let i = 0; i < 5; i++) {
			seedMessage("tool_call", JSON.stringify([toolUse("github", { subcommand: "search" })]));
			seedMessage("tool_call", JSON.stringify([toolUse("bms_bash", { command: "ls" })]));
			seedMessage("assistant", "no tools");
		}
		expect(countMcpToolCalls(db, ["github"])).toEqual({ github: { search: 5 } });
	});
});

describe("countMcpToolCalls shell dispatches (#682)", () => {
	it("counts every MCP dispatch a bms_bash command recorded, alongside direct calls", () => {
		// One shell command that ran two github calls and one linear call.
		seedShellResult([
			{ server: "github", tool: "issue_read" },
			{ server: "github", tool: "issue_read" },
			{ server: "linear", tool: "list" },
		]);
		seedShellResult([{ server: "github", tool: "search" }], 0, { mcp_app: { server: "x" } });
		seedMessage("tool_call", JSON.stringify([toolUse("github", { subcommand: "search" })]));

		expect(countMcpToolCalls(db, ["github", "linear"])).toEqual({
			github: { issue_read: 2, search: 2 },
			linear: { list: 1 },
		});
	});

	it("ignores bms_bash rows without dispatches, deleted rows, other roles, and malformed records", () => {
		// Ordinary shell command and a help listing: the tool_call names bms_bash
		// and its result row carries no mcp_calls record.
		seedMessage(
			"tool_call",
			JSON.stringify([toolUse("bms_bash", { command: "github --help && ls" })]),
		);
		seedMessage("tool_result", "github usage...", 0, JSON.stringify({ background: true }));
		seedShellResult([{ server: "github", tool: "search" }], 1);
		seedMessage(
			"tool_call",
			"x",
			0,
			JSON.stringify({ mcp_calls: [{ server: "github", tool: "search" }] }),
		);
		seedShellResult([{ server: "other", tool: "search" }]);
		seedShellResult([
			{ server: "github", tool: "help" },
			{ server: "github", tool: "" },
		]);
		seedShellResult([{ server: "github", tool: 7 }, "github search", null]);
		seedShellResult({ server: "github", tool: "search" });

		expect(countMcpToolCalls(db, ["github"])).toEqual({});
	});

	it("reads shell-call rows from their partial index, never the whole table", () => {
		const issued: string[] = [];
		const original = db.query.bind(db);
		db.query = ((sql: string) => {
			issued.push(sql);
			return original(sql);
		}) as typeof db.query;
		try {
			countMcpToolCalls(db, ["github"]);
		} finally {
			db.query = original;
		}
		expect(issued).toHaveLength(2);
		const plans = issued.map((sql) =>
			(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('["github"]') as Array<{ detail: string }>).map(
				(row) => row.detail,
			),
		);
		expect(plans[0]).toContain("SCAN m USING INDEX idx_messages_mcp_tool_calls");
		expect(plans[1]).toContain("SCAN m USING INDEX idx_messages_mcp_shell_calls");
		for (const details of plans) {
			expect(details.some((d) => /^SCAN m$|idx_messages_live_thread_created/.test(d))).toBe(false);
		}
	});
});
