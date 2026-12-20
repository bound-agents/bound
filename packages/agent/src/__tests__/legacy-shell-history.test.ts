import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import { assembleContext } from "../context-assembly";

// #806: history rows that name the retired per-platform shell tools must
// still replay as paired tool_use / tool_result after the rename.
describe("context assembly replays retired shell tool names (#806)", () => {
	it("keeps boundless_bash and boundless_pwsh calls paired with their results", () => {
		const db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		const now = Date.now();
		const at = (ms: number) => new Date(now - ms).toISOString();
		db.run(
			"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES ('u', 'U', NULL, ?, ?, 0)",
			[at(0), at(0)],
		);
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES ('t', 'u', 'web', 'local', 0, ?, ?, ?, 0)",
			[at(0), at(0), at(0)],
		);
		const insert = (
			id: string,
			role: string,
			content: string,
			toolName: string | null,
			ms: number,
		) =>
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, 't', ?, ?, NULL, ?, ?, ?, 'local')",
				[id, role, content, toolName, at(ms), at(ms)],
			);
		insert("m0", "user", "list both checkouts", null, 60_000);
		insert(
			"m1",
			"tool_call",
			JSON.stringify([
				{ type: "tool_use", id: "tu-bash", name: "boundless_bash", input: { command: "ls" } },
				{
					type: "tool_use",
					id: "tu-pwsh",
					name: "boundless_pwsh",
					input: { command: "Get-ChildItem" },
				},
			]),
			null,
			50_000,
		);
		insert(
			"m2",
			"tool_result",
			"Exit code: 0\nstdout:\nPOSIX-LISTING\nstderr:\n",
			"tu-bash",
			40_000,
		);
		insert(
			"m3",
			"tool_result",
			"Exit code: 0\nstdout:\nWINDOWS-LISTING\nstderr:\n",
			"tu-pwsh",
			30_000,
		);
		insert("m4", "assistant", "both listed", null, 20_000);
		insert("m5", "user", "thanks", null, 10_000);

		const { messages } = assembleContext({ db, threadId: "t", userId: "u" });
		db.close();
		const call = messages.find((m) => m.role === "tool_call");
		const raw = call?.content;
		const blocks = (typeof raw === "string" ? JSON.parse(raw) : raw) as Array<{ name?: string }>;
		const names = blocks.map((b) => b.name);
		expect(names).toEqual(["boundless_bash", "boundless_pwsh"]);
		const results = messages.filter((m) => m.role === "tool_result");
		expect(results.map((m) => m.tool_use_id)).toEqual(["tu-bash", "tu-pwsh"]);
		expect(JSON.stringify(results)).toContain("POSIX-LISTING");
		expect(JSON.stringify(results)).toContain("WINDOWS-LISTING");
	});
});
