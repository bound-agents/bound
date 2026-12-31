/**
 * #1088: the bytes a warm MainAgentLoop turn sends, pinned. Returning the parts
 * of an assembled context must not move them; prompt caching depends on it.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, InMemoryTurnStateStore } from "@bound/core";
import type { ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { MainAgentLoop } from "../agent-loop";
import { frozenClock } from "../context-assembly";
import { hashSystemPromptString } from "../stable-prefix/hash";

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const THREAD = "thread-warm-bytes";
const USER = "user-warm-bytes";
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

class FrozenLoop extends MainAgentLoop {
	constructor(...args: ConstructorParameters<typeof MainAgentLoop>) {
		super(...args);
		this.assemblyClock = frozenClock(NOW);
	}
}

class Backend implements LLMBackend {
	captured: ChatParams[] = [];
	async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
		this.captured.push(params);
		yield { type: "text", content: `reply ${this.captured.length}` };
		yield {
			type: "done",
			usage: {
				input_tokens: 100,
				output_tokens: 5,
				cache_write_tokens: 100,
				cache_read_tokens: this.captured.length > 1 ? 100 : 0,
				estimated: false,
			},
		};
	}
	capabilities() {
		return {
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: true,
			vision: false,
			max_context: 200000,
		};
	}
}

let openDbs: Database[] = [];
afterEach(() => {
	for (const db of openDbs) db.close();
	openDbs = [];
});

function insert(db: Database, id: string, role: string, content: string, offsetMs: number) {
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, 'local', 0)",
		[id, THREAD, role, content, iso(offsetMs), iso(offsetMs)],
	);
}

describe("warm turn bytes stay identical (#1088)", () => {
	it("second turn on a seeded thread", async () => {
		const db = new Database(":memory:");
		openDbs.push(db);
		applySchema(db);
		applyMetricsSchema(db);
		db.run(
			"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, 'Warm', NULL, ?, ?, 0)",
			[USER, iso(-86_400_000), iso(-86_400_000)],
		);
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, title, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'local', 0, 'Warm', ?, ?, ?, 0)",
			[THREAD, USER, iso(-86_400_000), iso(0), iso(0)],
		);
		insert(db, "w1", "user", "hello there", -600_000);
		insert(db, "w2", "assistant", "hi, how can I help?", -590_000);
		insert(db, "w3", "user", "first question", -60_000);

		const paths: string[] = [];
		const store = new InMemoryTurnStateStore();
		const ctx = {
			db,
			logger: {
				debug: () => {},
				info: (msg: string, fields?: Record<string, unknown>) => {
					if (msg === "[agent-loop] Cache path selected") paths.push(String(fields?.path));
				},
				warn: () => {},
				error: () => {},
			},
			eventBus: { on: () => {}, off: () => {}, emit: () => {} },
			hostName: "warm-host",
			siteId: "warm-site",
			turnStateStore: store,
		} as unknown as AppContext;
		const sandbox = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
		const backend = new Backend();
		const router = new ModelRouter(new Map([["claude-opus", backend]]), "claude-opus");
		const config = { threadId: THREAD, userId: USER };

		await new FrozenLoop(ctx, sandbox, router, config).run();
		// The loop stamps its reply with wall time; pin it so the bytes are stable.
		db.run(
			"UPDATE messages SET created_at = ?, modified_at = ? WHERE thread_id = ? AND id NOT IN ('w1','w2','w3')",
			[iso(-30_000), iso(-30_000), THREAD],
		);
		insert(db, "w5", "user", "second question", -10_000);
		await new FrozenLoop(ctx, sandbox, router, config).run();

		expect(paths).toEqual(["cold", "warm"]);
		const second = backend.captured[1];
		// Generated on 990ab17b4cbc, before #1088.
		expect(hashSystemPromptString(second.system ?? "")).toMatchInlineSnapshot(`"753ebf518bdd9044"`);
		expect(hashSystemPromptString(JSON.stringify(second.messages))).toMatchInlineSnapshot(
			`"272c812dfe07703a"`,
		);
	});
});
