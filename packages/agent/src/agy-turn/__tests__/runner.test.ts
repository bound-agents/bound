/**
 * One external turn from start to finished record
 * (2026-12-29-antigravity-external-turns.md R-ET101, R-ET124, R-ET133,
 * R-ET143 to R-ET158, R-ET160 to R-ET164, R-ET169, R-ET170).
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import type { ToolDefinition } from "@bound/llm";
import { AGY_MESSAGE_MAX_CHARS } from "../../agy-session/render";
import { type HarnessToolEvent, HarnessToolRecorder } from "../builtin-calls";
import {
	AGY_CANCEL_INTERVAL_MS,
	AGY_CANCEL_KILL_AFTER_MS,
	AgyKillGate,
	AgyNamespaceTaintedError,
} from "../cancel";
import type { AgyHarnessConfig } from "../config";
import { AGY_REDACTED } from "../redactor";
import {
	type AgyTurnEnd,
	type AgyTurnEvent,
	type AgyTurnHarness,
	type AgyTurnPromptResult,
	AgyTurnRunner,
	type AgyTurnRunnerOptions,
} from "../runner";
import { FakeTimers, flush } from "./fake-timers";

const RUN = "run-1";
const SESSION = "sess-1";
const MODEL = "gemini-x";
const LOGIN_SECRET = "ya29.SECRETSECRETSECRET";
const LOGIN_TEXT = JSON.stringify({ access_token: LOGIN_SECRET, expiry: 1 });
const tools: ToolDefinition[] = ["bms_bash", "memory"].map((name) => ({
	type: "function",
	function: { name, description: name, parameters: { type: "object", properties: {} } },
}));

interface Pending {
	text: string;
	resolve: (r: AgyTurnPromptResult) => void;
	reject: (e: Error) => void;
}

class FakeHarness implements AgyTurnHarness {
	sink: ((e: AgyTurnEvent) => void) | null = null;
	readonly prompts: Pending[] = [];
	cancels = 0;
	kills = 0;
	procKills = 0;
	gone = true;
	resolveOnCancel = false;
	/** A killed harness that never settles its open prompts. */
	hangOnKill = false;
	readonly processes = {
		kill: async () => {
			this.procKills++;
		},
		confirmGone: async () => this.gone,
	};
	prompt(sessionId: string, text: string): Promise<AgyTurnPromptResult> {
		expect(sessionId).toBe(SESSION);
		return new Promise((resolve, reject) => this.prompts.push({ text, resolve, reject }));
	}
	async cancel(): Promise<void> {
		this.cancels++;
		if (this.resolveOnCancel) {
			for (const p of this.prompts) p.resolve({ stopReason: "cancelled", usage: null });
		}
	}
	setEventSink(_sessionId: string, sink: ((e: AgyTurnEvent) => void) | null): void {
		this.sink = sink;
	}
	async kill(): Promise<void> {
		this.kills++;
		if (this.hangOnKill) return;
		for (const p of this.prompts) p.reject(new Error("harness exited"));
	}
	emit(e: AgyTurnEvent): void {
		this.sink?.(e);
	}
	answer(i: number, usage: AgyTurnPromptResult["usage"] = null, stopReason = "end_turn"): void {
		this.prompts[i]?.resolve({ stopReason, usage });
	}
}

let db: Database;
let threadId: string;

beforeEach(() => {
	db = createDatabase(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	threadId = randomUUID();
});
afterEach(() => db.close());

function setup(over: Partial<AgyTurnRunnerOptions> = {}, gateOpenPrompts = () => 0) {
	const timers = new FakeTimers();
	const harness = new FakeHarness();
	const log: string[] = [];
	const text: string[] = [];
	const ended: Array<{ turnId: string; end: AgyTurnEnd }> = [];
	const state = {
		leader: true,
		affected: false,
		config: null as AgyHarnessConfig | null,
		work: null as Parameters<AgyTurnRunnerOptions["openBridge"]>[1] | null,
	};
	let bridgeClosed = 0;
	const gate = new AgyKillGate({
		openPrompts: gateOpenPrompts,
		restartGuest: async () => {
			log.push("restart");
		},
		timers,
	});
	const runner = new AgyTurnRunner({
		runId: RUN,
		modelId: MODEL,
		timers,
		killGate: gate,
		login: {
			get isLeader() {
				return state.leader;
			},
			stageFor: async (runId) => {
				log.push(`stage:${runId}`);
			},
		},
		loginTexts: () => [LOGIN_TEXT],
		harnessConfig: { tools },
		writeConfig: async (config) => {
			state.config = config;
			log.push("config");
		},
		openBridge: async (config, work) => {
			expect(config).toBe(state.config as AgyHarnessConfig);
			state.work = work;
			log.push("bridge");
			return {
				close: async () => {
					bridgeClosed++;
				},
			};
		},
		startHarness: async (config) => {
			expect(config.argv).toContain("--settings");
			log.push("harness");
			return harness;
		},
		openSession: async (h) => {
			expect(h).toBe(harness);
			log.push("session");
			return SESSION;
		},
		openTurn: (sessionId) => {
			log.push(`open:${sessionId}`);
			return "turn-1";
		},
		endTurn: (turnId, end) => {
			ended.push({ turnId, end });
		},
		createRecorder: (sessionId) =>
			new HarnessToolRecorder({ db, siteId: "site", threadId, sessionId, modelId: MODEL }),
		sessionAffected: () => state.affected,
		onText: (kind, chunk) => {
			if (kind === "text") text.push(chunk);
		},
		...over,
	});
	return {
		timers,
		harness,
		log,
		text,
		ended,
		state,
		gate,
		runner,
		bridgeClosed: () => bridgeClosed,
		token: () => (state.config as AgyHarnessConfig).token,
		work: () => state.work as NonNullable<typeof state.work>,
	};
}

function command(id: string, over: Partial<HarnessToolEvent> = {}): HarnessToolEvent {
	return {
		type: "tool_call",
		toolCallId: id,
		name: "run_command",
		kind: "execute",
		status: "in_progress",
		title: `Run ${id}`,
		input: { CommandLine: "make test" },
		content: null,
		exitCode: null,
		rawOutput: undefined,
		...over,
	};
}

function finished(id: string, text: string, exitCode = 0): HarnessToolEvent {
	return command(id, {
		type: "tool_call_update",
		name: null,
		kind: null,
		title: null,
		input: undefined,
		status: "completed",
		content: [{ type: "content", content: { type: "text", text } }],
		exitCode,
		rawOutput: { exit_code: exitCode },
	});
}

const results = () =>
	db
		.query(
			"SELECT content FROM messages WHERE thread_id = ? AND role = 'tool_result' ORDER BY rowid",
		)
		.all(threadId) as Array<{ content: string }>;

describe("a turn that completes (R-ET143 to R-ET148, R-ET169)", () => {
	it("starts in order, redacts streamed text and built-in output, sums usage and ends ok", async () => {
		const t = setup();
		const done = t.runner.run("hello");
		await flush();
		expect(t.log).toEqual([
			`stage:${RUN}`,
			"config",
			"bridge",
			"harness",
			"session",
			`open:${SESSION}`,
		]);
		expect(t.harness.prompts.map((p) => p.text)).toEqual(["hello"]);

		const token = t.token();
		const said = `token ${token} and login ${LOGIN_SECRET} end`;
		for (const piece of [said.slice(0, 9), said.slice(9, 20), said.slice(20, 41), said.slice(41)]) {
			t.harness.emit({ type: "text", text: piece });
		}
		t.harness.emit(command("c1"));
		t.harness.emit(finished("c1", `printed ${LOGIN_SECRET}`));
		t.harness.answer(0, { inputTokens: 100, outputTokens: 20, cachedReadTokens: 10 });
		const result = await done;

		expect(t.text.join("")).toBe(`token ${AGY_REDACTED} and login ${AGY_REDACTED} end`);
		const stored = results();
		expect(stored).toHaveLength(1);
		expect(stored[0]?.content).toContain(`printed ${AGY_REDACTED}`);
		expect(stored[0]?.content).not.toContain(LOGIN_SECRET);
		expect(result).toMatchObject({ turnId: "turn-1", status: "ok", stopReason: null });
		expect(t.ended).toEqual([
			{
				turnId: "turn-1",
				end: {
					status: "ok",
					usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 0, estimated: false },
					// Per prompt, an unreported cache count stays null (R-ET147).
					prompts: [
						{
							outcome: "resolved",
							usage: {
								tokens_in: 100,
								tokens_out: 20,
								tokens_cache_read: 10,
								tokens_cache_write: null,
							},
						},
					],
					stopReason: null,
				},
			},
		]);
		// A completed turn leaves its commands running (R-ET162).
		expect(t.harness.procKills).toBe(0);
		expect(t.harness.kills).toBe(0);
		expect(t.bridgeClosed()).toBe(1);
		expect(t.timers.count).toBe(0);
	});

	it("refuses a tainted namespace before staging anything (R-ET164)", async () => {
		const t = setup({}, () => 1);
		t.harness.gone = false;
		await t.gate.endTurn(RUN, "failed", t.harness.processes);
		expect(t.gate.isTainted(RUN)).toBe(true);
		await expect(t.runner.run("hello")).rejects.toBeInstanceOf(AgyNamespaceTaintedError);
		expect(t.log).toEqual([]);
	});

	it("sends no prompt when the turn record cannot be written (R-ET144)", async () => {
		const t = setup({ openTurn: () => null });
		const result = await t.runner.run("hello");
		expect(result.turnId).toBeNull();
		expect(result.status).toBe("not-started");
		expect(t.harness.prompts).toHaveLength(0);
		expect(t.harness.kills).toBe(1);
		expect(t.harness.procKills).toBe(1);
		expect(t.bridgeClosed()).toBe(1);
		expect(t.ended).toEqual([]);
	});
});

describe("steering (R-ET155 to R-ET158)", () => {
	it("sends an accepted message as a further prompt; the turn ends once both resolve", async () => {
		const t = setup();
		const done = t.runner.run("first");
		await flush();
		expect(t.runner.steer({ text: "also this", modelId: MODEL })).toEqual({ accepted: true });
		expect(t.harness.prompts.map((p) => p.text)).toEqual(["first", "also this"]);
		t.harness.answer(0, { inputTokens: 10, outputTokens: 1 });
		await flush();
		expect(t.ended).toHaveLength(0);
		t.harness.answer(1, { inputTokens: 5, outputTokens: 2 });
		const result = await done;
		expect(result.usage).toMatchObject({ input: 15, output: 3, estimated: false });
	});

	it("defers on another model, over R-ET101, an affected session, lost leadership, or an ended turn", async () => {
		const t = setup();
		expect(t.runner.steer({ text: "early", modelId: MODEL })).toEqual({
			accepted: false,
			reason: "turn-ended",
		});
		const done = t.runner.run("first");
		await flush();
		expect(t.runner.steer({ text: "x", modelId: "other-model" })).toEqual({
			accepted: false,
			reason: "model-changed",
		});
		expect(t.runner.steer({ text: "x".repeat(AGY_MESSAGE_MAX_CHARS + 1), modelId: MODEL })).toEqual(
			{
				accepted: false,
				reason: "too-long",
			},
		);
		expect(
			t.runner.steer({ text: "x".repeat(AGY_MESSAGE_MAX_CHARS), modelId: MODEL }).accepted,
		).toBe(true);
		t.state.affected = true;
		expect(t.runner.steer({ text: "x", modelId: MODEL })).toEqual({
			accepted: false,
			reason: "session-affected",
		});
		t.state.affected = false;
		t.state.leader = false;
		expect(t.runner.steer({ text: "x", modelId: MODEL })).toEqual({
			accepted: false,
			reason: "not-leader",
		});
		expect(t.harness.prompts).toHaveLength(2);
		t.harness.answer(0);
		t.harness.answer(1);
		await done;
		t.state.leader = true;
		expect(t.runner.steer({ text: "late", modelId: MODEL })).toEqual({
			accepted: false,
			reason: "turn-ended",
		});
	});
});

describe("cancel and silence (R-ET133, R-ET154, R-ET160, R-ET161, R-ET164)", () => {
	it("cancels every 250 ms, kills at 5 s, kills the turn's processes and records killed commands as cancelled", async () => {
		const t = setup();
		const done = t.runner.run("go");
		await flush();
		t.harness.emit(command("c1"));
		t.runner.cancel();
		await flush();
		expect(t.harness.cancels).toBe(1);
		await t.timers.advance(AGY_CANCEL_INTERVAL_MS);
		expect(t.harness.cancels).toBe(2);
		expect(t.harness.kills).toBe(0);
		await t.timers.advance(AGY_CANCEL_KILL_AFTER_MS);
		const result = await done;
		expect(t.harness.kills).toBe(1);
		expect(t.harness.procKills).toBe(1);
		expect(results()[0]?.content).toContain("was stopped before it finished");
		expect(result).toMatchObject({ status: "aborted", stopReason: "cancelled" });
		expect(t.ended[0]?.end.usage.estimated).toBe(true);
		expect(t.bridgeClosed()).toBe(1);
		expect(t.gate.isTainted(RUN)).toBe(false);
	});

	it("a harness that stops on cancel is not killed, but its processes are", async () => {
		const t = setup();
		const done = t.runner.run("go");
		await flush();
		t.harness.resolveOnCancel = true;
		t.runner.cancel();
		const result = await done;
		expect(t.harness.kills).toBe(0);
		expect(t.harness.procKills).toBe(1);
		expect(result.status).toBe("aborted");
		expect(t.ended[0]?.end.prompts).toEqual([{ outcome: "cancelled", usage: null }]);
	});

	it("processes not confirmed gone taint the namespace and leave open commands outcome unknown", async () => {
		const t = setup({}, () => 1);
		const done = t.runner.run("go");
		await flush();
		t.harness.gone = false;
		t.harness.resolveOnCancel = true;
		t.harness.emit(command("c1"));
		t.runner.cancel();
		await done;
		expect(t.gate.isTainted(RUN)).toBe(true);
		expect(results()[0]?.content).toContain("outcome unknown");
	});

	it("silence fails the route: cancel, then kill, then an error record", async () => {
		const t = setup({ silenceLimitMs: 1_000 });
		const done = t.runner.run("go");
		await flush();
		await t.timers.advance(999);
		expect(t.harness.cancels).toBe(0);
		await t.timers.advance(1);
		expect(t.harness.cancels).toBe(1);
		await t.timers.advance(AGY_CANCEL_KILL_AFTER_MS);
		const result = await done;
		expect(t.harness.kills).toBe(1);
		expect(t.harness.procKills).toBe(1);
		expect(result).toMatchObject({ status: "error", stopReason: "silence" });
	});

	it("a harness that exits mid-turn ends the turn as an error", async () => {
		const t = setup();
		const done = t.runner.run("go");
		await flush();
		t.harness.prompts[0]?.reject(new Error("harness exited"));
		const result = await done;
		expect(result).toMatchObject({ status: "error", stopReason: "harness-exited" });
		expect(t.harness.procKills).toBe(1);
		expect(t.ended[0]?.end.usage.estimated).toBe(true);
	});
});

describe("loop guards (R-ET124)", () => {
	it("sends a warning as a further prompt and cancels the turn on a stop", async () => {
		const t = setup({
			createRecorder: (sessionId) =>
				new HarnessToolRecorder({
					db,
					siteId: "site",
					threadId,
					sessionId,
					modelId: MODEL,
					thresholds: { duplicateToolCallNudgeAt: 2, maxConsecutiveDuplicateToolCalls: 3 },
				}),
		});
		const done = t.runner.run("go");
		await flush();
		t.harness.resolveOnCancel = true;
		for (const id of ["a", "b"]) {
			t.harness.emit(command(id));
			t.harness.emit(finished(id, "same"));
		}
		expect(t.harness.prompts).toHaveLength(2);
		expect(t.harness.prompts[1]?.text).toStartWith("[Loop guard]");
		expect(t.harness.cancels).toBe(0);
		t.harness.emit(command("c"));
		const result = await done;
		expect(t.harness.cancels).toBe(1);
		expect(result.stopReason).toBe("loop-guard");
		expect(result.status).toBe("aborted");
		expect(result.guard?.action).toBe("stop");
	});
});

describe("start failures after the harness started (R-ET144, R-ET164)", () => {
	it("a session that fails to open kills the harness through the kill gate", async () => {
		const t = setup(
			{
				openSession: async () => {
					throw new Error("no session");
				},
			},
			() => 1,
		);
		t.harness.gone = false;
		await expect(t.runner.run("hello")).rejects.toThrow("no session");
		expect(t.harness.kills).toBe(1);
		expect(t.harness.procKills).toBe(1);
		expect(t.gate.isTainted(RUN)).toBe(true);
		expect(t.bridgeClosed()).toBe(1);
		expect(t.ended).toEqual([]);
	});

	it("an unconfirmed kill after a lost turn record taints the namespace", async () => {
		const t = setup({ openTurn: () => null }, () => 1);
		t.harness.gone = false;
		const result = await t.runner.run("hello");
		expect(result.status).toBe("not-started");
		expect(t.harness.prompts).toHaveLength(0);
		expect(t.harness.procKills).toBe(1);
		expect(t.gate.isTainted(RUN)).toBe(true);
		expect(t.bridgeClosed()).toBe(1);
	});
});

describe("a killed harness that never answers (R-ET146, R-ET148, R-ET160)", () => {
	it("still ends the turn: the prompt is unresolved, the gate runs and the bridge closes", async () => {
		const t = setup();
		const done = t.runner.run("go");
		await flush();
		t.harness.hangOnKill = true;
		t.runner.cancel();
		await t.timers.advance(AGY_CANCEL_KILL_AFTER_MS);
		const result = await done;
		expect(t.harness.kills).toBe(1);
		expect(t.harness.procKills).toBe(1);
		expect(t.bridgeClosed()).toBe(1);
		expect(result).toMatchObject({ status: "aborted", stopReason: "cancelled" });
		expect(t.ended[0]?.end.prompts).toEqual([{ outcome: "unresolved", usage: null }]);
		expect(t.ended[0]?.end.usage.estimated).toBe(true);
		expect(t.timers.count).toBe(0);
		// A late answer changes nothing.
		t.harness.answer(0, { inputTokens: 5, outputTokens: 5 });
		await flush();
		expect(t.ended).toHaveLength(1);
		expect(t.ended[0]?.end.prompts).toEqual([{ outcome: "unresolved", usage: null }]);
	});

	it("a prompt that fails while a steered one is open cancels the other too (R-ET161)", async () => {
		const t = setup();
		const done = t.runner.run("first");
		await flush();
		expect(t.runner.steer({ text: "second", modelId: MODEL }).accepted).toBe(true);
		t.harness.prompts[0]?.reject(new Error("harness exited"));
		await flush();
		expect(t.harness.cancels).toBe(1);
		t.harness.answer(1, null, "cancelled");
		const result = await done;
		expect(result).toMatchObject({ status: "error", stopReason: "harness-exited" });
		expect(t.harness.procKills).toBe(1);
		expect(t.ended[0]?.end.prompts).toEqual([
			{ outcome: "unresolved", usage: null },
			{ outcome: "cancelled", usage: null },
		]);
	});
});

describe("silence with background work and timers (R-ET153, R-ET154)", () => {
	it("does not fail while a background bridge call runs; fails a silence limit after it ends", async () => {
		const t = setup({ silenceLimitMs: 1_000 });
		const done = t.runner.run("go");
		await flush();
		t.harness.resolveOnCancel = true;
		t.work().backgroundStarted("b1");
		await t.timers.advance(10_000);
		expect(t.harness.cancels).toBe(0);
		t.work().backgroundEnded("b1");
		await t.timers.advance(999);
		expect(t.harness.cancels).toBe(0);
		await t.timers.advance(1);
		expect(t.harness.cancels).toBe(1);
		expect((await done).stopReason).toBe("silence");
	});

	it("does not fail while a harness timer runs; fails a silence limit after it fires", async () => {
		const t = setup({ silenceLimitMs: 1_000 });
		const done = t.runner.run("go");
		await flush();
		t.harness.resolveOnCancel = true;
		t.harness.emit(
			command("s1", { name: "schedule", kind: "other", input: { DurationSeconds: 20 } }),
		);
		t.harness.emit(finished("s1", "scheduled"));
		await t.timers.advance(19_999);
		expect(t.harness.cancels).toBe(0);
		await t.timers.advance(1_000);
		expect(t.harness.cancels).toBe(0);
		await t.timers.advance(1);
		expect(t.harness.cancels).toBe(1);
		expect((await done).stopReason).toBe("silence");
		expect(t.timers.count).toBe(0);
	});
});

describe("whenNoToolRunning (R-ET156)", () => {
	it("settles once no tool call or background call runs", async () => {
		const t = setup();
		const done = t.runner.run("go");
		await flush();
		await t.runner.whenNoToolRunning();
		let idle = false;
		t.harness.emit(command("c1"));
		t.work().backgroundStarted("b1");
		void t.runner.whenNoToolRunning().then(() => {
			idle = true;
		});
		t.harness.emit(finished("c1", "ok"));
		await flush();
		expect(idle).toBe(false);
		t.work().backgroundEnded("b1");
		await flush();
		expect(idle).toBe(true);
		t.harness.answer(0);
		await done;
	});

	it("settles when the turn ends even if a background call never reported its end", async () => {
		const t = setup();
		const done = t.runner.run("go");
		await flush();
		t.work().backgroundStarted("b1");
		let before = false;
		void t.runner.whenNoToolRunning().then(() => {
			before = true;
		});
		await flush();
		expect(before).toBe(false);
		t.harness.answer(0);
		await done;
		await flush();
		expect(before).toBe(true);
		let after = false;
		void t.runner.whenNoToolRunning().then(() => {
			after = true;
		});
		await flush();
		expect(after).toBe(true);
	});
});
