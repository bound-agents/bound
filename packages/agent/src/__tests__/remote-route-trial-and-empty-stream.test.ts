import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, insertRow } from "@bound/core";
import type { BackendConfig, ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { MainAgentLoop } from "../agent-loop";
import { classifyEmptyTurn } from "../bound-agent-loop";
import { type ModelResolution, resolveModel } from "../model-resolution";
import type { EligibleHost } from "../relay-router";
import { getRelayAttemptInfo } from "../relay-stream$";

/**
 * #549: half-open REMOTE routes admit one trial per host (R-RT12), and summary /
 * memory extraction on a remote route records route success.
 * #575: an empty relayed turn is classified and its retry moves off the exact
 * route that returned nothing when another route serves the model.
 */

const SITE = "local-site";
const SITE_A = "remote-a";
const SITE_B = "remote-b";
const ROUTE_A = `${SITE_A}:openai-compatible:m1`;
const ROUTE_B = `${SITE_B}:openai-compatible:m1`;

const CAPS = {
	streaming: true,
	tool_use: true,
	system_prompt: true,
	prompt_caching: false,
	vision: false,
	max_context: 8000,
};

const USAGE = {
	input_tokens: 10,
	output_tokens: 0,
	cache_write_tokens: null,
	cache_read_tokens: null,
	estimated: false,
};

class TextBackend implements LLMBackend {
	async *chat(): AsyncGenerator<StreamChunk> {
		yield { type: "text" as const, content: "unrelated" };
		yield { type: "done" as const, usage: USAGE };
	}
	capabilities() {
		return CAPS;
	}
}

describe("remote route trials and empty relayed turns (#549, #575)", () => {
	let db: Database;
	let nowMs: number;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		nowMs = Date.now();
	});

	afterEach(() => {
		db.close();
	});

	function addRemote(siteId: string, routeId?: string): void {
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, models, work_spool_capable, online_at, modified_at, deleted) VALUES (?, ?, ?, 0, ?, ?, 0)",
			[
				siteId,
				`${siteId}-host`,
				JSON.stringify([{ id: "m1", logical_model: "m1", route_id: routeId, capabilities: CAPS }]),
				now,
				now,
			],
		);
	}

	function setRouteOrder(order: string[]): void {
		insertRow(
			db,
			"model_routing_rules",
			{
				logical_model: "m1",
				route_order: JSON.stringify(order),
				fallback_policy: null,
				deleted: 0,
				modified_at: new Date().toISOString(),
			},
			SITE,
		);
	}

	/** m1 is served only remotely; the local backend serves an unrelated model. */
	function makeRouter(): ModelRouter {
		return new ModelRouter(
			new Map<string, LLMBackend>([["m2-local", new TextBackend()]]),
			"m2-local",
			undefined,
			new Map<string, BackendConfig>([
				[
					"m2-local",
					{ id: "m2-local", provider: "openai-compatible", model: "m2", logicalModel: "m2" },
				],
			]),
			undefined,
			() => nowMs,
		);
	}

	function halfOpen(router: ModelRouter, key: string): void {
		router.recordRouteFailure(key, { errorKind: "transport" });
		nowMs += 30_000;
		expect(router.getRouteHealthState(key).status).toBe("half_open");
	}

	function firstKey(resolution: ModelResolution): string | null {
		if (resolution.kind !== "remote") return null;
		const host = resolution.hosts[0];
		return host?.routeId ?? null;
	}

	function makeLoop(router: ModelRouter, threadId = randomUUID()): MainAgentLoop {
		const ctx = {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: { on: () => {}, off: () => {}, emit: () => {} },
			hostName: "local-host",
			siteId: SITE,
		} as unknown as AppContext;
		const sandbox = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
		return new MainAgentLoop(ctx, sandbox, router, { threadId, userId: "u", modelId: "m1" });
	}

	describe("#549 half-open remote trial limit", () => {
		it("lets exactly one cold thread trial a half-open remote route; others use the next route", () => {
			addRemote(SITE_A, ROUTE_A);
			addRemote(SITE_B, ROUTE_B);
			setRouteOrder([ROUTE_A, ROUTE_B]);
			const router = makeRouter();
			halfOpen(router, ROUTE_A);

			const first = resolveModel("m1", router, db, SITE, undefined, {
				threadId: randomUUID(),
				claimTrial: true,
			});
			expect(firstKey(first)).toBe(ROUTE_A);
			expect(first.kind === "remote" && first.trialClaimed).toBe(true);
			const state = router.getRouteHealthState(ROUTE_A);
			expect(state.status === "half_open" && state.trial_in_flight).toBe(true);

			const second = resolveModel("m1", router, db, SITE, undefined, {
				threadId: randomUUID(),
				claimTrial: true,
			});
			expect(firstKey(second)).toBe(ROUTE_B);
			expect(second.kind === "remote" && second.trialClaimed).toBeFalsy();

			// A non-claiming caller (validation, extraction) never takes the trial.
			expect(firstKey(resolveModel("m1", router, db, SITE))).toBe(ROUTE_B);

			// The trial succeeds: the route is healthy and ranked first again.
			router.recordRouteSuccess(ROUTE_A);
			const third = resolveModel("m1", router, db, SITE, undefined, {
				threadId: randomUUID(),
				claimTrial: true,
			});
			expect(firstKey(third)).toBe(ROUTE_A);
		});

		it("makes a second thread wait while the sole remote route's trial is in flight", () => {
			addRemote(SITE_A, ROUTE_A);
			const router = makeRouter();
			halfOpen(router, ROUTE_A);

			const first = resolveModel("m1", router, db, SITE, undefined, { claimTrial: true });
			expect(first.kind === "remote" && first.trialClaimed).toBe(true);

			const second = resolveModel("m1", router, db, SITE, undefined, { claimTrial: true });
			expect(second.kind).toBe("error");
			expect(second.kind === "error" && second.reason).toBe("transient-unavailable");

			// Releasing the unsettled trial frees the slot for the next cold thread.
			router.releaseRouteTrial(ROUTE_A);
			const third = resolveModel("m1", router, db, SITE, undefined, { claimTrial: true });
			expect(third.kind === "remote" && third.trialClaimed).toBe(true);
		});

		it("still dispatches a non-claiming caller to a sole half-open remote route with a free slot", () => {
			addRemote(SITE_A, ROUTE_A);
			const router = makeRouter();
			halfOpen(router, ROUTE_A);
			const resolution = resolveModel("m1", router, db, SITE);
			expect(firstKey(resolution)).toBe(ROUTE_A);
			const state = router.getRouteHealthState(ROUTE_A);
			expect(state.status === "half_open" && state.trial_in_flight).toBe(false);
		});

		it("attempts a summary relay without an advertised route ID only once", async () => {
			// The peer advertises a context window, but not a route ID or work spool.
			// Dispatch fails before output; no other route serves this model.
			addRemote(SITE_A);
			const loop = makeLoop(makeRouter()) as unknown as {
				acquireSummaryBackend(modelId: string): LLMBackend | null;
				createSummaryRelay(...args: unknown[]): LLMBackend;
			};
			const backend = loop.acquireSummaryBackend("m1");
			if (!backend) throw new Error("Expected a summary backend");
			// Stop a broken retry immediately instead of letting the test spin forever.
			const retry = spyOn(loop, "createSummaryRelay").mockImplementation(() => {
				throw new Error("Unexpected retry of the exhausted summary route");
			});
			try {
				let failure: unknown;
				try {
					for await (const _chunk of backend.chat({
						threadId: "t",
						messages: [{ role: "user", content: "summarize" }],
					})) {
						// drain
					}
				} catch (error) {
					failure = error;
				}
				expect(retry).not.toHaveBeenCalled();
				expect(getRelayAttemptInfo(failure)?.attemptedRouteKeys).toEqual([`site:${SITE_A}`]);
			} finally {
				retry.mockRestore();
			}
		});

		it("records route success when summary extraction completes on a remote route", async () => {
			addRemote(SITE_A, ROUTE_A);
			const router = makeRouter();
			router.recordRouteFailure(ROUTE_A, { errorKind: "transport" });
			const loop = makeLoop(router) as unknown as {
				summaryRelayWithLocalFailover(
					modelId: string,
					relay: LLMBackend,
					hosts: EligibleHost[],
					servedRef: { hostName?: string },
				): LLMBackend;
			};
			const servedRef: { hostName?: string } = {};
			const relay: LLMBackend = {
				async *chat(_params: ChatParams): AsyncGenerator<StreamChunk> {
					servedRef.hostName = `${SITE_A}-host`;
					yield { type: "text" as const, content: "summary" };
					yield { type: "done" as const, usage: { ...USAGE, output_tokens: 3 } };
				},
				capabilities: () => CAPS,
			};
			const hosts = [
				{
					site_id: SITE_A,
					host_name: `${SITE_A}-host`,
					routeId: ROUTE_A,
				} as unknown as EligibleHost,
			];
			const backend = loop.summaryRelayWithLocalFailover("m1", relay, hosts, servedRef);
			for await (const _chunk of backend.chat({
				threadId: "t",
				messages: [{ role: "user", content: "summarize" }],
			})) {
				// drain
			}
			expect(router.getRouteHealthState(ROUTE_A).status).toBe("healthy");
		});
	});

	describe("#575 empty relayed turns", () => {
		it("classifies cancellation, truncation, provider empty completion, and early stream end", () => {
			expect(classifyEmptyTurn({ finishReason: "stop" }, true)).toBe("cancellation");
			expect(classifyEmptyTurn({ finishReason: "length" }, false)).toBe("output_truncated");
			expect(classifyEmptyTurn({ finishReason: "stop" }, false)).toBe("provider_empty_completion");
			expect(classifyEmptyTurn({ finishReason: undefined }, false)).toBe(
				"stream_ended_without_completion",
			);
			// A provider completion whose output rows the relay skipped is relay loss.
			expect(classifyEmptyTurn({ finishReason: "stop" }, false, [0])).toBe("relay_seq_loss");
			expect(classifyEmptyTurn({ finishReason: "stop" }, true, [0])).toBe("cancellation");
		});

		type Hooks = {
			afterRecord(parsed: unknown, frame: unknown, turnId: string | null): unknown;
			checkDegenerateRetry(parsed: unknown): { action: string };
			parseResponseChunks(chunks: StreamChunk[]): unknown;
			relayMetadataRef: { hostName?: string };
			aborted: boolean;
			activeSubstitutedFrom: string | null;
		};

		function emptyTurn(loop: Hooks, finishReason?: "stop") {
			// Thinking with no text and no tool call: the degenerate shape the audit saw.
			const thinking = { type: "thinking", thinking: "considering" } as StreamChunk;
			const done: StreamChunk = {
				type: "done",
				usage: USAGE,
				...(finishReason ? { finish_reason: finishReason } : {}),
			} as StreamChunk;
			return loop.parseResponseChunks([thinking, done]);
		}

		function remoteFrame(router: ModelRouter) {
			const resolution = resolveModel("m1", router, db, SITE);
			expect(firstKey(resolution)).toBe(ROUTE_A);
			return { resolution } as { resolution: ModelResolution };
		}

		it("retries an empty substituted relay on another route instead of the same one", () => {
			addRemote(SITE_A, ROUTE_A);
			addRemote(SITE_B, ROUTE_B);
			setRouteOrder([ROUTE_A, ROUTE_B]);
			const router = makeRouter();
			const loop = makeLoop(router) as unknown as Hooks;
			loop.activeSubstitutedFrom = "claude-opus-5-5";
			const frame = remoteFrame(router);
			loop.relayMetadataRef.hostName = `${SITE_A}-host`;

			const parsed = emptyTurn(loop, "stop");
			loop.afterRecord(parsed, frame, null);
			const decision = loop.checkDegenerateRetry(parsed);

			expect(decision.action).toBe("retry");
			expect(firstKey(frame.resolution)).toBe(ROUTE_B);
			expect(
				frame.resolution.kind === "remote" &&
					frame.resolution.hosts.some((h) => h.routeId === ROUTE_A),
			).toBe(false);
			// The substitution stays in force on the replacement route.
			expect(frame.resolution.kind !== "error" && frame.resolution.substitutedFrom).toBe(
				"claude-opus-5-5",
			);

			// A second empty turn on B has nowhere left to go: it retries in place,
			// still bounded by the degenerate retry budget.
			loop.relayMetadataRef.hostName = `${SITE_B}-host`;
			const again = emptyTurn(loop);
			loop.afterRecord(again, frame, null);
			expect(loop.checkDegenerateRetry(again).action).toBe("retry");
			expect(firstKey(frame.resolution)).toBe(ROUTE_B);
			const third = emptyTurn(loop);
			loop.afterRecord(third, frame, null);
			expect(loop.checkDegenerateRetry(third).action).toBe("error");
		});

		it("keeps the same route when it is the only one serving the model", () => {
			addRemote(SITE_A, ROUTE_A);
			const router = makeRouter();
			const loop = makeLoop(router) as unknown as Hooks;
			const frame = remoteFrame(router);
			loop.relayMetadataRef.hostName = `${SITE_A}-host`;
			const parsed = emptyTurn(loop, "stop");
			loop.afterRecord(parsed, frame, null);
			expect(loop.checkDegenerateRetry(parsed).action).toBe("retry");
			expect(firstKey(frame.resolution)).toBe(ROUTE_A);
		});

		it("never moves routes for a cancelled (paired-abort) empty turn", () => {
			addRemote(SITE_A, ROUTE_A);
			addRemote(SITE_B, ROUTE_B);
			setRouteOrder([ROUTE_A, ROUTE_B]);
			const router = makeRouter();
			const loop = makeLoop(router) as unknown as Hooks;
			const frame = remoteFrame(router);
			loop.relayMetadataRef.hostName = `${SITE_A}-host`;
			loop.aborted = true;
			const parsed = emptyTurn(loop);
			loop.afterRecord(parsed, frame, null);
			loop.checkDegenerateRetry(parsed);
			// A local cancellation says nothing about the route's health.
			expect(firstKey(frame.resolution)).toBe(ROUTE_A);
			expect(router.getRouteHealthState(ROUTE_A).status).toBe("healthy");
		});
	});
});
