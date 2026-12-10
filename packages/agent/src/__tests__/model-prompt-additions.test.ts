/**
 * #568: reusable prompt additions attached to a logical model (directly or via
 * a model group) ride the system prompt after the per-route suffix, on every
 * turn — the warm path included.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, insertRow } from "@bound/core";
import type { ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { ROUTING_MODEL_GROUPS_KEY, ROUTING_PROMPT_ADDITIONS_KEY } from "@bound/shared";
import { MainAgentLoop } from "../agent-loop";

const SITE = "site-local";

class RecordingBackend implements LLMBackend {
	systems: string[] = [];
	calls = 0;
	async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
		const system = String(params.system ?? "");
		const usage = {
			input_tokens: 10,
			output_tokens: 5,
			cache_write_tokens: null,
			cache_read_tokens: null,
			estimated: false,
		};
		if (system.includes("running summary of a conversation")) {
			yield { type: "text", content: "summary" };
			yield { type: "done", usage };
			return;
		}
		this.systems.push(system);
		if (this.calls++ === 0) {
			yield { type: "tool_use_start", id: "tool-1", name: "bash" };
			yield { type: "tool_use_args", id: "tool-1", partial_json: '{"command":"echo hi"}' };
			yield { type: "tool_use_end", id: "tool-1" };
			yield { type: "done", usage };
			return;
		}
		yield { type: "text", content: "Done." };
		yield { type: "done", usage };
	}
	capabilities() {
		return {
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: false,
			vision: false,
			max_context: 8000,
		};
	}
}

describe("MainAgentLoop — model prompt additions (#568)", () => {
	let db: Database;
	let threadId: string;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		threadId = randomUUID();
		const now = new Date().toISOString();
		db.run(
			`INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted, model_hint)
			 VALUES (?, 'u', 'web', ?, ?, ?, ?, 0, NULL)`,
			[threadId, SITE, now, now, now],
		);
		db.run(
			`INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted)
			 VALUES (?, ?, 'user', 'run a command', ?, ?, ?, 0)`,
			[randomUUID(), threadId, now, now, SITE],
		);
	});

	afterEach(() => db.close());

	function setKey(key: string, value: unknown): void {
		insertRow(
			db,
			"cluster_config",
			{ key, value: JSON.stringify(value), deleted: 0, modified_at: new Date().toISOString() },
			SITE,
		);
	}

	async function run(backend: RecordingBackend): Promise<void> {
		const router = new ModelRouter(new Map<string, LLMBackend>([["opus", backend]]), "opus");
		const ctx = {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: { on: () => {}, off: () => {}, emit: () => {} },
			hostName: "test-host",
			siteId: SITE,
		} as unknown as AppContext;
		const sandbox = { exec: async () => ({ stdout: "hi", stderr: "", exitCode: 0 }) };
		const result = await new MainAgentLoop(ctx, sandbox, router, {
			threadId,
			userId: "u",
			modelId: "opus",
		}).run();
		expect(result.error).toBeUndefined();
	}

	it("injects group and direct attachments on every turn in id order", async () => {
		setKey(ROUTING_MODEL_GROUPS_KEY, { anthropic: { members: ["opus"], excluded: [] } });
		setKey(ROUTING_PROMPT_ADDITIONS_KEY, {
			b: { name: "Direct", text: "DIRECT-ADDITION", groups: [], models: ["opus"] },
			a: { name: "Group", text: "GROUP-ADDITION", groups: ["anthropic"], models: [] },
			c: { name: "Other", text: "OTHER-ADDITION", groups: [], models: ["gpt"] },
		});
		const backend = new RecordingBackend();
		await run(backend);
		expect(backend.systems.length).toBe(2);
		for (const system of backend.systems) {
			const g = system.indexOf("GROUP-ADDITION");
			const d = system.indexOf("DIRECT-ADDITION");
			expect(g).toBeGreaterThan(-1);
			expect(d).toBeGreaterThan(g);
			expect(system).not.toContain("OTHER-ADDITION");
		}
	});

	it("leaves the system prompt untouched when nothing is attached", async () => {
		setKey(ROUTING_PROMPT_ADDITIONS_KEY, {
			c: { name: "Other", text: "OTHER-ADDITION", groups: [], models: ["gpt"] },
		});
		const backend = new RecordingBackend();
		await run(backend);
		expect(backend.systems.every((s) => !s.includes("OTHER-ADDITION"))).toBe(true);
	});
});
