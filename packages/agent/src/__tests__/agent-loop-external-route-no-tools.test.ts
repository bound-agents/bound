/**
 * A loop turn without tools never lands on an `external` route by accident
 * (#1085 step 9 S5b, R-ET20, R-ET34): the loop marks its requirements as an
 * agent loop's instead of inferring that from its tools, so only a first
 * resolution that asks for a whole turn could admit one. A cache-warm poke
 * (`noTools`) never does.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema } from "@bound/core";
import type { ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { MainAgentLoop } from "../agent-loop";

const SITE = "site-local";
const LOGICAL = "shared-model";
const EXT = "a-ext";
const NATIVE = "b-native";

class CountingBackend implements LLMBackend {
	calls = 0;
	async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
		if (!String(params.system ?? "").includes("running summary of a conversation")) this.calls++;
		yield { type: "text", content: "Done." };
		yield {
			type: "done",
			usage: {
				input_tokens: 10,
				output_tokens: 5,
				cache_write_tokens: null,
				cache_read_tokens: null,
				estimated: false,
			},
		};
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

describe("a loop turn without tools and an external route (S5b)", () => {
	let db: Database;
	let threadId: string;
	let ext: CountingBackend;
	let native: CountingBackend;
	let router: ModelRouter;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		threadId = randomUUID();
		const now = new Date().toISOString();
		db.run(
			`INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted, model_hint)
			 VALUES (?, 'u', 'web', ?, ?, ?, ?, 0, ?)`,
			[threadId, SITE, now, now, now, LOGICAL],
		);
		db.run(
			`INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted)
			 VALUES (?, ?, 'user', 'hello', ?, ?, ?, 0)`,
			[randomUUID(), threadId, now, now, SITE],
		);
		ext = new CountingBackend();
		native = new CountingBackend();
		router = new ModelRouter(
			new Map<string, LLMBackend>([
				[EXT, ext],
				[NATIVE, native],
			]),
			EXT,
			undefined,
			new Map([
				[
					EXT,
					{
						id: EXT,
						provider: "test",
						model: EXT,
						logicalModel: LOGICAL,
						turnMode: "external" as const,
					},
				],
				[NATIVE, { id: NATIVE, provider: "test", model: NATIVE, logicalModel: LOGICAL }],
			]),
			undefined,
			Date.now,
			new Map([
				[EXT, { routeId: `${SITE}:test:${EXT}`, reasoningOrigin: `${SITE}:test` }],
				[NATIVE, { routeId: `${SITE}:test:${NATIVE}`, reasoningOrigin: `${SITE}:test` }],
			]),
		);
	});

	afterEach(() => db.close());

	function makeLoop(noTools: boolean) {
		return new MainAgentLoop(
			{
				db,
				logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
				eventBus: { on: () => {}, off: () => {}, emit: () => {} },
				hostName: "test-host",
				siteId: SITE,
			} as unknown as AppContext,
			{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
			router,
			{ threadId, userId: "u", modelId: LOGICAL, noTools },
		);
	}

	it("a loop run with no tools configured runs on the native route", async () => {
		const result = await makeLoop(false).run();
		expect(result.error).toBeUndefined();
		expect(ext.calls).toBe(0);
		expect(native.calls).toBe(1);
	});

	it("a cache-warm poke (noTools) runs on the native route", async () => {
		await makeLoop(true).run();
		expect(ext.calls).toBe(0);
		expect(native.calls).toBe(1);
	});
});
