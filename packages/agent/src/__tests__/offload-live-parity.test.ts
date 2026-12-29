import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	createDatabase,
	InMemoryTurnStateStore,
} from "@bound/core";
import type { ChatParams, LLMBackend, LLMMessage, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { MainAgentLoop } from "../agent-loop";

// #895: an available offloaded result reaches the model as the same bytes in the
// live append, on a later warm turn, and after a cold rebuild.

let tmpDir: string;
let db: Database;

beforeAll(() => {
	tmpDir = mkdtempSync(join(tmpdir(), "offload-live-parity-"));
	db = createDatabase(join(tmpDir, "test.db"));
	applySchema(db);
	applyMetricsSchema(db);
});

afterAll(async () => {
	db.close();
	if (tmpDir) await cleanupTmpDir(tmpDir);
});

const usage = {
	input_tokens: 10,
	output_tokens: 5,
	cache_write_tokens: null,
	cache_read_tokens: null,
	estimated: false,
};

class ScriptedBackend implements LLMBackend {
	readonly captured: ChatParams[] = [];
	private readonly script: Array<() => AsyncGenerator<StreamChunk>> = [];
	push(gen: () => AsyncGenerator<StreamChunk>): void {
		this.script.push(gen);
	}
	async *chat(params: ChatParams) {
		this.captured.push(params);
		const gen = this.script.shift();
		if (gen) yield* gen();
		else {
			yield { type: "text" as const, content: "" };
			yield { type: "done" as const, usage };
		}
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

function text(content: string) {
	return async function* () {
		yield { type: "text" as const, content };
		yield { type: "done" as const, usage };
	};
}

function makeCtx(store: InMemoryTurnStateStore, paths: string[]): AppContext {
	return {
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
		hostName: "test-host",
		siteId: "test-site-id",
		turnStateStore: store,
	} as unknown as AppContext;
}

function toolResultContent(params: ChatParams | undefined, toolUseId: string): unknown {
	const message = params?.messages.find(
		(m: LLMMessage) => m.role === "tool_result" && m.tool_use_id === toolUseId,
	);
	return message?.content;
}

function addUser(threadId: string, content: string): void {
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES (?, ?, 'user', ?, ?, ?, 'local', 0)",
		[randomUUID(), threadId, content, now, now],
	);
}

it("live append, warm turn and cold rebuild render an available offload identically", async () => {
	const userId = randomUUID();
	const threadId = randomUUID();
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, 'Test User', ?, ?, 0)",
		[userId, now, now],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, title, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'local', 0, 't', ?, ?, ?, 0)",
		[threadId, userId, now, now, now],
	);
	addUser(threadId, "read the big file");

	const backend = new ScriptedBackend();
	const toolUseId = "tool-offload-1";
	backend.push(async function* () {
		yield { type: "tool_use_start" as const, id: toolUseId, name: "bash" };
		yield {
			type: "tool_use_args" as const,
			id: toolUseId,
			partial_json: JSON.stringify({ command: "cat big.txt" }),
		};
		yield { type: "tool_use_end" as const, id: toolUseId };
		yield { type: "done" as const, usage };
	});
	backend.push(text("read it"));
	backend.push(text("warm answer"));
	backend.push(text("cold answer"));

	// The production adapter commits the offload to `files` before the pointer is published.
	const sandbox = {
		exec: async () => ({ stdout: "y".repeat(60_000), stderr: "", exitCode: 0 }),
		writeFile: async (path: string, content: string) => {
			const at = new Date().toISOString();
			db.run(
				"INSERT INTO files (id, path, content, size_bytes, created_at, modified_at, deleted, created_by) VALUES (?, ?, ?, ?, ?, ?, 0, ?)",
				[randomUUID(), path, content, content.length, at, at, userId],
			);
		},
	};
	const router = () => new ModelRouter(new Map([["claude-opus", backend]]), "claude-opus");
	const args = { threadId, userId };

	const store = new InMemoryTurnStateStore();
	// Summary and extraction calls share the backend; take each run's first request with the result.
	const firstWithResult = (from: number) =>
		toolResultContent(
			backend.captured.slice(from).find((p) => toolResultContent(p, toolUseId) !== undefined),
			toolUseId,
		);
	await new MainAgentLoop(makeCtx(store, []), sandbox, router(), args).run();
	const live = toolResultContent(backend.captured[1], toolUseId);

	addUser(threadId, "follow up");
	const warmPaths: string[] = [];
	let from = backend.captured.length;
	await new MainAgentLoop(makeCtx(store, warmPaths), sandbox, router(), args).run();
	expect(warmPaths[0]).toBe("warm");
	const warm = firstWithResult(from);

	addUser(threadId, "again");
	const coldPaths: string[] = [];
	from = backend.captured.length;
	await new MainAgentLoop(
		makeCtx(new InMemoryTurnStateStore(), coldPaths),
		sandbox,
		router(),
		args,
	).run();
	expect(coldPaths[0]).toBe("cold");
	const cold = firstWithResult(from);

	expect(typeof cold).toBe("string");
	expect(String(cold)).toStartWith("[Tool result offloaded: 60000 characters");
	expect(String(cold)).toContain("FROM files WHERE path");
	expect(warm).toBe(cold);
	expect(live).toBe(cold);
});
