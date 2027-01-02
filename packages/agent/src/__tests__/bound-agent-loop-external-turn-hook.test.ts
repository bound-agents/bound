/**
 * #1085 step 9 S5d: the hook after a run's first model resolution (R-ET70). An
 * external route branches to the injected hook (`runExternalTurn` in the later
 * slices) only when the hook admits a whole turn and the route host passes the
 * path gate; every other run resolves and runs exactly as before.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	EXTERNAL_WAKE_MIN_VERSION,
	enqueueNotification,
} from "@bound/core";
import type { ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { LLMError, ModelRouter } from "@bound/llm";
import { MainAgentLoop } from "../agent-loop";
import {
	type ExternalTurnHook,
	type ExternalTurnHookInput,
	type ExternalTurnRunResult,
	externalTurnLoopEnd,
} from "../external-turn-runner";
import type { ExternalWakeBuildInput } from "../external-wake-builder";

const SITE = "site-local";
const LOGICAL = "shared-model";
const EXT = "a-ext";
const NATIVE = "b-native";
const EXT_ROUTE = `${SITE}:test:${EXT}`;

class CountingBackend implements LLMBackend {
	calls = 0;
	summaryCalls = 0;
	async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
		if (!String(params.system ?? "").includes("running summary of a conversation")) this.calls++;
		else this.summaryCalls++;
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

function fakeHook(
	results: ExternalTurnRunResult[],
	opts: { admits?: () => boolean; pathSupported?: (site: string) => boolean } = {},
) {
	const calls: ExternalTurnHookInput[] = [];
	const hook: ExternalTurnHook = {
		admits: opts.admits ?? (() => true),
		pathSupported: opts.pathSupported ?? (() => true),
		run: async (input) => {
			calls.push(input);
			const next = results.shift();
			if (!next) throw new Error("hook called more often than expected");
			return next;
		},
	};
	return { hook, calls };
}

describe("external turn hook after the first resolution (S5d)", () => {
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
				[EXT, { routeId: EXT_ROUTE, reasoningOrigin: `${SITE}:test` }],
				[NATIVE, { routeId: `${SITE}:test:${NATIVE}`, reasoningOrigin: `${SITE}:test` }],
			]),
		);
	});

	afterEach(() => db.close());

	function makeLoop(externalTurn?: ExternalTurnHook, noTools = false, abortSignal?: AbortSignal) {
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
			{
				threadId,
				userId: "u",
				modelId: LOGICAL,
				noTools,
				...(externalTurn ? { externalTurn } : {}),
				...(abortSignal ? { abortSignal } : {}),
			},
		);
	}

	it("no hook: the run stays native", async () => {
		const loop = makeLoop();
		const result = await loop.run();
		expect(result.outcome).toBe("completed");
		expect(ext.calls).toBe(0);
		expect(native.calls).toBe(1);
		expect(loop.externalTurnOutcome).toBeNull();
	});

	it("with the shipped gate (null minimum) the hook admits nothing and is never called", async () => {
		expect(EXTERNAL_WAKE_MIN_VERSION).toBeNull();
		const { hook, calls } = fakeHook([], { admits: () => EXTERNAL_WAKE_MIN_VERSION !== null });
		const result = await makeLoop(hook).run();
		expect(result.outcome).toBe("completed");
		expect(calls).toHaveLength(0);
		expect(ext.calls).toBe(0);
		expect(native.calls).toBe(1);
	});

	it("an admitted external route hands the run to the hook; no model request is made", async () => {
		const { hook, calls } = fakeHook([
			{
				kind: "result",
				wakeId: "w1",
				turnId: "t1",
				status: "ok",
				message: null as never,
				take: "w1",
			},
		]);
		const loop = makeLoop(hook);
		const acquired: string[] = [];
		const rawLoop = loop as unknown as { acquireSummaryBackend: (id: string) => LLMBackend | null };
		const origAcquire = rawLoop.acquireSummaryBackend.bind(loop);
		rawLoop.acquireSummaryBackend = (id: string) => {
			acquired.push(id);
			return origAcquire(id);
		};
		const result = await loop.run();
		expect(result.outcome).toBe("completed");
		expect(result.error).toBeUndefined();
		expect(calls).toHaveLength(1);
		expect(calls[0]?.routeId).toBe(EXT_ROUTE);
		expect(calls[0]?.routeSiteId).toBe(SITE);
		expect(calls[0]?.redirected).toBe(false);
		expect(ext.calls).toBe(0);
		expect(native.calls).toBe(0);
		expect(loop.externalTurnOutcome?.take).toBe("w1");
		expect(result.externalTurn).toEqual({ kind: "result", take: "w1" });
		await new Promise((r) => setTimeout(r, 50));
		expect(ext.summaryCalls + native.summaryCalls).toBe(1);
		// The summary backend comes from the normal selection of the thread's model,
		// not from the run's external resolution (its concrete backend id).
		expect(acquired[0]).toBe(LOGICAL);
	});

	it("a route host below the path gate is excluded and the run stays native, hook not called", async () => {
		const seen: string[] = [];
		const { hook, calls } = fakeHook([], {
			pathSupported: (site) => {
				seen.push(site);
				return false;
			},
		});
		const result = await makeLoop(hook).run();
		expect(result.outcome).toBe("completed");
		expect(seen).toEqual([SITE]);
		expect(calls).toHaveLength(0);
		expect(ext.calls).toBe(0);
		expect(native.calls).toBe(1);
	});

	it("a noTools run never asks for a whole turn", async () => {
		const { hook, calls } = fakeHook([]);
		await makeLoop(hook, true).run();
		expect(calls).toHaveLength(0);
		expect(ext.calls).toBe(0);
		expect(native.calls).toBe(1);
	});

	it("redirect by route ID resolves once more without that route and runs natively", async () => {
		const { hook, calls } = fakeHook([
			{ kind: "redirect", wakeId: null, routeId: EXT_ROUTE, reason: "version_gate", take: null },
		]);
		const loop = makeLoop(hook);
		const result = await loop.run();
		expect(result.outcome).toBe("completed");
		expect(calls).toHaveLength(1);
		expect(ext.calls).toBe(0);
		expect(native.calls).toBe(1);
		expect(loop.externalTurnOutcome?.kind).toBe("redirect");
	});

	it("redirect with a null route ID excludes the route host's routes", async () => {
		const { hook, calls } = fakeHook([
			{ kind: "redirect", wakeId: "w0", routeId: null, reason: "refused", take: "w0" },
		]);
		const loop = makeLoop(hook);
		const result = await loop.run();
		expect(result.outcome).toBe("completed");
		expect(calls).toHaveLength(1);
		expect(ext.calls).toBe(0);
		expect(native.calls).toBe(1);
		expect(loop.externalTurnOutcome?.take).toBe("w0");
		// The native run that followed still hands the redirect's take to the caller.
		expect(result.externalTurn).toEqual({ kind: "redirect", take: "w0" });
	});

	it("a stale failure ends the run model-failed; interrupted and released end it aborted, no model request", async () => {
		const failed = fakeHook([
			{ kind: "failed", wakeId: "w1", routeId: EXT_ROUTE, reason: "stale", take: "w1" },
		]);
		const r1 = await makeLoop(failed.hook).run();
		expect(r1.outcome).toBe("model-failed");
		expect(r1.error).toContain("failed");

		const interrupted = fakeHook([{ kind: "interrupted", wakeId: "w2", take: "w2" }]);
		const r2 = await makeLoop(interrupted.hook).run();
		expect(r2.outcome).toBe("aborted");
		expect(r2.abortReason).toBe("external turn interrupted");

		const released = fakeHook([{ kind: "released", wakeId: "w3", take: null }]);
		const loop3 = makeLoop(released.hook);
		const r3 = await loop3.run();
		expect(r3.outcome).toBe("aborted");
		expect(r3.abortReason).toBe("external turn released");
		expect(loop3.externalTurnOutcome?.take).toBeNull();
		expect(r3.externalTurn).toEqual({ kind: "released", take: null });
		expect(ext.calls + native.calls).toBe(0);
	});

	it("the run result carries only the outcome kind and take, never wake text", async () => {
		const r = await makeLoop(
			fakeHook([
				{
					kind: "result",
					wakeId: "w9",
					turnId: "t9",
					status: "ok",
					message: { content: "secret wake text" } as never,
					take: "w9",
				},
			]).hook,
		).run();
		expect(Object.keys(r.externalTurn ?? {}).sort()).toEqual(["kind", "take"]);
		expect(JSON.stringify(r)).not.toContain("secret wake text");
		const none = await makeLoop().run();
		expect(none.externalTurn).toBeUndefined();
	});

	it("outcomes that may have run carry mayHaveRun; refusals known not to have run do not", () => {
		const may: ExternalTurnRunResult[] = [
			{ kind: "failed", wakeId: "w", routeId: null, reason: "failed", take: "w" },
			{ kind: "failed", wakeId: "w", routeId: null, reason: "stale", take: "w" },
			{ kind: "interrupted", wakeId: "w", take: "w" },
			{ kind: "timed_out", wakeId: "w", take: "w" },
			{ kind: "erased", wakeId: "w", take: "w" },
		];
		for (const o of may) {
			const end = externalTurnLoopEnd(o);
			expect(end.mayHaveRun).toBe(true);
			if (o.kind !== "stopped") expect(end.error).toBeDefined();
		}
		// A user's stop or a cancel ends as a native cancel: aborted, no error, no failure.
		expect(externalTurnLoopEnd({ kind: "stopped", wakeId: "w", take: "w" })).toEqual({
			outcome: "aborted",
			abortReason: "external turn stopped",
			mayHaveRun: true,
		});
		for (const reason of ["refused", "dead_lettered", "version_gate", "build_refused"] as const) {
			const end = externalTurnLoopEnd({
				kind: "failed",
				wakeId: null,
				routeId: null,
				reason,
				take: null,
			});
			expect(end).toEqual({ outcome: "model-failed", error: `External turn failed (${reason})` });
		}
		const released = externalTurnLoopEnd({ kind: "released", wakeId: "w", take: null });
		expect(released.mayHaveRun).toBeUndefined();
		expect(released.error).toBeUndefined();
	});

	it("the run result carries mayHaveRun for an interrupted turn, not for a refusal", async () => {
		const r1 = await makeLoop(
			fakeHook([{ kind: "interrupted", wakeId: "w", take: "w" }]).hook,
		).run();
		expect(r1.mayHaveRun).toBe(true);
		const r2 = await makeLoop(
			fakeHook([{ kind: "failed", wakeId: "w", routeId: EXT_ROUTE, reason: "refused", take: "w" }])
				.hook,
		).run();
		expect(r2.outcome).toBe("model-failed");
		expect(r2.mayHaveRun).toBeUndefined();
		expect(ext.calls + native.calls).toBe(0);
	});

	for (const when of ["before", "after"] as const) {
		it(`a throw from hook.run ${when} a wake was queued ends the run, no native turn, no text logged`, async () => {
			const logged: unknown[] = [];
			let queued = false;
			const hook: ExternalTurnHook = {
				admits: () => true,
				pathSupported: () => true,
				run: async () => {
					if (when === "after") queued = true;
					throw new Error("secret turn text");
				},
			};
			const loop = makeLoop(hook);
			(loop as unknown as { ctx: { logger: Record<string, unknown> } }).ctx.logger.error = (
				...a: unknown[]
			) => logged.push(a);
			const result = await loop.run();
			expect(result).toBeDefined();
			expect(result.outcome).toBe("aborted");
			expect(result.mayHaveRun).toBe(true);
			expect(result.error).toBeDefined();
			expect(queued).toBe(when === "after");
			expect(ext.calls + native.calls).toBe(0);
			expect(loop.externalTurnOutcome).toBeNull();
			expect(JSON.stringify(logged)).not.toContain("secret turn text");
			expect(JSON.stringify(logged)).toContain("external turn hook threw");
		});
	}

	it("with an admitting hook and a native first pick, later resolutions never ask for a whole turn", async () => {
		const failing = new (class extends CountingBackend {
			override async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
				if (this.calls === 0) {
					this.calls++;
					throw new LLMError("Unauthorized", "test", 401);
				}
				yield* super.chat(params);
			}
		})();
		router = new ModelRouter(
			new Map<string, LLMBackend>([
				[NATIVE, failing],
				["c-native", native],
			]),
			NATIVE,
			undefined,
			new Map([
				[NATIVE, { id: NATIVE, provider: "test", model: NATIVE, logicalModel: LOGICAL }],
				["c-native", { id: "c-native", provider: "test", model: "c", logicalModel: LOGICAL }],
			]),
			undefined,
			Date.now,
		);
		const { hook, calls } = fakeHook([]);
		const loop = makeLoop(hook);
		const seen: boolean[] = [];
		const raw = loop as unknown as {
			resolveAndWait: (...a: unknown[]) => Promise<boolean>;
		};
		const orig = raw.resolveAndWait.bind(loop);
		raw.resolveAndWait = (...a: unknown[]) => {
			seen.push(a[2] === true);
			return orig(...a);
		};
		await loop.run();
		expect(calls).toHaveLength(0);
		// The failover walk re-resolves through its own resolveModel calls with
		// this.requirements, which never carries whole_turn; only the first pick asked.
		expect(seen).toEqual([true]);
		expect(failing.calls).toBe(1);
		expect(native.calls).toBe(1);
		expect(
			(loop as unknown as { requirements?: { whole_turn?: boolean } }).requirements?.whole_turn,
		).toBeUndefined();
		// A second resolution in the same run (changed hint at a turn boundary) does not ask.
		await (loop as unknown as { resolveModel: () => Promise<unknown> }).resolveModel();
		expect(seen).toEqual([true, false]);
	});

	// #1085 piece 14d (R-ET34, R-ET38): a native route that fails before any output hands
	// the work to an external route with the continuation cue; at most one mode switch.
	it("a native pre-output failure at a step boundary continues on the external route with the cue", async () => {
		const failing = new (class extends CountingBackend {
			override async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
				if (this.calls === 0) {
					this.calls++;
					throw new LLMError("Unauthorized", "test", 401);
				}
				yield* super.chat(params);
			}
		})();
		router = new ModelRouter(
			new Map<string, LLMBackend>([
				[NATIVE, failing],
				[EXT, ext],
			]),
			NATIVE,
			undefined,
			new Map([
				[NATIVE, { id: NATIVE, provider: "test", model: NATIVE, logicalModel: LOGICAL }],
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
			]),
			undefined,
			Date.now,
			new Map([
				[EXT, { routeId: EXT_ROUTE, reasoningOrigin: `${SITE}:test` }],
				[NATIVE, { routeId: `${SITE}:test:${NATIVE}`, reasoningOrigin: `${SITE}:test` }],
			]),
		);
		let asked = 0;
		// The first pick is native (the hook admits nothing yet); failover may go external.
		const { hook, calls } = fakeHook([{ kind: "interrupted", wakeId: "w1", take: "w1" }], {
			admits: () => asked++ > 0,
		});
		const loop = makeLoop(hook);
		const result = await loop.run();
		expect(failing.calls).toBe(1);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.routeId).toBe(EXT_ROUTE);
		expect(calls[0]?.continuationCue).toContain("stopped partway");
		expect(ext.calls).toBe(0);
		expect(result.outcome).toBe("aborted");
		// The budget is spent: a second route failure never switches mode again.
		const raw = loop as unknown as { failOverToExternalTurn: () => Promise<unknown> };
		expect(await raw.failOverToExternalTurn()).toBeNull();
		expect(calls).toHaveLength(1);
		// #1085 piece 14d: the handoff keeps the external end's mayHaveRun and reason.
		expect(result.mayHaveRun).toBe(true);
		expect(result.abortReason).toBe("external turn interrupted");
		expect(result.externalTurn).toEqual({ kind: "interrupted", take: "w1" });
	});

	it("no step-boundary handoff after model output reached the caller", async () => {
		const { hook, calls } = fakeHook([], { admits: () => true });
		const loop = makeLoop(hook);
		(loop as unknown as { modelCallDeliveredOutput: boolean }).modelCallDeliveredOutput = true;
		const raw = loop as unknown as { failOverToExternalTurn: () => Promise<unknown> };
		expect(await raw.failOverToExternalTurn()).toBeNull();
		expect(calls).toHaveLength(0);
	});

	/** A native route that fails once before output, then an external route of the same model. */
	function useFailoverRouter(): CountingBackend {
		const failing = new (class extends CountingBackend {
			override async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
				if (this.calls === 0) {
					this.calls++;
					throw new LLMError("Unauthorized", "test", 401);
				}
				yield* super.chat(params);
			}
		})();
		router = new ModelRouter(
			new Map<string, LLMBackend>([
				[NATIVE, failing],
				[EXT, ext],
			]),
			NATIVE,
			undefined,
			new Map([
				[NATIVE, { id: NATIVE, provider: "test", model: NATIVE, logicalModel: LOGICAL }],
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
			]),
			undefined,
			Date.now,
			new Map([
				[EXT, { routeId: EXT_ROUTE, reasoningOrigin: `${SITE}:test` }],
				[NATIVE, { routeId: `${SITE}:test:${NATIVE}`, reasoningOrigin: `${SITE}:test` }],
			]),
		);
		return failing;
	}

	const CALLER = {
		triggers: [{ message_id: "m1" }],
		triggerCount: 1,
		ownerUserId: "u",
		fileReadScope: "all" as const,
		thinkingLevel: "high" as const,
		confirmedWatermark: "0000000000000_0000_0000000000000000",
	};

	/** A hook that assembles its wake input, as a real hook's `runExternalTurn` does. */
	function assemblingHook(results: ExternalTurnRunResult[], admits: () => boolean) {
		const built: ExternalWakeBuildInput[] = [];
		const hook: ExternalTurnHook = {
			admits,
			pathSupported: () => true,
			run: async (input) => {
				built.push(input.assemble(CALLER));
				const next = results.shift();
				if (!next) throw new Error("hook called more often than expected");
				return next;
			},
		};
		return { hook, built };
	}

	// #1085 piece 14d (R-ET38): the cue reaches the builder input the hook assembles.
	it("a continuing external turn's assembled wake input carries the continuation cue", async () => {
		useFailoverRouter();
		let asked = 0;
		const { hook, built } = assemblingHook(
			[{ kind: "interrupted", wakeId: "w1", take: "w1" }],
			() => asked++ > 0,
		);
		await makeLoop(hook).run();
		expect(built).toHaveLength(1);
		expect(built[0]?.continuationCue).toContain("stopped partway");
	});

	it("a first external pick's assembled wake input carries no cue", async () => {
		const { hook, built } = assemblingHook(
			[{ kind: "interrupted", wakeId: "w1", take: "w1" }],
			() => true,
		);
		await makeLoop(hook).run();
		expect(built).toHaveLength(1);
		expect(built[0]?.continuationCue).toBeUndefined();
	});

	// #1085 piece 14d (R-ET33 to R-ET35, R-ET18, R-ET19): an external turn whose route failed.
	describe("an external route failure", () => {
		const at = (ms: number) => new Date(Date.now() + ms).toISOString();
		function sent(wakeId: string): void {
			const t = at(1000);
			db.run(
				"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, owner_id, state, left_host, route_site_id, created_at, modified_at) VALUES (?, ?, 'message', NULL, 'accepted', 0, ?, ?, ?)",
				[wakeId, threadId, SITE, t, t],
			);
		}
		function toolCall(callId: string, result: string | null): void {
			const t = at(2000);
			db.run(
				`INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted)
				 VALUES (?, ?, 'tool_call', ?, ?, ?, ?, 0)`,
				[
					randomUUID(),
					threadId,
					JSON.stringify([{ type: "tool_use", id: callId, name: "bash", input: {} }]),
					t,
					t,
					SITE,
				],
			);
			if (result === null) return;
			db.run(
				`INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, modified_at, host_origin, deleted)
				 VALUES (?, ?, 'tool_result', ?, ?, ?, ?, ?, 0)`,
				[randomUUID(), threadId, result, callId, at(2500), at(2500), SITE],
			);
		}
		const toolRows = () =>
			(
				db
					.query(
						"SELECT count(*) AS n FROM messages WHERE thread_id = ? AND role IN ('tool_call', 'tool_result')",
					)
					.get(threadId) as { n: number }
			).n;
		const failed = (w: string): ExternalTurnRunResult => ({
			kind: "failed",
			wakeId: w,
			routeId: EXT_ROUTE,
			reason: "failed",
			take: w,
		});

		it("continues natively when every tool outcome is known: no resend, records kept", async () => {
			sent("w1");
			toolCall("c1", "ok");
			const { hook, calls } = fakeHook([failed("w1")]);
			const result = await makeLoop(hook).run();
			expect(result.outcome).toBe("completed");
			// R-ET18: the failed prompt is not sent again; the work goes on natively.
			expect(calls).toHaveLength(1);
			expect(ext.calls).toBe(0);
			expect(native.calls).toBe(1);
			// R-ET19: what the external turn recorded stays.
			expect(toolRows()).toBe(2);
			expect(result.externalTurn).toEqual({ kind: "failed", take: "w1" });
		});

		for (const [label, result] of [
			["a call with no result", null],
			[
				"an outcome unknown result",
				'Error: tool "bash" outcome unknown: it did not confirm it stopped',
			],
		] as const) {
			it(`is marked interrupted and does not continue on ${label} (R-ET35)`, async () => {
				sent("w1");
				toolCall("c1", result);
				const { hook, calls } = fakeHook([failed("w1")]);
				const end = await makeLoop(hook).run();
				expect(end.outcome).toBe("aborted");
				expect(end.abortReason).toBe("external turn interrupted");
				expect(end.mayHaveRun).toBe(true);
				expect(end.externalTurn).toEqual({ kind: "interrupted", take: "w1" });
				expect(calls).toHaveLength(1);
				expect(ext.calls + native.calls).toBe(0);
			});
		}

		it("ends with the mode-switch budget spent: no ping-pong back to native", async () => {
			const failing = useFailoverRouter();
			sent("w1");
			toolCall("c1", "ok");
			let asked = 0;
			const { hook, calls } = fakeHook([failed("w1")], { admits: () => asked++ > 0 });
			const result = await makeLoop(hook).run();
			expect(result.outcome).toBe("model-failed");
			expect(result.error).toContain("External turn failed (failed)");
			expect(result.mayHaveRun).toBe(true);
			expect(calls).toHaveLength(1);
			expect(failing.calls).toBe(1);
			expect(result.externalTurn).toEqual({ kind: "failed", take: "w1" });
		});

		// M4 (R-ET35, R-ET36): a remote route's rows are not here; never continue natively.
		it("a remote route with known outcomes does not continue natively: interrupted", async () => {
			sent("w1");
			db.run("UPDATE external_wake_sends SET route_site_id = 'remote-host' WHERE wake_id = 'w1'");
			toolCall("c1", "ok");
			const { hook } = fakeHook([failed("w1")]);
			const end = await makeLoop(hook).run();
			expect(end.outcome).toBe("aborted");
			expect(end.externalTurn).toEqual({ kind: "interrupted", take: "w1" });
			expect(ext.calls + native.calls).toBe(0);
		});

		// S3: only the anchored unknown-outcome result is unknown.
		it("ordinary output mentioning outcome unknown counts as known", async () => {
			sent("w1");
			toolCall("c1", "log line: outcome unknown: retrying");
			const { hook } = fakeHook([failed("w1")]);
			const end = await makeLoop(hook).run();
			expect(end.outcome).toBe("completed");
			expect(native.calls).toBe(1);
		});
	});

	// M1 (R-ET36): a live waiter whose wake is continued takes the continuation over: it
	// consumes `continuation:<wakeId>` and continues natively inside the same run.
	const continuationRows = () =>
		db
			.query(
				"SELECT claim_state FROM durable_work WHERE kind = 'dispatch_message' AND idempotency_key = 'continuation:w1'",
			)
			.all() as Array<{ claim_state: string }>;
	const queueContinuation = () =>
		enqueueNotification(
			db,
			threadId,
			{ kind: "external_turn_continuation", continues: "turn-1", wake_id: "w1" },
			"continuation:w1",
		);

	for (const queuedFirst of [true, false]) {
		it(`a continued live waiter continues natively in-run (notification ${queuedFirst ? "queued" : "not yet queued"})`, async () => {
			const hook: ExternalTurnHook = {
				admits: () => true,
				pathSupported: () => true,
				run: async () => {
					if (queuedFirst) queueContinuation();
					return { kind: "continued", wakeId: "w1", take: "w1" };
				},
			};
			const end = await makeLoop(hook).run();
			expect(end.outcome).toBe("completed");
			expect(end.error).toBeUndefined();
			expect(ext.calls).toBe(0);
			expect(native.calls).toBe(1);
			expect(end.externalTurn).toEqual({ kind: "continued", take: "w1" });
			// A later delivery of the notification adds nothing: no second continuing turn.
			queueContinuation();
			expect(continuationRows()).toEqual([{ claim_state: "consumed" }]);
		});
	}

	it("a continued waiter whose notification was already claimed ends quietly, no native turn", async () => {
		const hook: ExternalTurnHook = {
			admits: () => true,
			pathSupported: () => true,
			run: async () => {
				queueContinuation();
				db.run(
					"UPDATE durable_work SET claim_state = 'processing' WHERE idempotency_key = 'continuation:w1'",
				);
				return { kind: "continued", wakeId: "w1", take: "w1" };
			},
		};
		const end = await makeLoop(hook).run();
		expect(end.outcome).toBe("completed");
		expect(ext.calls + native.calls).toBe(0);
		expect(continuationRows()).toEqual([{ claim_state: "processing" }]);
	});

	it("a continued waiter with the switch budget spent ends quietly and leaves the notification", async () => {
		const failing = useFailoverRouter();
		let asked = 0;
		const hook: ExternalTurnHook = {
			admits: () => asked++ > 0,
			pathSupported: () => true,
			run: async () => {
				queueContinuation();
				return { kind: "continued", wakeId: "w1", take: "w1" };
			},
		};
		const end = await makeLoop(hook).run();
		expect(end.outcome).toBe("completed");
		expect(failing.calls).toBe(1);
		expect(ext.calls).toBe(0);
		expect(continuationRows()).toEqual([{ claim_state: "pending" }]);
	});

	// M5 (R-ET35): a native failure whose next eligible route is external, with an unknown
	// outcome in this run, ends the run interrupted: no request to any route.
	it("a native failure with an unknown outcome and an external next pick ends interrupted", async () => {
		const failing = new (class extends CountingBackend {
			override async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
				if (this.calls === 0) {
					this.calls++;
					const t = new Date().toISOString();
					db.run(
						`INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, modified_at, host_origin, deleted)
						 VALUES (?, ?, 'tool_result', ?, 'c9', ?, ?, ?, 0)`,
						[
							randomUUID(),
							threadId,
							'Error: tool "bash" outcome unknown: it did not confirm it stopped',
							t,
							t,
							SITE,
						],
					);
					throw new LLMError("Unauthorized", "test", 401);
				}
				yield* super.chat(params);
			}
		})();
		router = new ModelRouter(
			new Map<string, LLMBackend>([
				[NATIVE, failing],
				[EXT, ext],
			]),
			NATIVE,
			undefined,
			new Map([
				[NATIVE, { id: NATIVE, provider: "test", model: NATIVE, logicalModel: LOGICAL }],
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
			]),
			undefined,
			Date.now,
			new Map([
				[EXT, { routeId: EXT_ROUTE, reasoningOrigin: `${SITE}:test` }],
				[NATIVE, { routeId: `${SITE}:test:${NATIVE}`, reasoningOrigin: `${SITE}:test` }],
			]),
		);
		let asked = 0;
		const { hook, calls } = fakeHook([{ kind: "interrupted", wakeId: "w1", take: "w1" }], {
			admits: () => asked++ > 0,
		});
		const result = await makeLoop(hook).run();
		expect(failing.calls).toBe(1);
		expect(calls).toHaveLength(0);
		expect(ext.calls).toBe(0);
		expect(result.outcome).toBe("aborted");
		expect(result.mayHaveRun).toBe(true);
		expect(result.abortReason).toBe("turn interrupted");
		expect(result.error).toContain("outcome is unknown");
	});

	function countFrames(loop: MainAgentLoop): { n: number } {
		const counter = { n: 0 };
		const raw = loop as unknown as { prepareFrame: (...a: unknown[]) => Promise<unknown> };
		const orig = raw.prepareFrame.bind(loop);
		raw.prepareFrame = (...a: unknown[]) => {
			counter.n++;
			return orig(...a);
		};
		return counter;
	}

	it("an already aborted signal ends an admitted run aborted; no frame, no model request", async () => {
		const ac = new AbortController();
		ac.abort();
		const { hook, calls } = fakeHook([]);
		const loop = makeLoop(hook, false, ac.signal);
		const frames = countFrames(loop);
		const result = await loop.run();
		expect({ frames: frames.n, ext: ext.calls, native: native.calls }).toEqual({
			frames: 0,
			ext: 0,
			native: 0,
		});
		expect(result.outcome).toBe("aborted");
		expect(result.error).toBeUndefined();
		expect(calls).toHaveLength(0);
	});

	it("an abort while hook.run returns a redirect ends the run aborted; no frame, no model request", async () => {
		const ac = new AbortController();
		const calls: ExternalTurnHookInput[] = [];
		const hook: ExternalTurnHook = {
			admits: () => true,
			pathSupported: () => true,
			run: async (input) => {
				calls.push(input);
				ac.abort();
				return {
					kind: "redirect",
					wakeId: null,
					routeId: EXT_ROUTE,
					reason: "version_gate",
					take: null,
				};
			},
		};
		const loop = makeLoop(hook, false, ac.signal);
		const frames = countFrames(loop);
		const raw = loop as unknown as { resolveAndWait: (...a: unknown[]) => Promise<boolean> };
		const orig = raw.resolveAndWait.bind(loop);
		let resolutions = 0;
		raw.resolveAndWait = (...a: unknown[]) => {
			resolutions++;
			return orig(...a);
		};
		const result = await loop.run();
		// The abort is seen before the redirect's second resolution is even attempted.
		expect(resolutions).toBe(1);
		expect({ frames: frames.n, ext: ext.calls, native: native.calls }).toEqual({
			frames: 0,
			ext: 0,
			native: 0,
		});
		expect(result.outcome).toBe("aborted");
		expect(result.mayHaveRun).toBeUndefined();
		expect(calls).toHaveLength(1);
		expect(loop.externalTurnOutcome?.kind).toBe("redirect");
	});

	it("a second redirect after the one redirect ends the run model-failed; the hook is not called a third time", async () => {
		// The first redirect names another route, so the external route is picked again.
		const { hook, calls } = fakeHook([
			{ kind: "redirect", wakeId: "w0", routeId: "elsewhere", reason: "refused", take: "w0" },
			{ kind: "redirect", wakeId: "w1", routeId: "elsewhere", reason: "refused", take: "w1" },
		]);
		const loop = makeLoop(hook);
		const result = await loop.run();
		expect(calls).toHaveLength(2);
		expect(calls[1]?.redirected).toBe(true);
		expect(calls[1]?.redirectedFrom).toBe("w0");
		expect(result.outcome).toBe("model-failed");
		expect(result.externalTurn).toEqual({ kind: "redirect", take: "w1" });
		expect(ext.calls + native.calls).toBe(0);
	});

	it("a null resolution after the whole-turn pick never reaches the hook", async () => {
		const { hook, calls } = fakeHook([]);
		const loop = makeLoop(hook);
		const raw = loop as unknown as {
			resolveAndWait: (...a: unknown[]) => Promise<boolean>;
			lastModelResolution: unknown;
		};
		raw.resolveAndWait = async () => {
			raw.lastModelResolution = null;
			return false;
		};
		const result = await loop.run();
		expect(calls).toHaveLength(0);
		expect(result.outcome).toBe("model-resolution-failed");
		expect(result.error).toContain("produced no result");
		expect(ext.calls + native.calls).toBe(0);
	});

	it("a throw on the attempt after a redirect carries mayHaveRun with the redirect's take", async () => {
		let n = 0;
		const hook: ExternalTurnHook = {
			admits: () => true,
			pathSupported: () => true,
			run: async () => {
				n++;
				if (n === 1) {
					return {
						kind: "redirect",
						wakeId: "w0",
						routeId: "elsewhere",
						reason: "refused",
						take: "w0",
					};
				}
				throw new Error("boom");
			},
		};
		const result = await makeLoop(hook).run();
		expect(n).toBe(2);
		expect(result.outcome).toBe("aborted");
		expect(result.mayHaveRun).toBe(true);
		// The caller marks only the redirect's take; the hook threw on the next attempt.
		expect(result.externalTurn).toEqual({ kind: "redirect", take: "w0" });
		expect(ext.calls + native.calls).toBe(0);
	});

	it("a claimed half-open trial slot is released before hook.run", async () => {
		const events: string[] = [];
		const { hook } = fakeHook([
			{
				kind: "result",
				wakeId: "w1",
				turnId: "t1",
				status: "ok",
				message: null as never,
				take: "w1",
			},
		]);
		const run = hook.run;
		hook.run = (input) => {
			events.push("run");
			return run(input);
		};
		const loop = makeLoop(hook);
		const raw = loop as unknown as {
			resolveAndWait: (...a: unknown[]) => Promise<boolean>;
			routeRequest: unknown;
		};
		const orig = raw.resolveAndWait.bind(loop);
		raw.resolveAndWait = async (...a: unknown[]) => {
			const aborted = await orig(...a);
			// Stand in for a resolution that claimed the route's half-open trial slot.
			raw.routeRequest = { releaseRouteTrial: () => events.push("release") };
			return aborted;
		};
		await loop.run();
		expect(events.slice(0, 2)).toEqual(["release", "run"]);
	});

	it("a remote route's host is passed to pathSupported and to run", async () => {
		const seen: string[] = [];
		const { hook, calls } = fakeHook(
			[
				{
					kind: "result",
					wakeId: "w1",
					turnId: "t1",
					status: "ok",
					message: null as never,
					take: "w1",
				},
			],
			{
				pathSupported: (site) => {
					seen.push(site);
					return true;
				},
			},
		);
		const loop = makeLoop(hook);
		const raw = loop as unknown as {
			resolveAndWait: (...a: unknown[]) => Promise<boolean>;
			lastModelResolution: unknown;
		};
		const orig = raw.resolveAndWait.bind(loop);
		raw.resolveAndWait = async (...a: unknown[]) => {
			const aborted = await orig(...a);
			raw.lastModelResolution = {
				kind: "remote",
				hosts: [{ site_id: "site-remote", host_name: "remote" }],
				modelId: EXT,
				max_context: 8000,
				turnMode: "external",
			};
			return aborted;
		};
		const result = await loop.run();
		expect(result.outcome).toBe("completed");
		expect(seen).toEqual(["site-remote"]);
		expect(calls[0]?.routeSiteId).toBe("site-remote");
		expect(ext.calls + native.calls).toBe(0);
	});

	describe("resume before the first resolution (S5f)", () => {
		const settled: ExternalTurnRunResult = {
			kind: "result",
			wakeId: "w0",
			turnId: "t0",
			status: "ok",
			message: null as never,
			take: "w0",
		};

		it("a resumed record ends the run before any resolution, even when nothing is admitted", async () => {
			const { hook, calls } = fakeHook([], { admits: () => false });
			let resumes = 0;
			hook.resume = async () => {
				resumes++;
				return settled;
			};
			const loop = makeLoop(hook);
			const raw = loop as unknown as { resolveAndWait: (...a: unknown[]) => Promise<boolean> };
			let resolutions = 0;
			const orig = raw.resolveAndWait.bind(loop);
			raw.resolveAndWait = (...a: unknown[]) => {
				resolutions++;
				return orig(...a);
			};
			const result = await loop.run();
			expect(result.outcome).toBe("completed");
			expect(resumes).toBe(1);
			expect(resolutions).toBe(0);
			expect(calls).toHaveLength(0);
			expect(ext.calls + native.calls).toBe(0);
			expect(result.externalTurn).toEqual({ kind: "result", take: "w0" });
		});

		it("a resumed end that may have run carries mayHaveRun", async () => {
			const { hook } = fakeHook([]);
			hook.resume = async () => ({ kind: "interrupted", wakeId: "w0", take: "w0" });
			const result = await makeLoop(hook).run();
			expect(result.mayHaveRun).toBe(true);
			expect(result.externalTurn).toEqual({ kind: "interrupted", take: "w0" });
			expect(ext.calls + native.calls).toBe(0);
		});

		it("a resume that throws ends the run as a hook throw does: mayHaveRun, no native turn", async () => {
			const { hook, calls } = fakeHook([]);
			hook.resume = async () => {
				throw new Error("secret turn text");
			};
			const result = await makeLoop(hook).run();
			expect(result.mayHaveRun).toBe(true);
			expect(calls).toHaveLength(0);
			expect(ext.calls + native.calls).toBe(0);
		});

		it("no record: the run resolves exactly as without resume", async () => {
			const { hook, calls } = fakeHook([], { admits: () => false });
			let resumes = 0;
			hook.resume = async () => {
				resumes++;
				return null;
			};
			const loop = makeLoop(hook);
			const result = await loop.run();
			expect(result.outcome).toBe("completed");
			expect(resumes).toBe(1);
			expect(calls).toHaveLength(0);
			expect(native.calls + ext.calls).toBe(1);
			expect(loop.externalTurnOutcome).toBeNull();
		});

		it("a resumed stale continues to an ordinary whole-turn resolution", async () => {
			const { hook, calls } = fakeHook([{ ...settled, wakeId: "w1", take: "w1" }]);
			hook.resume = async () => ({ kind: "stale", wakeId: "w0", take: "w0" });
			const result = await makeLoop(hook).run();
			expect(result.outcome).toBe("completed");
			expect(calls).toHaveLength(1);
			expect(calls[0]?.redirected).toBe(false);
			expect(result.externalTurn).toEqual({ kind: "result", take: "w1" });
		});

		it("a resumed redirect continues redirected, excluding the refused route", async () => {
			const { hook, calls } = fakeHook([]);
			hook.resume = async () => ({
				kind: "redirect",
				wakeId: "w0",
				routeId: EXT_ROUTE,
				reason: "refused",
				take: "w0",
			});
			const loop = makeLoop(hook);
			const result = await loop.run();
			expect(result.outcome).toBe("completed");
			// The external route is excluded, so the native route serves the run.
			expect(calls).toHaveLength(0);
			expect(native.calls).toBe(1);
			expect(result.externalTurn).toEqual({ kind: "redirect", take: "w0" });
		});

		it("a resumed redirect hands redirectedFrom to the next external attempt", async () => {
			const { hook, calls } = fakeHook([{ ...settled, wakeId: "w1", take: "w1" }]);
			hook.resume = async () => ({
				kind: "redirect",
				wakeId: "w0",
				routeId: null,
				reason: "refused",
				take: "w0",
			});
			const result = await makeLoop(hook).run();
			expect(calls).toHaveLength(1);
			expect(calls[0]?.redirected).toBe(true);
			expect(calls[0]?.redirectedFrom).toBe("w0");
			expect(result.externalTurn).toEqual({ kind: "result", take: "w1" });
		});
	});
});
