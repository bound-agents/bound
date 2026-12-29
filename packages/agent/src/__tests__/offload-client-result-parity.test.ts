import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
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
import { buildOffloadMessage, OFFLOAD_UNAVAILABLE_PREFIX, TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { MainAgentLoop } from "../agent-loop";
import { resolveOffloadPointer } from "../offload-recovery";
import { offloadToolResultPath } from "../tool-result-offload";

// #1034: a client tool result relayed from a session host renders to the same bytes
// live, on a warm turn and after a cold rebuild, and an offload the satellite saved
// on its own disk is described as host-side, not lost.

let tmpDir: string;
let db: Database;

beforeAll(() => {
	tmpDir = mkdtempSync(join(tmpdir(), "offload-client-parity-"));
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
		eventBus: new TypedEventEmitter(),
		hostName: "test-host",
		siteId: "test-site-id",
		turnStateStore: store,
	} as unknown as AppContext;
}

function toolResultContent(params: ChatParams | undefined, toolUseId: string): unknown {
	return params?.messages.find(
		(m: LLMMessage) => m.role === "tool_result" && m.tool_use_id === toolUseId,
	)?.content;
}

function addMessage(
	threadId: string,
	role: string,
	content: string,
	toolName?: string,
	exitCode?: number,
) {
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, tool_name, exit_code, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'remote-site', 0)",
		[randomUUID(), threadId, role, content, toolName ?? null, exitCode ?? null, now, now],
	);
}

const shellTool = {
	type: "function" as const,
	function: {
		name: "boundless_shell",
		description: "Run a shell command on the client",
		parameters: { type: "object" as const, properties: { command: { type: "string" } } },
	},
};

const hostPath = join(tmpdir(), "bound-tool-results", `${randomUUID()}.txt`);

describe("#1034 host-side offloads", () => {
	it.each([
		["a POSIX temp path", hostPath],
		["a Windows temp path", "C:\\Users\\alice\\AppData\\Local\\Temp\\bound-tool-results\\a.txt"],
		[
			"a Windows temp path with a space",
			"C:\\Users\\Test User\\AppData\\Local\\Temp\\bound-tool-results\\a.txt",
		],
	])("describes %s as saved on the satellite host, not lost", (_label, path) => {
		const pointer = buildOffloadMessage(path, 70_000, "boundless_shell");
		const resolved = resolveOffloadPointer(db, pointer, { threadId: "t-host" });
		expect(resolved?.status).toBe("host");
		const content = resolved?.content ?? "";
		expect(content).toStartWith(pointer);
		expect(content).not.toStartWith(OFFLOAD_UNAVAILABLE_PREFIX);
		expect(content).not.toContain("cannot be recovered");
		expect(content).not.toContain("FROM files");
		expect(content).toContain("not in the synced file store");
	});

	it("says the same whether or not a files row shares the path (#865)", () => {
		const pointer = buildOffloadMessage(hostPath, 70_000, "boundless_shell");
		const before = resolveOffloadPointer(db, pointer, { threadId: "t-host" });
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO files (id, path, content, size_bytes, created_at, modified_at, deleted, created_by) VALUES (?, ?, 'x', 1, ?, ?, 0, 'someone-else')",
			[randomUUID(), hostPath, now, now],
		);
		expect(resolveOffloadPointer(db, pointer, { threadId: "t-host" })).toEqual(before);
	});

	it("still reports a missing synced offload as unavailable", () => {
		const pointer = buildOffloadMessage("/home/user/.tool-results/t/gone.txt", 70_000, "bash");
		const resolved = resolveOffloadPointer(db, pointer, { threadId: "t-host" });
		expect(resolved?.status).toBe("missing");
		expect(resolved?.content).toStartWith(OFFLOAD_UNAVAILABLE_PREFIX);
	});
});

describe("#1034 relayed client results", () => {
	it("live append, warm turn and cold rebuild render parallel relayed offloads identically", async () => {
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
		db.run(
			"INSERT INTO hosts (site_id, host_name, platforms, work_spool_capable, online_at, modified_at, deleted) VALUES ('remote-site', 'MSI', '[]', 1, ?, ?, 0) ON CONFLICT DO NOTHING",
			[now, now],
		);
		db.run(
			"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, satellite_ref, created_at, modified_at, deleted) VALUES (?, 'conn-remote', ?, 'remote-site', 'bound@MSI', ?, ?, 0)",
			[randomUUID(), threadId, now, now],
		);
		addMessage(threadId, "user", "run them");

		const availablePath = offloadToolResultPath(threadId, "call-synced");
		db.run(
			"INSERT INTO files (id, path, content, size_bytes, created_at, modified_at, deleted, created_by) VALUES (?, ?, ?, 60000, ?, ?, 0, ?)",
			[randomUUID(), availablePath, "s".repeat(60_000), now, now, userId],
		);
		// Each call: the content the session host stored and relayed, and its exit code.
		const results: Record<string, { content: string; exitCode: number }> = {
			"call-host": {
				content: buildOffloadMessage(hostPath, 70_000, "boundless_shell"),
				exitCode: 0,
			},
			"call-failed": {
				content: buildOffloadMessage(
					join(tmpdir(), "bound-tool-results", `${randomUUID()}.txt`),
					80_000,
					"boundless_shell",
				),
				exitCode: 1,
			},
			"call-gone": {
				content: buildOffloadMessage(
					offloadToolResultPath(threadId, "call-gone"),
					90_000,
					"boundless_shell",
				),
				exitCode: 0,
			},
			"call-synced": {
				content: buildOffloadMessage(availablePath, 60_000, "boundless_shell"),
				exitCode: 0,
			},
		};
		const ids = Object.keys(results);

		const backend = new ScriptedBackend();
		backend.push(async function* () {
			for (const id of ids) {
				yield { type: "tool_use_start" as const, id, name: "boundless_shell" };
				yield {
					type: "tool_use_args" as const,
					id,
					partial_json: JSON.stringify({ target: "bound@MSI", command: "big" }),
				};
				yield { type: "tool_use_end" as const, id };
			}
			yield { type: "done" as const, usage };
		});
		backend.push(text("read them"));
		backend.push(text("warm answer"));
		backend.push(text("cold answer"));

		const sandbox = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
		const router = () => new ModelRouter(new Map([["claude-opus", backend]]), "claude-opus");
		const args = { threadId, userId, clientTools: new Map([["boundless_shell", shellTool]]) };
		class RelayLoop extends MainAgentLoop {
			protected override async relayDeferredClientTool(toolCall: { id: string }) {
				const { content, exitCode } = results[toolCall.id];
				// The session host's WS handler writes the synced row before relaying.
				addMessage(threadId, "tool_result", content, toolCall.id, exitCode);
				return { content, exitCode, durationMs: 0, sessionPersisted: true };
			}
		}
		const firstWithResult = (from: number, id: string) =>
			toolResultContent(
				backend.captured.slice(from).find((p) => toolResultContent(p, id) !== undefined),
				id,
			);

		const store = new InMemoryTurnStateStore();
		await new RelayLoop(makeCtx(store, []), sandbox, router(), args).run();
		const live = ids.map((id) => firstWithResult(1, id));

		addMessage(threadId, "user", "follow up");
		const warmPaths: string[] = [];
		let from = backend.captured.length;
		await new RelayLoop(makeCtx(store, warmPaths), sandbox, router(), args).run();
		expect(warmPaths[0]).toBe("warm");
		const warm = ids.map((id) => firstWithResult(from, id));

		addMessage(threadId, "user", "again");
		const coldPaths: string[] = [];
		from = backend.captured.length;
		await new RelayLoop(
			makeCtx(new InMemoryTurnStateStore(), coldPaths),
			sandbox,
			router(),
			args,
		).run();
		expect(coldPaths[0]).toBe("cold");
		const cold = ids.map((id) => firstWithResult(from, id));

		const [host, failed, gone, synced] = cold.map(String);
		expect(host).toContain("not in the synced file store");
		expect(failed).toContain("not in the synced file store");
		expect(gone).toStartWith(OFFLOAD_UNAVAILABLE_PREFIX);
		expect(synced).toContain("FROM files WHERE path");
		expect(warm).toEqual(cold);
		expect(live).toEqual(cold);
	});
});
