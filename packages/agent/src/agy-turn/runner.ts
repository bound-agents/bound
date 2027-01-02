/**
 * One external turn, from the pre-start checks to its finished record
 * (2026-12-29-antigravity-external-turns.md R-ET101, R-ET124, R-ET133,
 * R-ET143 to R-ET158, R-ET160 to R-ET164, R-ET169, R-ET170).
 *
 * {@link AgyTurnRunner} composes the turn's parts through injected
 * collaborators, so it runs without a guest: the kill gate refuses a tainted
 * namespace first (R-ET164); the login is staged, the harness configuration
 * written, the bridge opened, the harness started, and its session resumed
 * or rendered; then the turn record is written `open` with the session
 * (R-ET143, R-ET144). No prompt is sent unless that record was written. Once
 * the harness runs, a start that fails, or whose record cannot be written,
 * kills it through the kill gate, so an unconfirmed kill taints the
 * namespace (R-ET164).
 *
 * Every harness event passes the secret redactor before anything stores,
 * shows, or relays it (R-ET169, R-ET170); tool events then go to the
 * built-in call recorder, and every event counts as harness activity for
 * the monitor (R-ET151 to R-ET154). Running tool calls, background bridge
 * calls, and harness timers (`schedule`) keep silence from failing the turn
 * (R-ET153). Usage is the sum of each prompt's final response, recorded per
 * prompt with how it ended (R-ET147, R-ET148).
 *
 * A message arriving during the turn is a further prompt when
 * {@link AgyTurnRunner.steer} accepts it (R-ET155); otherwise it is deferred
 * and starts a new turn (R-ET156 to R-ET158); {@link AgyTurnRunner.whenNoToolRunning}
 * lets the caller wait for running tools before ending the turn for another
 * model. A loop-guard warning is sent as a further prompt and a stop cancels
 * the turn (R-ET124). A prompt that fails while another is open stops the
 * turn, so the other is cancelled too (R-ET161).
 *
 * The turn ends once every prompt it sent has resolved (R-ET146), or once a
 * stop killed the harness: prompts still open then are recorded unresolved. A
 * cancelled or failed turn is cancelled (and, past 5 s, its harness killed,
 * R-ET160), its processes are killed through the kill gate (R-ET161,
 * R-ET164), open built-in calls are answered (R-ET125, R-ET126), the bridge
 * closes, which cancels its non-detached calls (R-ET133), and the record is
 * updated with the status and usage.
 */

import type { ExternalPromptResult, ExternalPromptUsage } from "@bound/core";
import { type AgyTimers, realAgyTimers } from "../agy-guest/memory";
import type { AgyLoginController } from "../agy-login/login";
import { AGY_MESSAGE_MAX_CHARS } from "../agy-session/render";
import type { HarnessGuardAction, HarnessToolEvent, HarnessToolRecorder } from "./builtin-calls";
import {
	type AgyTurnEnd as AgyGateEnd,
	type AgyKillGate,
	type AgyTurnProcesses,
	cancelAgyTurn,
} from "./cancel";
import { type AgyHarnessConfig, type AgyHarnessConfigInput, buildAgyHarnessConfig } from "./config";
import { type AgyTurnHeartbeat, AgyTurnMonitor } from "./monitor";
import { AgySecretRedactor, agyRedactionSecrets, redactAgySecrets } from "./redactor";
import { type AgyPromptUsage, type AgyTurnUsage, AgyTurnUsageAccumulator } from "./usage";

/** One harness event, as the ACP client reports it (`AgyEvent`). */
export type AgyTurnEvent = { type: "text" | "thinking"; text: string } | HarnessToolEvent;

export interface AgyTurnPromptResult {
	stopReason: string;
	usage: AgyPromptUsage | null;
}

/**
 * The started harness: its ACP client, its process, and what it started.
 * `startHarness` must leave nothing running when it rejects; once it resolves,
 * the runner owns the harness and kills it through the kill gate on failure.
 */
export interface AgyTurnHarness {
	prompt(sessionId: string, text: string): Promise<AgyTurnPromptResult>;
	/** One `session/cancel`. */
	cancel(sessionId: string): Promise<void>;
	setEventSink(sessionId: string, sink: ((event: AgyTurnEvent) => void) | null): void;
	/** Kills the harness and its descendants. */
	kill(): Promise<void>;
	/** Every process the turn started, for the kill gate. */
	readonly processes: AgyTurnProcesses;
}

/** The per-turn bridge prompt; closing it cancels its non-detached calls (R-ET133). */
interface AgyTurnBridge {
	close(): Promise<void>;
}

/** What the bridge reports of its background calls (R-ET130, R-ET153). */
interface AgyTurnBridgeWork {
	backgroundStarted(callId: string): void;
	backgroundEnded(callId: string): void;
}

/** The turn record's final update (R-ET146 to R-ET148). */
export interface AgyTurnEnd {
	status: "ok" | "error" | "aborted";
	usage: AgyTurnUsage;
	/** How each prompt ended and its final usage, in sending order (`endExternalTurn`). */
	prompts: ExternalPromptResult[];
	/** Why the turn stopped early; `harness-exited` ends it under R-ET167. */
	stopReason: AgyTurnStopReason | null;
}

export type AgyTurnStopReason = "cancelled" | "loop-guard" | "silence" | "harness-exited";

export type AgySteerResult =
	| { accepted: true }
	| {
			accepted: false;
			reason: "turn-ended" | "model-changed" | "too-long" | "session-affected" | "not-leader";
	  };

export interface AgyTurnRunResult {
	/** Null when the record could not be written and no prompt was sent (R-ET144). */
	turnId: string | null;
	status: AgyTurnEnd["status"] | "not-started";
	stopReason: AgyTurnStopReason | null;
	usage: AgyTurnUsage | null;
	/** The loop-guard stop that cancelled the turn, if one did. */
	guard: HarnessGuardAction | null;
}

export interface AgyTurnRunnerOptions {
	runId: string;
	/** The turn's model; a message selecting another is deferred (R-ET156). */
	modelId: string;
	timers?: AgyTimers;
	silenceLimitMs?: number;
	killGate: Pick<AgyKillGate, "assertMayStart" | "endTurn">;
	login: Pick<AgyLoginController, "isLeader" | "stageFor">;
	/** The text of each file of the current login, for redaction (R-ET170). */
	loginTexts: () => readonly string[];
	harnessConfig: AgyHarnessConfigInput;
	/** Cleans the layer and writes the configuration (`writeAgyHarnessConfig`). */
	writeConfig: (config: AgyHarnessConfig) => Promise<void>;
	/** Opens the start's bridge with the configuration's token; it reports background calls to `work`. */
	openBridge: (config: AgyHarnessConfig, work: AgyTurnBridgeWork) => Promise<AgyTurnBridge>;
	/** Starts the harness; on a rejection it must leave nothing running. */
	startHarness: (config: AgyHarnessConfig) => Promise<AgyTurnHarness>;
	/** Resumes the thread's session or renders a new one (agy-session); returns its ID. */
	openSession: (harness: AgyTurnHarness) => Promise<string>;
	/** Acknowledges the work and writes the `open` record (`openExternalTurn`); null when the work was lost. */
	openTurn: (sessionId: string) => string | null;
	/** Updates the open record (`endExternalTurn`). */
	endTurn: (turnId: string, end: AgyTurnEnd) => void;
	createRecorder: (sessionId: string) => HarnessToolRecorder;
	/** A redaction or thread deletion affects the running session (R-ET158). */
	sessionAffected: () => boolean;
	/** Redacted harness text, for display and relay. */
	onText?: (kind: "text" | "thinking", chunk: string) => void;
	onHeartbeat?: (beat: AgyTurnHeartbeat) => void;
}

/** Every string inside `value`, redacted; other values unchanged. */
function redactValue(value: unknown, secrets: readonly string[]): unknown {
	if (typeof value === "string") return redactAgySecrets(value, secrets);
	if (Array.isArray(value)) return value.map((item) => redactValue(item, secrets));
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) out[key] = redactValue(item, secrets);
		return out;
	}
	return value;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve = () => {};
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

const isFinished = (status: string | null) => status === "completed" || status === "failed";

const tokenCount = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

/**
 * A prompt's final usage in the record's terms; an unreported cache count stays null (R-ET147).
 * ACP's `inputTokens` already excludes `cachedReadTokens` (agy 1.6.5).
 */
function externalUsage(usage: AgyPromptUsage | null): ExternalPromptUsage | null {
	if (!usage) return null;
	const cacheRead = tokenCount(usage.cachedReadTokens);
	return {
		tokens_in: tokenCount(usage.inputTokens) ?? 0,
		tokens_out: tokenCount(usage.outputTokens) ?? 0,
		tokens_cache_read: cacheRead,
		tokens_cache_write: tokenCount(usage.cachedWriteTokens),
	};
}

/** The harness's timer tool: its wait runs after the call itself completes (R-ET153). */
const TIMER_TOOL = "schedule";

/** Seconds a `schedule` call waits, or null when its input names none. */
function timerSeconds(input: unknown): number | null {
	if (input === null || typeof input !== "object") return null;
	const seconds = (input as { DurationSeconds?: unknown }).DurationSeconds;
	return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

export class AgyTurnRunner {
	private readonly timers: AgyTimers;
	private harness: AgyTurnHarness | null = null;
	private sessionId: string | null = null;
	private usage: AgyTurnUsageAccumulator | null = null;
	private monitor: AgyTurnMonitor | null = null;
	/** Each prompt sent, by usage handle: null while open, then how it ended. */
	private readonly prompts = new Map<number, ExternalPromptResult | null>();
	private openPrompts = 0;
	private idle = deferred();
	/** Prompts may be sent: from the first prompt until every prompt resolved or a stop. */
	private live = false;
	private stopReason: AgyTurnStopReason | null = null;
	private stopping: Promise<unknown> | null = null;
	private guard: HarnessGuardAction | null = null;
	private started = false;
	/** Tool calls running, by call ID, with the name and input of their first event. */
	private readonly tools = new Map<string, { name: string | null; input: unknown }>();
	private readonly calls = new Map<string, { name: string | null; input: unknown }>();
	private readonly background = new Set<string>();
	private readonly harnessTimers = new Map<string, unknown>();
	private toolWaiters: Array<() => void> = [];
	/** The turn is over: nothing it ran is still awaited (R-ET156). */
	private ended = false;

	constructor(private readonly options: AgyTurnRunnerOptions) {
		this.timers = options.timers ?? realAgyTimers;
	}

	/** Runs the turn with its first prompt. One run per runner. */
	async run(prompt: string): Promise<AgyTurnRunResult> {
		const o = this.options;
		if (this.started) throw new Error("an external turn runs once");
		this.started = true;
		o.killGate.assertMayStart(o.runId);
		await o.login.stageFor(o.runId);
		const config = buildAgyHarnessConfig(o.harnessConfig);
		await o.writeConfig(config);
		const bridge = await o.openBridge(config, {
			backgroundStarted: (id) => {
				this.background.add(id);
				this.monitor?.workStarted("background", id);
			},
			backgroundEnded: (id) => {
				if (!this.background.delete(id)) return;
				this.monitor?.workEnded("background", id);
				this.notifyToolWaiters();
			},
		});
		let harness: AgyTurnHarness;
		try {
			harness = await o.startHarness(config);
		} catch (error) {
			await bridge.close().catch(() => {});
			throw error;
		}
		let sessionId: string;
		let turnId: string | null;
		try {
			sessionId = await o.openSession(harness);
			turnId = o.openTurn(sessionId);
		} catch (error) {
			await this.abortStart(harness, bridge);
			throw error;
		}
		if (turnId === null) {
			await this.abortStart(harness, bridge);
			return { turnId: null, status: "not-started", stopReason: null, usage: null, guard: null };
		}

		const secrets = agyRedactionSecrets({ bridgeToken: config.token, loginFiles: o.loginTexts() });
		const streams = {
			text: new AgySecretRedactor(secrets),
			thinking: new AgySecretRedactor(secrets),
		};
		const recorder = o.createRecorder(sessionId);
		this.harness = harness;
		this.sessionId = sessionId;
		this.usage = new AgyTurnUsageAccumulator();
		this.monitor = new AgyTurnMonitor({
			timers: this.timers,
			...(o.silenceLimitMs !== undefined && { silenceLimitMs: o.silenceLimitMs }),
			onHeartbeat: (beat) => o.onHeartbeat?.(beat),
			onSilence: () => this.stop("silence"),
		});
		const monitor = this.monitor;
		for (const id of this.background) monitor.workStarted("background", id);

		harness.setEventSink(sessionId, (event) => {
			monitor.message();
			if (event.type === "text" || event.type === "thinking") {
				const out = streams[event.type].push(event.text);
				if (out !== "") o.onText?.(event.type, out);
				return;
			}
			const redacted = redactValue(event, secrets) as HarnessToolEvent;
			this.trackTool(redacted, monitor);
			for (const action of recorder.onEvent(redacted)) {
				if (action.action === "warn") {
					if (this.live) this.send(action.prompt);
				} else {
					this.guard ??= action;
					this.stop("loop-guard");
				}
			}
		});

		this.live = true;
		this.send(prompt);
		await this.idle.promise;
		this.live = false;
		if (this.stopping) await this.stopping.catch(() => {});

		harness.setEventSink(sessionId, null);
		for (const kind of ["text", "thinking"] as const) {
			const rest = streams[kind].flush();
			if (rest !== "") o.onText?.(kind, rest);
		}
		for (const handle of this.harnessTimers.values()) this.timers.clearTimeout(handle);
		this.harnessTimers.clear();
		monitor.harnessEnded();

		const reason = this.stopReason;
		const end: AgyGateEnd =
			reason === null
				? "completed"
				: reason === "cancelled" || reason === "loop-guard"
					? "cancelled"
					: "failed";
		let killed: ReadonlySet<string> = new Set();
		if (end !== "completed") {
			const open = recorder.openCalls();
			const gate = await o.killGate.endTurn(o.runId, end, harness.processes);
			if (gate.confirmed) killed = new Set(open.map((c) => c.toolCallId));
		}
		recorder.finish({ killed });
		await bridge.close().catch(() => {});
		this.endWork();

		const status: AgyTurnEnd["status"] =
			end === "completed" ? "ok" : end === "cancelled" ? "aborted" : "error";
		const usage = this.usage.total();
		const prompts = [...this.prompts.values()].map(
			(p) => p ?? { outcome: "unresolved" as const, usage: null },
		);
		o.endTurn(turnId, { status, usage, prompts, stopReason: reason });
		return { turnId, status, stopReason: reason, usage, guard: this.guard };
	}

	/**
	 * A message for the thread while the turn runs (R-ET155 to R-ET158).
	 * Accepted messages are sent as a further prompt; a deferred one waits and
	 * starts a new turn.
	 */
	steer(message: { text: string; modelId: string }): AgySteerResult {
		if (!this.live) return { accepted: false, reason: "turn-ended" };
		if (message.modelId !== this.options.modelId)
			return { accepted: false, reason: "model-changed" };
		if (message.text.length > AGY_MESSAGE_MAX_CHARS) return { accepted: false, reason: "too-long" };
		if (this.options.sessionAffected()) return { accepted: false, reason: "session-affected" };
		if (!this.options.login.isLeader) return { accepted: false, reason: "not-leader" };
		this.send(message.text);
		return { accepted: true };
	}

	/**
	 * Settles once no tool call or background bridge call runs, or the turn
	 * ended: a message for another model waits for it before the turn ends (R-ET156).
	 */
	whenNoToolRunning(): Promise<void> {
		if (this.ended) return Promise.resolve();
		if (this.tools.size === 0 && this.background.size === 0) return Promise.resolve();
		return new Promise((resolve) => this.toolWaiters.push(resolve));
	}

	/** Cancels the running turn (R-ET160); nothing when it is not running. */
	cancel(): void {
		this.stop("cancelled");
	}

	/** After the harness started: kill it through the gate (R-ET164) and close the bridge. */
	private async abortStart(harness: AgyTurnHarness, bridge: AgyTurnBridge): Promise<void> {
		await harness.kill().catch(() => {});
		await this.options.killGate
			.endTurn(this.options.runId, "failed", harness.processes)
			.catch(() => {});
		await bridge.close().catch(() => {});
		this.endWork();
	}

	/**
	 * The turn ended: a tool or background call that never reported its end is
	 * no longer awaited, so every waiter is released (R-ET156).
	 */
	private endWork(): void {
		this.ended = true;
		this.tools.clear();
		this.background.clear();
		const waiters = this.toolWaiters;
		this.toolWaiters = [];
		for (const w of waiters) w();
	}

	private trackTool(event: HarnessToolEvent, monitor: AgyTurnMonitor): void {
		const id = event.toolCallId;
		if (!this.calls.has(id)) this.calls.set(id, { name: event.name, input: event.input });
		const call = this.calls.get(id) as { name: string | null; input: unknown };
		if (!isFinished(event.status)) {
			this.tools.set(id, call);
			monitor.workStarted("tool", id);
			return;
		}
		if (call.name === TIMER_TOOL && event.status === "completed" && !this.harnessTimers.has(id)) {
			const seconds = timerSeconds(call.input);
			if (seconds !== null) {
				monitor.workStarted("timer", id);
				this.harnessTimers.set(
					id,
					this.timers.setTimeout(() => {
						this.harnessTimers.delete(id);
						monitor.workEnded("timer", id);
					}, seconds * 1000),
				);
			}
		}
		monitor.workEnded("tool", id);
		if (this.tools.delete(id)) this.notifyToolWaiters();
	}

	private notifyToolWaiters(): void {
		if (this.tools.size > 0 || this.background.size > 0) return;
		const waiters = this.toolWaiters;
		this.toolWaiters = [];
		for (const w of waiters) w();
	}

	private send(text: string): void {
		const harness = this.harness;
		const sessionId = this.sessionId;
		const usage = this.usage;
		const monitor = this.monitor;
		if (!harness || sessionId === null || !usage || !monitor) return;
		const id = usage.promptSent();
		this.prompts.set(id, null);
		this.openPrompts++;
		monitor.promptOpened();
		void harness.prompt(sessionId, text).then(
			(result) => {
				const outcome = result.stopReason === "cancelled" ? "cancelled" : "resolved";
				if (this.settle(id, { outcome, usage: externalUsage(result.usage) })) {
					usage.promptResolved(id, result);
				}
			},
			() => {
				if (!this.settle(id, { outcome: "unresolved", usage: null })) return;
				usage.promptFailed(id);
				// Another prompt still open is cancelled with the turn (R-ET161).
				if (this.openPrompts > 0) this.stop("harness-exited");
				this.stopReason ??= "harness-exited";
				this.live = false;
			},
		);
	}

	/** Records how prompt `id` ended; false when it already had. */
	private settle(id: number, result: ExternalPromptResult): boolean {
		if (this.prompts.get(id) !== null) return false;
		this.prompts.set(id, result);
		this.monitor?.promptResolved();
		this.openPrompts--;
		if (this.openPrompts === 0) {
			this.live = false;
			this.idle.resolve();
		}
		return true;
	}

	/** A killed harness answers nothing more: its open prompts did not resolve (R-ET148). */
	private abandonOpenPrompts(): void {
		for (const [id, result] of this.prompts) {
			if (result === null && this.settle(id, { outcome: "unresolved", usage: null })) {
				this.usage?.promptFailed(id);
			}
		}
	}

	private stop(reason: AgyTurnStopReason): void {
		const harness = this.harness;
		const sessionId = this.sessionId;
		if (!this.live || this.stopping || !harness || sessionId === null) return;
		this.live = false;
		this.stopReason = reason;
		this.stopping = cancelAgyTurn({
			timers: this.timers,
			resolved: this.idle.promise,
			sendCancel: () => harness.cancel(sessionId),
			killHarness: () => harness.kill(),
		}).then(
			(outcome) => {
				if (outcome === "killed") this.abandonOpenPrompts();
				return outcome;
			},
			(error: unknown) => {
				this.abandonOpenPrompts();
				throw error;
			},
		);
	}
}
