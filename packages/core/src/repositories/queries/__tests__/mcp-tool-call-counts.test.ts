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
});
