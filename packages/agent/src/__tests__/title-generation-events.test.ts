import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { applySchema } from "@bound/core";
import type { LLMBackend, StreamChunk } from "@bound/llm";
import { type EventMap, TypedEventEmitter } from "@bound/shared";
import { generateThreadTitle } from "../title-generation";

// #540: a generated title reaches live web views via `thread:updated`.

function backend(chat: LLMBackend["chat"]): LLMBackend {
	return {
		chat,
		capabilities: () => ({
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: false,
			vision: false,
			max_context: 8192,
		}),
	} as LLMBackend;
}

describe("generateThreadTitle thread:updated emission (#540)", () => {
	let db: Database;
	let eventBus: TypedEventEmitter;
	let seen: EventMap["thread:updated"][];
	const siteId = "test-site";

	function seedThread(opts: { title?: string | null; userMessage?: string | null } = {}): string {
		const threadId = randomUUID();
		const now = new Date().toISOString();
		db.prepare(
			"INSERT INTO threads (id, user_id, interface, host_origin, title, created_at, last_message_at, modified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		).run(threadId, "u", "web", "localhost", opts.title ?? null, now, now, now);
		if (opts.userMessage !== null) {
			db.prepare(
				"INSERT INTO messages (id, thread_id, role, content, created_at, host_origin) VALUES (?, ?, ?, ?, ?, ?)",
			).run(
				randomUUID(),
				threadId,
				"user",
				opts.userMessage ?? "What is the capital of France?",
				now,
				"localhost",
			);
		}
		return threadId;
	}

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		eventBus = new TypedEventEmitter();
		seen = [];
		eventBus.on("thread:updated", (e) => seen.push(e));
	});

	afterEach(() => db.close());

	it("emits the LLM-generated title after writing it", async () => {
		const threadId = seedThread();
		const result = await generateThreadTitle(
			db,
			threadId,
			backend(async function* () {
				yield { type: "text", content: "Capital of France" } as StreamChunk;
			}),
			siteId,
			eventBus,
		);
		expect(result.ok).toBe(true);
		expect(seen).toEqual([{ thread_id: threadId, title: "Capital of France" }]);
	});

	it("emits the fallback title when the LLM returns nothing", async () => {
		const threadId = seedThread({ userMessage: "Short question" });
		await generateThreadTitle(
			db,
			threadId,
			backend(async function* () {}),
			siteId,
			eventBus,
		);
		expect(seen).toEqual([{ thread_id: threadId, title: "Short question" }]);
	});

	it("emits the fallback title when the LLM throws", async () => {
		const threadId = seedThread({ userMessage: "Broken backend" });
		await generateThreadTitle(
			db,
			threadId,
			backend(async function* () {
				yield* [];
				throw new Error("LLM error");
			}),
			siteId,
			eventBus,
		);
		expect(seen).toEqual([{ thread_id: threadId, title: "Broken backend" }]);
	});

	it("emits nothing when the thread already has a title", async () => {
		const threadId = seedThread({ title: "Existing" });
		await generateThreadTitle(
			db,
			threadId,
			backend(async function* () {
				yield { type: "text", content: "Other" } as StreamChunk;
			}),
			siteId,
			eventBus,
		);
		expect(seen).toEqual([]);
	});

	it("emits nothing when no user message exists", async () => {
		const threadId = seedThread({ userMessage: null });
		const result = await generateThreadTitle(
			db,
			threadId,
			backend(async function* () {}),
			siteId,
			eventBus,
		);
		expect(result.ok).toBe(false);
		expect(seen).toEqual([]);
	});

	it("still works without an event bus", async () => {
		const threadId = seedThread();
		const result = await generateThreadTitle(
			db,
			threadId,
			backend(async function* () {
				yield { type: "text", content: "No bus" } as StreamChunk;
			}),
			siteId,
		);
		expect(result).toEqual({ ok: true, value: "No bus" });
	});
});
