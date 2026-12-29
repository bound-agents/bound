import Database from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, InMemoryTurnStateStore } from "@bound/core";
import type { ChatParams, LLMBackend, LLMMessage, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { countTokens } from "@bound/shared";
import { MainAgentLoop } from "../agent-loop";
import { AuxAgentLoop } from "../aux-agent-loop";
import type { BoundPreparedFrame } from "../bound-agent-loop";
import { buildCacheMarkers } from "../cache-marker";
import { assembleContext, frozenClock, rebuildWarmSections } from "../context-assembly";
import { segmentAssembledMessages } from "../delegation-segments";

/**
 * Session-frozen prompt field: the exact `<git-context>` / `<context-files>`
 * bytes a boundless session reads once at attach. They ride the cached
 * `systemPrompt` exactly once (never the varying developer tail), outside the
 * R-VC25 stable volatile subsection, and a change or clear invalidates warm
 * reuse.
 */

const FROZEN = [
	'<git-context head="abc1234" note="frozen">',
	"Git branch: main",
	"Recent commits:",
	"abc1234 feat: frozen marker commit",
	"</git-context>",
	'<context-files note="frozen">',
	'<context-file path="AGENTS.md" mtime="2026-12-01T00:00:00.000Z">',
	"FROZEN-CONTEXT-FILE-BODY-MARKER",
	"</context-file>",
	"</context-files>",
].join("\n");
const ADDITION =
	"You are connected to a boundless terminal client.\nHost: h\nWorking directory: /w";
const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);

let openDbs: Database[] = [];
afterEach(() => {
	for (const db of openDbs) {
		try {
			db.close();
		} catch {
			/* already closed */
		}
	}
	openDbs = [];
});

function seed(): { db: Database; threadId: string; userId: string } {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	openDbs.push(db);
	const threadId = randomUUID();
	const userId = randomUUID();
	const iso = new Date(NOW - 60_000).toISOString();
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
		[userId, "Test User", null, iso, iso, 0],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		[threadId, userId, "web", "local", 0, "T", null, null, null, null, iso, iso, iso, 0],
	);
	insertUser(db, threadId, "hello there", iso);
	return { db, threadId, userId };
}

function insertUser(db: Database, threadId: string, content: string, iso?: string): void {
	const at = iso ?? new Date().toISOString();
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		[randomUUID(), threadId, "user", content, null, null, at, at, "local", 0],
	);
}

function occurrences(haystack: string, needle: string): number {
	return haystack.split(needle).length - 1;
}

function contentText(m: LLMMessage): string {
	return typeof m.content === "string" ? m.content : JSON.stringify(m.content);
}

function assemble(
	db: Database,
	threadId: string,
	userId: string,
	extra: Partial<Parameters<typeof assembleContext>[0]> = {},
) {
	return assembleContext({
		db,
		threadId,
		userId,
		currentModel: "opus",
		hostName: "test-host",
		siteId: "test-site",
		clock: frozenClock(NOW),
		systemPromptAddition: ADDITION,
		...extra,
	});
}

describe("frozenSessionPrompt — cold assembly", () => {
	it("rides systemPrompt exactly once and never any message", () => {
		const { db, threadId, userId } = seed();
		const result = assemble(db, threadId, userId, { frozenSessionPrompt: FROZEN });

		expect(occurrences(result.systemPrompt, FROZEN)).toBe(1);
		for (const m of result.messages) {
			expect(contentText(m)).not.toContain("FROZEN-CONTEXT-FILE-BODY-MARKER");
			expect(contentText(m)).not.toContain("<git-context");
		}
		// The generic addition stays in the varying tail, not the system prompt.
		expect(result.systemPrompt).not.toContain(ADDITION);
		const tail = result.messages[result.messages.length - 1];
		expect(tail.role).toBe("developer");
		expect(contentText(tail).endsWith(ADDITION)).toBe(true);
	});

	it("appends the frozen block as its own system part without perturbing other bytes", () => {
		const { db, threadId, userId } = seed();
		const without = assemble(db, threadId, userId);
		const withFrozen = assemble(db, threadId, userId, { frozenSessionPrompt: FROZEN });

		expect(withFrozen.systemPrompt).toBe(`${without.systemPrompt}\n\n${FROZEN}`);
		expect(JSON.stringify(withFrozen.messages)).toBe(JSON.stringify(without.messages));
	});

	it("keeps the frozen block ahead of the model-resolved suffix", () => {
		const { db, threadId, userId } = seed();
		const result = assemble(db, threadId, userId, {
			frozenSessionPrompt: FROZEN,
			systemPromptSuffix: "MODEL-SUFFIX",
		});
		expect(result.systemPrompt.endsWith(`${FROZEN}\n\nMODEL-SUFFIX`)).toBe(true);
	});

	it("leaves the R-VC25 stable subsection hash and fingerprint unchanged", () => {
		const { db, threadId, userId } = seed();
		const without = assemble(db, threadId, userId);
		const withFrozen = assemble(db, threadId, userId, { frozenSessionPrompt: FROZEN });

		expect(withFrozen.debug.stableSubsectionHash).toBeDefined();
		expect(withFrozen.debug.stableSubsectionHash).toBe(without.debug.stableSubsectionHash);
		expect(withFrozen.debug.stablePrefixInputFingerprint).toBe(
			without.debug.stablePrefixInputFingerprint,
		);
		// The whole-prompt hash does move: the frozen bytes are in systemPrompt.
		expect(withFrozen.debug.stablePrefixHash).not.toBe(without.debug.stablePrefixHash);
	});

	it("records a session-frozen debug section pre-history, counted once", () => {
		const { db, threadId, userId } = seed();
		const without = assemble(db, threadId, userId);
		const withFrozen = assemble(db, threadId, userId, { frozenSessionPrompt: FROZEN });

		const names = withFrozen.debug.sections.map((s) => s.name);
		const frozenIdx = names.indexOf("session-frozen");
		expect(frozenIdx).toBeGreaterThanOrEqual(0);
		expect(frozenIdx).toBeLessThan(names.indexOf("history"));
		expect(names.filter((n) => n === "session-frozen")).toHaveLength(1);
		const frozenTokens = countTokens(FROZEN);
		expect(withFrozen.debug.sections[frozenIdx].tokens).toBe(frozenTokens);

		// Every other section is untouched; the total grows by exactly the block.
		const strip = (s: { name: string }[]) => s.filter((x) => x.name !== "session-frozen");
		expect(strip(withFrozen.debug.sections)).toEqual(strip(without.debug.sections));
		expect(withFrozen.debug.totalEstimated).toBe(without.debug.totalEstimated + frozenTokens);
		expect(without.debug.sections.some((s) => s.name === "session-frozen")).toBe(false);
	});

	it("shifts the system cache-marker offset by exactly the frozen tokens", () => {
		const { db, threadId, userId } = seed();
		const placement = {
			placed: false,
			variant: "fixed" as const,
			index: -1,
			reason: "too-short" as const,
		};
		const without = buildCacheMarkers({
			sections: assemble(db, threadId, userId).debug.sections,
			messagePlacement: placement,
			ttl: "1h",
		});
		const withFrozen = buildCacheMarkers({
			sections: assemble(db, threadId, userId, { frozenSessionPrompt: FROZEN }).debug.sections,
			messagePlacement: placement,
			ttl: "1h",
		});
		const delta = countTokens(FROZEN);
		expect(withFrozen[0].positionTokens).toBe(without[0].positionTokens + delta);
		expect(withFrozen[1].positionTokens).toBe(without[1].positionTokens + delta);
	});

	it("feeds budget-pressure headroom (fires only because of the frozen block)", () => {
		const { db, threadId, userId } = seed();
		const probe = assemble(db, threadId, userId);
		const probeAgain = assemble(db, threadId, userId);
		expect(probeAgain.volatileTokenEstimate).toBe(probe.volatileTokenEstimate);
		const tailTokens = probe.volatileTokenEstimate ?? 0;
		expect(tailTokens).toBeGreaterThan(0);
		// Headroom without the frozen block sits just above the 2,000 threshold.
		// The system prompt rides beside the messages and counts too (#885).
		const contextWindow = tailTokens + countTokens(probe.systemPrompt) + 2005;
		const without = assemble(db, threadId, userId, { contextWindow });
		expect(without.debug.budgetPressure).toBe(false);
		const withFrozen = assemble(db, threadId, userId, {
			contextWindow,
			frozenSessionPrompt: FROZEN,
		});
		expect(countTokens(FROZEN)).toBeGreaterThan(5);
		expect(withFrozen.debug.budgetPressure).toBe(true);
		// Pressure re-renders only the varying tail; the frozen block stays once.
		expect(occurrences(withFrozen.systemPrompt, FROZEN)).toBe(1);
	});

	it("noHistory: rides systemPrompt once, never the developer tail", () => {
		const { db, threadId, userId } = seed();
		const now = new Date(NOW).toISOString();
		db.run(
			"INSERT INTO semantic_memory (id, key, value, tier, created_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?)",
			[randomUUID(), "_standing:nh", "No-history memory", "pinned", now, now, 0],
		);
		const result = assemble(db, threadId, userId, {
			noHistory: true,
			frozenSessionPrompt: FROZEN,
		});
		expect(occurrences(result.systemPrompt, FROZEN)).toBe(1);
		const devs = result.messages.filter((m) => m.role === "developer");
		expect(devs.length).toBeGreaterThan(0);
		for (const m of result.messages) expect(contentText(m)).not.toContain("<git-context");
		expect(contentText(devs[devs.length - 1]).endsWith(ADDITION)).toBe(true);
		expect(result.debug.sections.filter((s) => s.name === "session-frozen")).toHaveLength(1);
	});

	it("an empty frozen value is treated as absent", () => {
		const { db, threadId, userId } = seed();
		const without = assemble(db, threadId, userId);
		const empty = assemble(db, threadId, userId, { frozenSessionPrompt: "" });
		expect(empty.systemPrompt).toBe(without.systemPrompt);
		expect(empty.debug.sections.some((s) => s.name === "session-frozen")).toBe(false);
	});

	it("rebuildWarmSections carries the session-frozen section forward", () => {
		const { db, threadId, userId } = seed();
		const cold = assemble(db, threadId, userId, { frozenSessionPrompt: FROZEN });
		const warm = rebuildWarmSections({
			cachedSections: cold.debug.sections,
			storedMessages: cold.messages,
			volatileCtx: {
				varyingTokenEstimate: 0,
				allVaryingLines: [],
				varyingEnrichmentStartIdx: 0,
				varyingEnrichmentEndIdx: 0,
				taskDigestLines: [],
			} as unknown as Parameters<typeof rebuildWarmSections>[0]["volatileCtx"],
		});
		const frozen = warm.filter((s) => s.name === "session-frozen");
		expect(frozen).toEqual([{ name: "session-frozen", tokens: countTokens(FROZEN) }]);
		expect(warm.map((s) => s.name).indexOf("session-frozen")).toBeLessThan(
			warm.map((s) => s.name).indexOf("history"),
		);
	});
});

describe("frozenSessionPrompt — delegated relay parity", () => {
	it("ships the identical system string and no frozen bytes in any segment", () => {
		const { db, threadId, userId } = seed();
		const result = assemble(db, threadId, userId, { frozenSessionPrompt: FROZEN });
		const segments = segmentAssembledMessages({
			db,
			threadId,
			producerMessages: result.messages,
			nowMs: NOW,
			isRangeCoverable: () => true,
		});
		const wire = JSON.stringify(segments);
		expect(wire).not.toContain("<git-context");
		expect(wire).not.toContain("<context-files");
		expect(wire).not.toContain("FROZEN-CONTEXT-FILE-BODY-MARKER");
		// Local `system` and relay `system` both read assembled.systemPrompt.
		expect(occurrences(result.systemPrompt, FROZEN)).toBe(1);
	});
});

// ─── Loop-level: warm reuse, invalidation, inner-loop refresh ────────────────

class CapturingBackend implements LLMBackend {
	private readonly all: ChatParams[] = [];
	/**
	 * Agent-loop inference calls only — after-run summary/title extraction
	 * shares this backend but does not carry the assembled system prompt.
	 */
	get captured(): ChatParams[] {
		return this.all.filter((p) => (p.system ?? "").includes("## Database Schema"));
	}
	private queue: Array<() => AsyncGenerator<StreamChunk>> = [];
	pushText(text: string): void {
		this.queue.push(async function* () {
			yield { type: "text" as const, content: text };
			yield {
				type: "done" as const,
				usage: {
					input_tokens: 10,
					output_tokens: 5,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
			};
		});
	}
	pushTool(id: string, name: string): void {
		this.queue.push(async function* () {
			yield { type: "tool_use_start" as const, id, name };
			yield { type: "tool_use_args" as const, id, partial_json: "{}" };
			yield { type: "tool_use_end" as const, id };
			yield {
				type: "done" as const,
				usage: {
					input_tokens: 10,
					output_tokens: 5,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
			};
		});
	}
	async *chat(params: ChatParams) {
		this.all.push(params);
		const gen = this.queue.shift();
		if (gen) {
			yield* gen();
			return;
		}
		yield { type: "text" as const, content: "ok" };
		yield {
			type: "done" as const,
			usage: {
				input_tokens: 0,
				output_tokens: 0,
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
			prompt_caching: true,
			vision: false,
			max_context: 200000,
		};
	}
}

type PathLog = { path: string; reason: string };

function loopCtx(db: Database, store: InMemoryTurnStateStore, logs: PathLog[]): AppContext {
	return {
		db,
		logger: {
			debug: () => {},
			info: (msg: string, fields?: Record<string, unknown>) => {
				if (msg === "[agent-loop] Cache path selected" && fields) {
					logs.push({ path: String(fields.path), reason: String(fields.reason) });
				}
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

const sandbox = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };

async function runTurn(
	db: Database,
	threadId: string,
	userId: string,
	backend: CapturingBackend,
	store: InMemoryTurnStateStore,
	frozenSessionPrompt: string | undefined,
): Promise<PathLog[]> {
	const logs: PathLog[] = [];
	const router = new ModelRouter(new Map([["claude-opus", backend]]), "claude-opus");
	const loop = new MainAgentLoop(loopCtx(db, store, logs), sandbox, router, {
		threadId,
		userId,
		systemPromptAddition: ADDITION,
		frozenSessionPrompt,
	});
	await loop.run();
	return logs;
}

function assertWireShape(params: ChatParams, frozen: string | undefined): void {
	const system = params.system ?? "";
	if (frozen) expect(occurrences(system, frozen)).toBe(1);
	else expect(system).not.toContain("<git-context");
	for (const m of params.messages) {
		expect(contentText(m)).not.toContain("<git-context");
		expect(contentText(m)).not.toContain("FROZEN-CONTEXT-FILE-BODY-MARKER");
	}
}

describe("frozenSessionPrompt — MainAgentLoop warm/cold", () => {
	it("stays warm while the frozen value is unchanged and reuses the same system bytes", async () => {
		const { db, threadId, userId } = seed();
		const backend = new CapturingBackend();
		backend.pushText("first");
		backend.pushText("second");
		const store = new InMemoryTurnStateStore();

		const first = await runTurn(db, threadId, userId, backend, store, FROZEN);
		expect(first[0]?.path).toBe("cold");
		insertUser(db, threadId, "follow up");
		const second = await runTurn(db, threadId, userId, backend, store, FROZEN);
		expect(second[0]).toEqual({ path: "warm", reason: "warm-eligible" });

		expect(backend.captured).toHaveLength(2);
		for (const p of backend.captured) assertWireShape(p, FROZEN);
		expect(backend.captured[1].system).toBe(backend.captured[0].system);
	});

	it("invalidates warm reuse when the frozen value changes", async () => {
		const { db, threadId, userId } = seed();
		const backend = new CapturingBackend();
		const store = new InMemoryTurnStateStore();
		await runTurn(db, threadId, userId, backend, store, FROZEN);
		insertUser(db, threadId, "follow up");
		const changed = FROZEN.replaceAll("abc1234", "def5678");
		const logs = await runTurn(db, threadId, userId, backend, store, changed);
		expect(logs[0]).toEqual({ path: "cold", reason: "session-prompt-change" });
		assertWireShape(backend.captured[1], changed);
		expect(backend.captured[1].system).not.toContain("abc1234");
	});

	it("invalidates warm reuse when the frozen value is cleared", async () => {
		const { db, threadId, userId } = seed();
		const backend = new CapturingBackend();
		const store = new InMemoryTurnStateStore();
		await runTurn(db, threadId, userId, backend, store, FROZEN);
		insertUser(db, threadId, "follow up");
		const logs = await runTurn(db, threadId, userId, backend, store, undefined);
		expect(logs[0]).toEqual({ path: "cold", reason: "session-prompt-change" });
		assertWireShape(backend.captured[1], undefined);
	});

	it("invalidates warm reuse when a frozen value first appears", async () => {
		const { db, threadId, userId } = seed();
		const backend = new CapturingBackend();
		const store = new InMemoryTurnStateStore();
		await runTurn(db, threadId, userId, backend, store, undefined);
		insertUser(db, threadId, "follow up");
		const logs = await runTurn(db, threadId, userId, backend, store, FROZEN);
		expect(logs[0]).toEqual({ path: "cold", reason: "session-prompt-change" });
		assertWireShape(backend.captured[1], FROZEN);
	});

	it("inner-loop refresh keeps the system bytes and keeps the block out of the tail", async () => {
		const { db, threadId, userId } = seed();
		const backend = new CapturingBackend();
		backend.pushTool("call-1", "nonexistent_tool");
		backend.pushText("done");
		const store = new InMemoryTurnStateStore();
		await runTurn(db, threadId, userId, backend, store, FROZEN);

		expect(backend.captured.length).toBeGreaterThanOrEqual(2);
		for (const p of backend.captured) assertWireShape(p, FROZEN);
		expect(backend.captured[1].system).toBe(backend.captured[0].system);
		const lastDev = [...backend.captured[1].messages].reverse().find((m) => m.role === "developer");
		expect(lastDev && contentText(lastDev).endsWith(ADDITION)).toBe(true);
	});

	it("noHistory loops still carry the frozen block once in system", async () => {
		const { db, threadId, userId } = seed();
		const backend = new CapturingBackend();
		const router = new ModelRouter(new Map([["claude-opus", backend]]), "claude-opus");
		const logs: PathLog[] = [];
		const loop = new MainAgentLoop(
			loopCtx(db, new InMemoryTurnStateStore(), logs),
			sandbox,
			router,
			{
				threadId,
				userId,
				noHistory: true,
				systemPromptAddition: ADDITION,
				frozenSessionPrompt: FROZEN,
			},
		);
		await loop.run();
		expect(logs[0]).toEqual({ path: "cold", reason: "no-history" });
		assertWireShape(backend.captured[0], FROZEN);
	});
});

describe("frozenSessionPrompt — AuxAgentLoop inheritance", () => {
	class ProbeAux extends AuxAgentLoop {
		frame(resolution: BoundPreparedFrame["resolution"]) {
			return (
				this as unknown as {
					prepareFrame: (input: {
						resolution: BoundPreparedFrame["resolution"];
					}) => Promise<Omit<BoundPreparedFrame, "resolution">>;
				}
			).prepareFrame({ resolution });
		}
	}

	it("assembles the inherited frozen block once into the aux system prompt", async () => {
		const { db, threadId, userId } = seed();
		const backend = new CapturingBackend();
		const router = new ModelRouter(new Map([["claude-opus", backend]]), "claude-opus");
		const ctx = {
			db,
			eventBus: { on: () => {}, off: () => {}, emit: () => {} },
			siteId: "aux-site",
			hostName: "aux-host",
			logger: { debug() {}, info() {}, warn() {}, error() {} },
		} as unknown as AppContext;
		const aux = new ProbeAux(ctx, sandbox, router, {
			threadId,
			userId,
			modelId: "claude-opus",
			systemPromptAddition: ADDITION,
			frozenSessionPrompt: FROZEN,
		});
		const frame = await aux.frame({
			kind: "local",
			modelId: "claude-opus",
			backend,
			max_context: 200000,
		} as BoundPreparedFrame["resolution"]);
		expect(occurrences(frame.assembled.systemPrompt, FROZEN)).toBe(1);
		for (const m of frame.messages) expect(contentText(m)).not.toContain("<git-context");
		expect(frame.assembled.debug.sections.filter((s) => s.name === "session-frozen")).toHaveLength(
			1,
		);
	});
});
