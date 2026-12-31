/**
 * #1088: the exact bytes context assembly hands to existing providers, for
 * representative threads. Returning the parts separately must not move them:
 * prompt caching depends on byte-identical prefixes, cold and warm.
 */
import Database from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import type { LLMMessage } from "@bound/llm";
import { assembleContext, frozenClock } from "../context-assembly";
import { redactMessage } from "../redaction";
import { hashSystemPromptString } from "../stable-prefix/hash";

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const THREAD = "thread-golden";
const USER = "user-golden";
const SITE = "site-golden";

let openDbs: Database[] = [];
afterEach(() => {
	for (const db of openDbs) db.close();
	openDbs = [];
});

const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

function seed(summary: string | null = null): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	openDbs.push(db);
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, 'Golden', NULL, ?, ?, 0)",
		[USER, iso(-86_400_000), iso(-86_400_000)],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'local', 0, 'Golden', ?, ?, ?, ?, ?, 0)",
		[THREAD, USER, summary, summary ? iso(-3_000_000) : null, iso(-86_400_000), iso(0), iso(0)],
	);
	return db;
}

function insert(
	db: Database,
	id: string,
	role: string,
	content: string,
	offsetMs: number,
	toolName: string | null = null,
): void {
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 'local', 0)",
		[id, THREAD, role, content, toolName, iso(offsetMs), iso(offsetMs)],
	);
}

function conversation(db: Database): void {
	insert(db, "m1", "user", "hello there", -600_000);
	insert(db, "m2", "assistant", "hi, how can I help?", -590_000);
	insert(
		db,
		"m3",
		"tool_call",
		JSON.stringify([{ type: "tool_use", id: "call-1", name: "query", input: { sql: "SELECT 1" } }]),
		-580_000,
	);
	insert(db, "m4", "tool_result", "1", -570_000, "call-1");
	insert(db, "m5", "user", "thanks, one more question", -60_000);
}

function assemble(db: Database, extra: Partial<Parameters<typeof assembleContext>[0]> = {}) {
	return assembleContext({
		db,
		threadId: THREAD,
		userId: USER,
		currentModel: "opus",
		hostName: "golden-host",
		siteId: SITE,
		clock: frozenClock(NOW),
		systemPromptAddition: "ADDITION",
		frozenSessionPrompt: "<git-context>frozen</git-context>",
		systemPromptSuffix: "SUFFIX",
		...extra,
	});
}

/**
 * The schema block lists the live columns of every synced table, so it changes
 * with each migration. It is left out of the hash; everything else is pinned.
 */
const SCHEMA_BLOCK = /## Database Schema\n\nSynced tables[^\n]*(?:\n\n### [^\n]+(?:\n- [^\n]+)+)+/g;

function wire(result: { systemPrompt: string; messages: LLMMessage[] }): string {
	expect(result.systemPrompt.match(SCHEMA_BLOCK)?.length).toBe(1);
	const system = result.systemPrompt.replace(SCHEMA_BLOCK, "## Database Schema");
	return hashSystemPromptString(JSON.stringify({ system, messages: result.messages }));
}

describe("assembled bytes stay identical (#1088)", () => {
	it("plain thread", () => {
		const db = seed();
		conversation(db);
		expect(wire(assemble(db))).toMatchInlineSnapshot(`"167ef5cd56e61487"`);
	});

	it("thread without history", () => {
		const db = seed();
		conversation(db);
		expect(wire(assemble(db, { noHistory: true }))).toMatchInlineSnapshot(`"9a9149cff2766214"`);
	});

	it("thread with a summary of truncated history", () => {
		const db = seed("We discussed the quetzal migration at length.");
		for (let i = 0; i < 40; i++) {
			insert(
				db,
				`old-${i}`,
				i % 2 ? "assistant" : "user",
				`${"word ".repeat(400)}${i}`,
				-5_000_000 + i * 1000,
			);
		}
		conversation(db);
		const result = assemble(db, { truncationTargetTokens: 14_000 });
		expect(result.debug.truncated).toBeGreaterThan(0);
		expect(wire(result)).toMatchInlineSnapshot(`"a5f72f340b39846e"`);
	});

	it("thread with a purge", () => {
		const db = seed();
		conversation(db);
		insert(
			db,
			"p1",
			"purge",
			JSON.stringify({ target_ids: ["m2"], summary: "Greeting removed" }),
			-30_000,
		);
		const result = assemble(db);
		expect(JSON.stringify(result.messages)).not.toContain("how can I help");
		expect(wire(result)).toMatchInlineSnapshot(`"8f6e28a87a0dd0f0"`);
	});

	it("thread with an image, with and without vision", () => {
		const db = seed();
		conversation(db);
		insert(
			db,
			"img",
			"user",
			JSON.stringify([
				{ type: "text", text: "look at this" },
				{ type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } },
			]),
			-20_000,
		);
		const caps = {
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: true,
			max_context: 200_000,
		};
		expect(
			wire(assemble(db, { targetCapabilities: { ...caps, vision: true } })),
		).toMatchInlineSnapshot(`"fdb51988c6c67304"`);
		expect(
			wire(assemble(db, { targetCapabilities: { ...caps, vision: false } })),
		).toMatchInlineSnapshot(`"e17cf38ddd691d37"`);
	});

	it("thread with a redacted message", () => {
		const db = seed();
		conversation(db);
		expect(redactMessage(db, "m2", SITE).ok).toBe(true);
		expect(wire(assemble(db))).toMatchInlineSnapshot(`"1f107a25633b9445"`);
	});
});
