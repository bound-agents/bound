/**
 * An aux thread's errand survives Stage 7 compression.
 *
 * Pre-fix: on a long aux run the errand seed (user row, sender_role "main")
 * fell out of the recent tier. The middle digest rendered it as one
 * `[user] ...` line clamped to 300 chars, cut mid-sentence; the ancient tier
 * dropped it. The only recovery route named `query`, which an aux allowlist
 * may withhold.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema, findLiveMessageByIdAndThread } from "@bound/core";
import type { LLMMessage } from "@bound/llm";
import { countContentTokens } from "@bound/shared";
import { assembleContext, frozenClock } from "../context-assembly";
import { resolveSegments, segmentAssembledMessages } from "../delegation-segments";
import { ERRAND_PIN_MAX_CHARS } from "../errand-pin";
import { createAuxTool } from "../tools/auxiliary";
import type { ToolContext } from "../types";

const THREAD = "aux-thread-0001";
let db: Database;

function ts(i: number): string {
	return new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString();
}

function insert(
	id: string,
	role: string,
	content: string,
	i: number,
	opts: { toolName?: string; metadata?: string } = {},
) {
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, modified_at, host_origin, deleted, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, 'local', 0, ?)",
		[id, THREAD, role, content, opts.toolName ?? null, ts(i), ts(i), opts.metadata ?? null],
	);
}

const MAIN = JSON.stringify({ sender_role: "main" });

/** A long errand whose distinctive ending sits far past the 300-char fold clamp. */
function errandText(tag: string, chars = 4_000): string {
	const filler = `Step ${tag}: read the file, then check the invariant, then report. `;
	return `${filler.repeat(Math.ceil(chars / filler.length)).slice(0, chars)} FINAL-CLAUSE-${tag}: do NOT commit.`;
}

/** Seed `cycles` tool cycles starting at index `start`; returns the next index. */
function seedCycles(start: number, cycles: number, prefix: string): number {
	let i = start;
	for (let c = 0; c < cycles; c++) {
		const callId = `${prefix}-call-${c}`;
		insert(
			`${prefix}-tc-${String(c).padStart(4, "0")}`,
			"tool_call",
			JSON.stringify([
				{ type: "tool_use", id: callId, name: "bash", input: { command: `probe ${c}` } },
			]),
			i++,
		);
		insert(
			`${prefix}-tr-${String(c).padStart(4, "0")}`,
			"tool_result",
			`Exit code: 0\nprobe ${c} ok ${"x".repeat(600)}`,
			i++,
			{ toolName: callId },
		);
	}
	return i;
}

function assemble(contextWindow = 16_000, errandQueryAvailable = false) {
	return assembleContext({
		db,
		threadId: THREAD,
		userId: "u1",
		contextWindow,
		maxOutputTokens: 4_000,
		clock: frozenClock(Date.UTC(2026, 0, 2)),
		errandQueryAvailable,
	});
}

function text(m: LLMMessage): string {
	return typeof m.content === "string" ? m.content : JSON.stringify(m.content);
}

function pinOf(messages: LLMMessage[]): LLMMessage | undefined {
	return messages.find((m) => m.role === "developer" && text(m).startsWith("[Errand pinned"));
}

function setupThread(agentId: string | null) {
	const now = ts(0);
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES ('u1', 'Operator', NULL, ?, ?, 0)",
		[now, now],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted, agent_id) VALUES (?, 'u1', 'aux', 'local', 0, ?, ?, ?, 0, ?)",
		[THREAD, now, now, now, agentId],
	);
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
});

afterEach(() => db.close());

function expectPinBudget(r: ReturnType<typeof assemble>) {
	const pin = pinOf(r.messages);
	if (!pin) throw new Error("Missing errand pin");
	const pinTokens = countContentTokens(pin.content);
	const otherTokens = r.debug.sections
		.filter((s) => s.name !== "errand-pin")
		.reduce((sum, s) => sum + s.tokens, 0);
	expect(r.debug.sections.find((s) => s.name === "errand-pin")?.tokens).toBe(pinTokens);
	expect(r.debug.totalEstimated).toBe(otherTokens + pinTokens);
	expect(r.debug.totalEstimated).toBeLessThanOrEqual(r.debug.effectiveBudget);
	const rendered = r.messages.reduce(
		(sum, m) => sum + countContentTokens(m.content),
		countContentTokens(r.systemPrompt ?? ""),
	);
	expect(rendered).toBeLessThanOrEqual(r.debug.effectiveBudget);
}

describe("aux errand pin", () => {
	it("keeps the errand verbatim after the telescope folds the seed row", () => {
		setupThread("agent-1");
		const errand = errandText("A");
		insert("errand-a-000001", "user", errand, 1, { metadata: MAIN });
		seedCycles(2, 300, "a");

		const r = assemble();
		expect(r.debug.reduction?.reason).toBe("tiered");
		// The seed row itself is no longer at full resolution in the recent tier.
		const recentFull = r.messages.filter((m) => m.role === "user" && text(m).includes(errand));
		expect(recentFull).toHaveLength(0);

		const pin = pinOf(r.messages);
		expect(pin).toBeDefined();
		expect(text(pin as LLMMessage)).toContain(`<errand>\n${errand}\n</errand>`);
		expect(text(pin as LLMMessage)).toContain("FINAL-CLAUSE-A: do NOT commit.");
		expect(text(pin as LLMMessage)).toContain("{m:errand-a}");

		// The pin sits after the compression markers and before the recent tier,
		// so the recent tier's opener and tool pairing are untouched.
		const pinIdx = r.messages.indexOf(pin as LLMMessage);
		const firstToolIdx = r.messages.findIndex(
			(m) => m.role === "tool_call" || m.role === "tool_result",
		);
		expect(pinIdx).toBeLessThan(firstToolIdx);
		expect(r.messages[pinIdx + 1].role).not.toBe("tool_result");
		const ids = new Set<string>();
		for (const m of r.messages) {
			if (m.role !== "tool_call") continue;
			const blocks = typeof m.content === "string" ? JSON.parse(m.content) : m.content;
			for (const b of blocks as Array<{ type: string; id?: string }>) {
				if (b.type === "tool_use" && b.id) ids.add(b.id);
			}
		}
		const orphans = r.messages
			.filter((m) => m.role === "tool_result" && !ids.has(m.tool_use_id as string))
			.map((m) => m.tool_use_id);
		expect(orphans).toEqual([]);
		expectPinBudget(r);
	}, 60_000);

	it("keeps the clamp active when a maximum-size errand exceeds the history window", () => {
		setupThread("agent-1");
		const prefix = "UNIQUE-ERRAND-START ";
		const errand = prefix + "🧪".repeat((ERRAND_PIN_MAX_CHARS - prefix.length) / 2);
		expect(errand).toHaveLength(ERRAND_PIN_MAX_CHARS);
		insert("errand-a-000001", "user", errand, 1, { metadata: MAIN });
		seedCycles(2, 300, "a");

		const r = assemble(8_000);
		expect(r.debug.reduction?.exceptions).not.toContain("nonpositive-hard-ceiling");
		const pin = pinOf(r.messages);
		if (!pin) throw new Error("Missing errand pin");
		const body = text(pin).split("<errand>\n")[1].split("\n</errand>")[0];
		expect(body).not.toBe(errand);
		expect(body.isWellFormed()).toBe(true);
		expect(errand.startsWith(body)).toBe(true);
		expect(
			r.messages
				.map(text)
				.join("\n")
				.match(/UNIQUE-ERRAND-START/g),
		).toHaveLength(1);
		expectPinBudget(r);
	});

	it("is byte-identical across cold rebuilds (cache-stable, pure)", () => {
		setupThread("agent-1");
		insert("errand-a-000001", "user", errandText("A"), 1, { metadata: MAIN });
		seedCycles(2, 300, "a");
		const first = assemble();
		const second = assemble();
		expect(JSON.stringify(second.messages)).toBe(JSON.stringify(first.messages));
		expect(second.systemPrompt).toBe(first.systemPrompt);
	}, 60_000);

	it("pins nothing while the errand is still in the recent tier", () => {
		setupThread("agent-1");
		insert("errand-a-000001", "user", errandText("A"), 1, { metadata: MAIN });
		seedCycles(2, 3, "a");
		const r = assemble();
		expect(pinOf(r.messages)).toBeUndefined();
	});

	it("does not pin on main-agent threads", () => {
		setupThread(null);
		insert("errand-a-000001", "user", errandText("A"), 1, { metadata: MAIN });
		seedCycles(2, 300, "a");
		expect(pinOf(assemble().messages)).toBeUndefined();
	}, 60_000);

	it("a later errand to the same thread supersedes the earlier one", () => {
		setupThread("agent-1");
		insert("errand-a-000001", "user", errandText("A"), 1, { metadata: MAIN });
		let i = seedCycles(2, 150, "a");
		insert("errand-b-000002", "user", errandText("B"), i++, { metadata: MAIN });
		seedCycles(i, 300, "b");

		const pin = pinOf(assemble().messages);
		expect(pin).toBeDefined();
		const body = text(pin as LLMMessage);
		expect(body).toContain("FINAL-CLAUSE-B: do NOT commit.");
		expect(body).not.toContain("FINAL-CLAUSE-A");
		expect(body).toContain("superseded by the one above: {m:errand-a}");
	}, 60_000);

	it("an operator follow-up user message does not displace the errand pin", () => {
		setupThread("agent-1");
		insert("errand-a-000001", "user", errandText("A"), 1, { metadata: MAIN });
		let i = seedCycles(2, 300, "a");
		insert("user-followup-01", "user", "status?", i++, {
			metadata: JSON.stringify({ sender_role: "user" }),
		});
		seedCycles(i, 2, "c");
		const pin = pinOf(assemble().messages);
		expect(text(pin as LLMMessage)).toContain("FINAL-CLAUSE-A");
	}, 60_000);

	it("keeps a Unicode-safe prefix and names only an available recovery route", () => {
		setupThread("agent-1");
		const prefix = "a".repeat(ERRAND_PIN_MAX_CHARS - 1);
		const huge = `${prefix}🧪\n\tTAIL`;
		insert("errand-h-000001", "user", huge, 1, { metadata: MAIN });
		seedCycles(2, 300, "h");

		const restricted = assemble(20_000);
		const restrictedPin = pinOf(restricted.messages);
		if (!restrictedPin) throw new Error("Missing errand pin");
		expect(text(restrictedPin)).toContain(`<errand>\n${prefix}\n</errand>`);
		expect(text(restrictedPin)).not.toMatch(/query|bms_read|bms_bash|TAIL/);
		expectPinBudget(restricted);

		const allowed = assemble(20_000, true);
		const allowedPin = pinOf(allowed.messages);
		if (!allowedPin) throw new Error("Missing errand pin");
		const needle = text(allowedPin).match(/query: "(SELECT [^\n]+)" \(/)?.[1];
		if (!needle) throw new Error("Missing errand recovery SQL");
		const pageSql = needle.replace(/1, 4000/, "32000, 4000");
		const page = db.query<{ body_json: string }, []>(pageSql).get();
		expect(JSON.parse(page?.body_json ?? "null")).toBe("🧪\n\tTAIL");
	});

	it("relays the pin inline, unchanged when a legacy file copy arrives on the consumer", () => {
		setupThread("agent-1");
		const huge = errandText("H", ERRAND_PIN_MAX_CHARS + 5_000);
		const id = "errand-h-000001";
		insert(id, "user", huge, 1, { metadata: MAIN });
		seedCycles(2, 300, "h");
		const remote = new Database(db.serialize());
		try {
			const r = assemble(20_000, true);
			const nowMs = Date.UTC(2026, 0, 2);
			const segments = segmentAssembledMessages({
				db,
				threadId: THREAD,
				producerMessages: r.messages,
				nowMs,
				isRangeCoverable: () => true,
			});
			const pin = pinOf(r.messages);
			expect(pin).toBeDefined();
			expect(segments).toContainEqual({ kind: "inline", message: pin });
			expect(pinOf(resolveSegments(segments, remote, nowMs))).toEqual(pin);
			remote.run(
				"INSERT INTO files (id, path, content, is_binary, size_bytes, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, 0, ?, ?, ?, 'local', 0)",
				[
					"legacy-copy",
					`/.aux-errands/${THREAD}/${id}.md`,
					huge,
					Buffer.byteLength(huge),
					ts(2),
					ts(2),
				],
			);
			expect(pinOf(resolveSegments(segments, remote, nowMs))).toEqual(pin);
			const resumed = assembleContext({
				db: remote,
				threadId: THREAD,
				userId: "u1",
				contextWindow: 20_000,
				maxOutputTokens: 4_000,
				clock: frozenClock(nowMs),
				errandQueryAvailable: true,
			});
			expect(pinOf(resumed.messages)).toEqual(pin);
		} finally {
			remote.close();
		}
	});

	it("persists the full invocation errand only in its seed message", async () => {
		setupThread(null);
		let auxThread = "";
		const ctx = {
			db,
			siteId: "local",
			threadId: THREAD,
			eventBus: { emit: () => {} },
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			auxLoopRunner: async (args: { threadId: string }) => {
				auxThread = args.threadId;
				return { summary: "done" };
			},
		} as unknown as ToolContext;
		const exec = createAuxTool(ctx).execute as NonNullable<
			ReturnType<typeof createAuxTool>["execute"]
		>;
		await exec({ action: "define", name: "test-agent", persona: "test" });
		const huge = errandText("H", ERRAND_PIN_MAX_CHARS + 5_000);
		await exec({ action: "invoke", name: "test-agent", instructions: huge });
		expect(auxThread).not.toBe("");
		const seed = db
			.query<{ id: string }, [string]>(
				"SELECT id FROM messages WHERE thread_id = ? AND role = 'user'",
			)
			.get(auxThread);
		expect(findLiveMessageByIdAndThread(db, seed?.id ?? "", auxThread)?.content).toBe(huge);
		expect(db.query("SELECT id FROM files").all()).toEqual([]);
	});
});
