/**
 * #1085 step 9 S5d: the loop hands the external-turn hook an `assemble` callback. It
 * assembles the thread cold, with parts, from the same inputs as a native cold
 * assembly, and writes no loop, cache or database state.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema } from "@bound/core";
import type { ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { MainAgentLoop } from "../agent-loop";
import { AuxAgentLoop } from "../aux-agent-loop";
import { frozenClock } from "../context-assembly";
import type {
	ExternalTurnHook,
	ExternalTurnHookInput,
	ExternalTurnRunResult,
} from "../external-turn-runner";
import { buildExternalWake, type ExternalWakeBuildInput } from "../external-wake-builder";

const SITE = "site-local";
const LOGICAL = "shared-model";
const EXT = "a-ext";
const NATIVE = "b-native";
const EXT_ROUTE = `${SITE}:test:${EXT}`;
const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const CALLER = {
	triggers: [{ message_id: "m1" }],
	triggerCount: 1,
	ownerUserId: "u",
	fileReadScope: "all" as const,
	thinkingLevel: "high" as const,
	confirmedWatermark: "0000000000000_0000_0000000000000000",
};

class RecordingBackend implements LLMBackend {
	calls = 0;
	requests: ChatParams[] = [];
	async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
		if (!String(params.system ?? "").includes("running summary of a conversation")) {
			this.calls++;
			this.requests.push(params);
		}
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

type Step = (input: ExternalTurnHookInput) => ExternalTurnRunResult;

function hookOf(steps: Step[]): { hook: ExternalTurnHook; built: ExternalWakeBuildInput[] } {
	const built: ExternalWakeBuildInput[] = [];
	return {
		built,
		hook: {
			admits: () => true,
			pathSupported: () => true,
			run: async (input) => {
				const step = steps.shift();
				if (!step) throw new Error("hook called more often than expected");
				return step(input);
			},
		},
	};
}

const REDIRECT: ExternalTurnRunResult = {
	kind: "redirect",
	wakeId: null,
	routeId: EXT_ROUTE,
	reason: "version_gate",
	take: null,
};
const RESULT: ExternalTurnRunResult = {
	kind: "result",
	wakeId: "w1",
	turnId: "t1",
	status: "ok",
	message: null as never,
	take: "w1",
};

describe("external turn hook: assemble (S5d)", () => {
	let db: Database;
	let threadId: string;
	let ext: RecordingBackend;
	let native: RecordingBackend;
	let router: ModelRouter;

	function addMessage(content: string, at: string, id = randomUUID()): string {
		db.run(
			`INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted)
			 VALUES (?, ?, 'user', ?, ?, ?, ?, 0)`,
			[id, threadId, content, at, at, SITE],
		);
		return id;
	}

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		threadId = randomUUID();
		const at = new Date(NOW - 60_000).toISOString();
		db.run(
			"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES ('u', 'U', NULL, ?, ?, 0)",
			[at, at],
		);
		db.run(
			`INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted, model_hint)
			 VALUES (?, 'u', 'web', ?, ?, ?, ?, 0, ?)`,
			[threadId, SITE, at, at, at, LOGICAL],
		);
		addMessage("hello", at, "m1");
		ext = new RecordingBackend();
		native = new RecordingBackend();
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
				[EXT, { routeId: EXT_ROUTE, reasoningOrigin: `${SITE}:test` }],
				[NATIVE, { routeId: `${SITE}:test:${NATIVE}`, reasoningOrigin: `${SITE}:test` }],
			]),
		);
	});

	afterEach(() => db.close());

	/** A detail memory entry last accessed 30 days ago: a cold assembly renders and bumps it. */
	function seedStaleDetail(): void {
		const old = new Date(NOW - 30 * 86_400_000).toISOString();
		db.run(
			`INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, last_accessed_at, deleted, tier)
			 VALUES ('mem-stale', 'topic:stale-entry', 'stale body', 'test', ?, ?, ?, 0, 'detail')`,
			[old, old, old],
		);
	}

	function ctx(store?: Map<string, unknown>): AppContext {
		return {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: { on: () => {}, off: () => {}, emit: () => {} },
			hostName: "test-host",
			siteId: SITE,
			...(store ? { turnStateStore: store } : {}),
		} as unknown as AppContext;
	}

	function mainLoop(
		externalTurn?: ExternalTurnHook,
		store?: Map<string, unknown>,
		extra: Record<string, unknown> = {},
	): MainAgentLoop {
		const loop = new MainAgentLoop(
			ctx(store),
			{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
			router,
			{
				threadId,
				userId: "u",
				modelId: LOGICAL,
				...(externalTurn ? { externalTurn } : {}),
				...extra,
			},
		);
		(loop as unknown as { assemblyClock: unknown }).assemblyClock = frozenClock(NOW);
		return loop;
	}

	function countAssemblies(loop: object): { n: number } {
		const counter = { n: 0 };
		const raw = loop as { assembleExternalContext: (...a: unknown[]) => unknown };
		const orig = raw.assembleExternalContext.bind(loop);
		raw.assembleExternalContext = (...a: unknown[]) => {
			counter.n++;
			return orig(...a);
		};
		return counter;
	}

	async function nativeColdFrame(
		resolution: unknown,
	): Promise<{ systemPrompt: unknown; messages: unknown }> {
		const loop = mainLoop();
		const raw = loop as unknown as {
			prepareFrame: (i: { resolution: unknown }) => Promise<{
				assembled: { systemPrompt: unknown; messages: unknown };
			}>;
		};
		// A native cold frame of the same thread on the same resolution.
		const frame = await raw.prepareFrame({ resolution });
		return { systemPrompt: frame.assembled.systemPrompt, messages: frame.assembled.messages };
	}

	it("assembles the same context as a cold native assembly of the thread", async () => {
		let seen: unknown;
		const { hook, built } = hookOf([
			(input) => {
				seen = input.resolution;
				built.push(input.assemble(CALLER));
				return RESULT;
			},
		]);
		const snap = db.serialize();
		const result = await mainLoop(hook).run();
		expect(result.outcome).toBe("completed");
		expect(built).toHaveLength(1);
		const a = built[0]?.assembled as unknown as { systemPrompt: unknown; messages: unknown };
		db.close();
		db = Database.deserialize(snap);
		const cold = await nativeColdFrame(seen);
		expect(a.systemPrompt).toEqual(cold.systemPrompt);
		expect(a.messages).toEqual(cold.messages);
		expect(built[0]?.assembled.parts).toBeDefined();
		expect(built[0]?.routeId).toBe(EXT_ROUTE);
		expect(built[0]?.routeHostSiteId).toBe(SITE);
		expect(built[0]?.model).toBe(LOGICAL);
		expect(built[0]?.thinkingLevel).toBe("high");
		expect(built[0]?.nowMs).toBe(NOW);
		expect(built[0]?.agent).toEqual({ kind: "main" });
	});

	it("a second call sees a message added and one redacted in between", async () => {
		const later = new Date(NOW - 30_000).toISOString();
		const { hook, built } = hookOf([
			(input) => {
				built.push(input.assemble(CALLER));
				addMessage("second message", later);
				db.run("UPDATE messages SET content = '[redacted]', modified_at = ? WHERE id = 'm1'", [
					later,
				]);
				built.push(input.assemble(CALLER));
				return RESULT;
			},
		]);
		await mainLoop(hook).run();
		const text = (b?: ExternalWakeBuildInput) =>
			JSON.stringify((b?.assembled as unknown as { messages: unknown }).messages);
		expect(text(built[0])).toContain("hello");
		expect(text(built[0])).not.toContain("second message");
		expect(text(built[1])).toContain("second message");
		expect(text(built[1])).not.toContain("hello");
	});

	it("a native turn after a redirect sends the same request and caches the same state", async () => {
		seedStaleDetail();
		const snap = db.serialize();
		const runOnce = async (callAssemble: boolean) => {
			db.close();
			db = Database.deserialize(snap);
			const store = new Map<string, unknown>();
			const { hook } = hookOf([
				(input) => {
					if (callAssemble) input.assemble(CALLER);
					return REDIRECT;
				},
			]);
			native.requests = [];
			const result = await mainLoop(hook, store).run();
			expect(result.outcome).toBe("completed");
			const req = native.requests[0];
			const cached = store.get(threadId) as {
				messages: unknown;
				systemPrompt: unknown;
				key: unknown;
			};
			return {
				request: { system: req?.system, messages: req?.messages, tools: req?.tools },
				cached: {
					messages: cached?.messages,
					systemPrompt: cached?.systemPrompt,
					key: cached?.key,
				},
			};
		};
		const without = await runOnce(false);
		const withAssemble = await runOnce(true);
		expect(native.calls).toBe(2);
		expect(withAssemble.request).toEqual(without.request);
		expect(withAssemble.cached).toEqual(without.cached);
	});

	it("an auxiliary run keeps its own identity", async () => {
		db.run("UPDATE threads SET agent_id = 'agent-7', interface = 'aux' WHERE id = ?", [threadId]);
		const { hook, built } = hookOf([
			(input) => {
				built.push(input.assemble(CALLER));
				return RESULT;
			},
		]);
		const loop = new AuxAgentLoop(
			ctx(),
			{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
			router,
			{
				threadId,
				userId: "u",
				modelId: LOGICAL,
				personaOverride: "UNIQUE-AUX-PERSONA",
				externalTurn: hook,
			},
		);
		await loop.run();
		expect(built[0]?.agent).toEqual({ kind: "aux", id: "agent-7" });
		expect(
			String((built[0]?.assembled as unknown as { systemPrompt: unknown }).systemPrompt),
		).toContain("UNIQUE-AUX-PERSONA");
	});

	it("a wake built from the result passes buildExternalWake", async () => {
		const { hook, built } = hookOf([
			(input) => {
				built.push(input.assemble(CALLER));
				return RESULT;
			},
		]);
		await mainLoop(hook).run();
		const wake = buildExternalWake(db, built[0] as ExternalWakeBuildInput);
		expect(wake.ok).toBe(true);
	});

	it("nothing is assembled when the hook is absent or the pick is native", async () => {
		const none = mainLoop();
		const c1 = countAssemblies(none);
		await none.run();
		const { hook } = hookOf([]);
		hook.pathSupported = () => false;
		const gated = mainLoop(hook);
		const c2 = countAssemblies(gated);
		await gated.run();
		expect({ none: c1.n, gated: c2.n }).toEqual({ none: 0, gated: 0 });
		expect(native.calls).toBe(2);
	});

	// The bytes a boundless session attached in /w/repo sends as `frozenSessionPrompt`
	// (less/src/tools/registry.ts buildSessionPrompt: git context, then context files).
	const FROZEN =
		'<git-context>\nBranch: main\n</git-context>\n<context-files>\n<file path="AGENTS.md">Use tabs.</file>\n</context-files>';
	const SESSION_META = JSON.stringify({
		cwd: "/w/repo",
		os: "darwin",
		shell: "posix",
		features: ["copy-transfer"],
	});

	/** A client_sessions row as websocket.ts recordClientSession writes it for a boundless attach. */
	function addSession(
		thread: string,
		opts: {
			deleted?: 0 | 1;
			meta?: string | null;
			conn?: string;
			satellite?: string | null;
			at?: number;
		} = {},
	): void {
		const at = new Date(opts.at ?? NOW - 50_000).toISOString();
		const conn = opts.conn ?? "conn-1";
		db.run(
			`INSERT INTO client_sessions (id, connection_id, thread_id, site_id, client_tools, satellite_ref, satellite_meta, created_at, modified_at, deleted)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[
				`${conn}::${thread}::${at}`,
				conn,
				thread,
				SITE,
				JSON.stringify([{ type: "function", function: { name: "boundless_read" } }]),
				opts.satellite === undefined ? "bound@test-host" : opts.satellite,
				opts.meta === undefined ? SESSION_META : opts.meta,
				at,
				at,
				opts.deleted ?? 0,
			],
		);
	}

	function assembling(): { hook: ExternalTurnHook; built: ExternalWakeBuildInput[] } {
		const got: ExternalWakeBuildInput[] = [];
		const { hook } = hookOf([
			(input) => {
				got.push(input.assemble(CALLER));
				return RESULT;
			},
		]);
		return { hook, built: got };
	}

	async function projectOf(loop: { run(): Promise<unknown> }, got: ExternalWakeBuildInput[]) {
		await loop.run();
		const wake = buildExternalWake(db, got[0] as ExternalWakeBuildInput);
		return wake.ok ? wake.wake.context.project : wake.reason;
	}

	const LABELLED = { text: FROZEN, satellite: "bound@test-host", directory: "/w/repo" };
	const SESSION = {
		frozenSessionPrompt: FROZEN,
		connectionId: "conn-1",
		frozenSessionPromptConnectionId: "conn-1",
	};

	// Two sessions on one thread: tool routing picked one connection, the frozen prompt
	// came from the other. The prompt carries its own connection's satellite and directory.
	for (const [tools, prompt] of [
		["conn-1", "conn-2"],
		["conn-2", "conn-1"],
	] as const) {
		const meta = (cwd: string) => JSON.stringify({ cwd, os: "darwin", shell: "posix" });
		const twoSessions = () => {
			addSession(threadId, { conn: tools, satellite: "tools@a", meta: meta("/tools") });
			addSession(threadId, { conn: prompt, satellite: "prompt@b", meta: meta("/prompt") });
		};
		const config = {
			frozenSessionPrompt: FROZEN,
			connectionId: tools,
			frozenSessionPromptConnectionId: prompt,
		};
		const FROM_PROMPT = { text: FROZEN, satellite: "prompt@b", directory: "/prompt" };

		it(`main: tools on ${tools}, prompt on ${prompt}: the prompt's session labels it`, async () => {
			twoSessions();
			const h = assembling();
			expect(await projectOf(mainLoop(h.hook, undefined, config), h.built)).toEqual(FROM_PROMPT);
		});

		it(`aux: tools on ${tools}, prompt on ${prompt}: the prompt's session labels it`, async () => {
			db.run("UPDATE threads SET agent_id = 'agent-7', interface = 'aux' WHERE id = ?", [threadId]);
			twoSessions();
			const h = assembling();
			const loop = new AuxAgentLoop(
				ctx(),
				{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
				router,
				{ threadId, userId: "u", modelId: LOGICAL, externalTurn: h.hook, ...config },
			);
			expect(await projectOf(loop, h.built)).toEqual(FROM_PROMPT);
		});
	}

	it("a frozen prompt whose source connection is unknown is refused", async () => {
		addSession(threadId);
		const h = assembling();
		const loop = mainLoop(h.hook, undefined, {
			frozenSessionPrompt: FROZEN,
			connectionId: "conn-1",
		});
		expect(await projectOf(loop, h.built)).toBe("invalid");
	});

	it("a boundless session's frozen prompt is carried with its satellite and directory", async () => {
		addSession(threadId);
		const h = assembling();
		expect(await projectOf(mainLoop(h.hook, undefined, SESSION), h.built)).toEqual(LABELLED);
	});

	it("a thread without project instructions carries none", async () => {
		addSession(threadId);
		const h = assembling();
		const loop = mainLoop(h.hook, undefined, { connectionId: "conn-1" });
		expect(await projectOf(loop, h.built)).toBeNull();
	});

	it("a session whose satellite went offline still names it", async () => {
		addSession(threadId, { deleted: 1 });
		const h = assembling();
		expect(await projectOf(mainLoop(h.hook, undefined, SESSION), h.built)).toEqual(LABELLED);
	});

	it("an auxiliary run inheriting its parent's session names the parent's satellite", async () => {
		db.run("UPDATE threads SET agent_id = 'agent-7', interface = 'aux' WHERE id = ?", [threadId]);
		addSession("parent-thread");
		const h = assembling();
		const loop = new AuxAgentLoop(
			ctx(),
			{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
			router,
			{ threadId, userId: "u", modelId: LOGICAL, externalTurn: h.hook, ...SESSION },
		);
		expect(await projectOf(loop, h.built)).toEqual(LABELLED);
	});

	it("a session that declared no directory is refused, never given one", async () => {
		addSession(threadId, { meta: null });
		const h = assembling();
		expect(await projectOf(mainLoop(h.hook, undefined, SESSION), h.built)).toBe("invalid");
	});

	it("the project origin leaves the native request unchanged", async () => {
		addSession(threadId);
		const h = hookOf([
			(input) => {
				input.assemble(CALLER);
				return REDIRECT;
			},
		]);
		await mainLoop(h.hook, undefined, SESSION).run();
		await mainLoop(undefined, undefined, SESSION).run();
		expect(native.requests).toHaveLength(2);
		expect(native.requests[0]?.system).toEqual(native.requests[1]?.system);
		expect(String(native.requests[0]?.system)).toContain(FROZEN);
	});

	it("assemble writes no loop, cache or database state", async () => {
		seedStaleDetail();
		for (const aux of [false, true]) {
			const store = new Map<string, unknown>();
			let loop: object | undefined;
			const fields = ["currentTail", "lastContextDebug", "frameSources", "frameEditSeq"];
			const state = () =>
				JSON.stringify({
					aux,
					fields: fields.map((f) => (loop as Record<string, unknown>)[f] ?? null),
					store: [...store.entries()],
					detailAccess: db
						.query("SELECT last_accessed_at FROM semantic_memory WHERE id = 'mem-stale'")
						.get(),
					db: new Bun.CryptoHasher("sha256").update(db.serialize()).digest("hex"),
				});
			const seen: string[] = [];
			const { hook } = hookOf([
				(input) => {
					seen.push(state());
					input.assemble(CALLER);
					seen.push(state());
					return RESULT;
				},
			]);
			loop = aux
				? new AuxAgentLoop(
						ctx(store),
						{ exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
						router,
						{ threadId, userId: "u", modelId: LOGICAL, externalTurn: hook },
					)
				: mainLoop(hook, store);
			await (loop as MainAgentLoop).run();
			expect(seen).toHaveLength(2);
			expect(JSON.parse(seen[1] ?? "")).toEqual(JSON.parse(seen[0] ?? ""));
		}
	});

	type Raw = { externalWakeInput: (...a: unknown[]) => ExternalWakeBuildInput };

	it("a route without a RouteId throws before anything is assembled", () => {
		const loop = mainLoop();
		const c = countAssemblies(loop);
		const raw = loop as unknown as Raw;
		expect(() =>
			raw.externalWakeInput({ kind: "local", modelId: EXT }, null, SITE, CALLER),
		).toThrow("no RouteId");
		expect(c.n).toBe(0);
	});

	it("the resolution's effort wins only when it is a level the wake accepts", () => {
		const loop = mainLoop();
		(loop as unknown as { assembleExternalContext: () => unknown }).assembleExternalContext =
			() => ({
				assembled: {},
				nowMs: NOW,
				tools: [],
			});
		const raw = loop as unknown as Raw;
		const level = (effort: unknown) =>
			raw.externalWakeInput({ kind: "local", modelId: EXT, effort }, EXT_ROUTE, SITE, CALLER)
				.thinkingLevel;
		expect([level("low"), level("bogus"), level(undefined)]).toEqual(["low", "high", "high"]);
	});
});
