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

function seedMessage(role: string, content: string, deleted = 0): void {
	seq++;
	db.run(
		`INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted)
		VALUES (?, 'thread-1', ?, ?, ?, ?, 'site-a', ?)`,
		[
			`m-${seq}`,
			role,
			content,
			`2026-01-01T00:00:${String(seq).padStart(2, "0")}.000Z`,
			"2026-01-01T00:00:00.000Z",
			deleted,
		],
	);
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
		expect(issued).toHaveLength(1);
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
