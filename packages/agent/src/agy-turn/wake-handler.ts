/**
 * The route host's external-turn provider for Antigravity (#1085 piece 14f;
 * 2026-12-29-antigravity-external-turns.md R-ET84, R-ET91, R-ET97, R-ET99,
 * R-ET105 to R-ET108, R-ET133, R-ET143 to R-ET146, R-ET155, R-ET167).
 *
 * {@link createAgyWakeHandler} turns an accepted wake into one
 * {@link AgyTurnRunner} run. A run with the thread's history runs under the
 * thread's ID; a run without history runs under the wake's ID in an ephemeral
 * layer (R-ET108). Whether the thread's latest session is resumed is decided
 * before anything starts and before the `open` record is written, since that
 * record would become the thread's latest session turn: a resumed session is sent
 * the thread messages it does not hold with the changing context (R-ET99), leaving
 * context assembly never shows; otherwise a session is rendered from the wake's
 * context without its triggering messages, with the text hashes of the
 * summaries and memories it repeats in its ledger (R-ET91, R-ET106), and sent
 * the triggering messages and the changing context (R-ET97).
 *
 * Each start gets its own bridge with the configuration's fresh token
 * (R-ET135); closing it cancels its non-detached calls (R-ET133). The turn
 * record is written through `openExternalTurn` on the held work (R-ET143,
 * R-ET144) and ended through `endExternalTurn` with the streamed reply as its
 * final message (R-ET72, R-ET146). A completed turn with history adds what it
 * sent to and produced in the session to the ledger; a ledger that cannot be
 * extended is removed, so the next turn renders. A harness that exited, and a
 * run that fails after its record opened, end the turn through
 * `abortEndedHarnessTurn` (R-ET167, R-ET168).
 */
import type { Database } from "bun:sqlite";
import {
	abortEndedHarnessTurn,
	endExternalTurn,
	findLatestSessionTurnByThread,
	findMessageById,
	type HeldWork,
	openExternalTurn,
} from "@bound/core";
import type { AgyModel, LLMMessage, ToolDefinition } from "@bound/llm";
import type { ContextSegment, ExternalNotifyWakeupPayload, Logger } from "@bound/shared";
import { insertThreadMessage, serializeAssistantText } from "../agent-loop-utils";
import { AgyBridge, type BridgeDispatcher, type BridgePrompt } from "../agy-bridge/bridge";
import { type AgyTimers, realAgyTimers } from "../agy-guest/memory";
import type { AgyLoginController } from "../agy-login/login";
import { decideResume, type LedgerMessage } from "../agy-session/ledger";
import { renderSession } from "../agy-session/render";
import { buildResumeState } from "../agy-session/resume-state";
import { splitRules } from "../agy-session/rules";
import { AgySessionStore } from "../agy-session/store";
import { hashStoredRow } from "../context-assembly";
import { resolveSegments } from "../delegation-segments";
import { hashRepeatedText } from "../external-wake-checks";
import { HarnessToolRecorder } from "./builtin-calls";
import type { AgyKillGate } from "./cancel";
import { AGY_CONFIG_DIR, type AgyHarnessConfig, writeAgyHarnessConfig } from "./config";
import {
	type AgyAcpTurnHarness,
	type AgyTurnHarnessGuest,
	type AgyTurnHarnessOptions,
	startAgyTurnHarness,
} from "./harness-adapter";
import { type AgySteerResult, AgyTurnRunner, type AgyTurnRunnerOptions } from "./runner";

type AgyTurnBridgeWork = Parameters<AgyTurnRunnerOptions["openBridge"]>[1];

/** The bridge a start opens; {@link AgyBridge} satisfies it. */
type AgyWakeBridge = Pick<AgyBridge, "openPrompt" | "close">;

type AgyWakeStore = Pick<
	AgySessionStore,
	"readLedger" | "writeRenderedSession" | "appendToLedger" | "deleteLedger"
>;

/** The turn a bridge dispatcher runs calls for: its thread and model, and the principal of its wake. */
export interface AgyBridgeTurn {
	threadId: string;
	modelId: string;
	ownerUserId: string;
	agent: ExternalNotifyWakeupPayload["agent"];
	/** The loop's tools, as the wake carried them. */
	tools: readonly ToolDefinition[];
	fileReadScope: ExternalNotifyWakeupPayload["file_read_scope"];
	/** The task a task run's wake runs (R-ET176); null for any other wake. */
	taskId: string | null;
}

/**
 * A turn's dispatcher. `open` runs before the bridge serves the prompt (the
 * workspace baseline); `close` runs once the prompt's calls settled (their saves).
 */
export type AgyTurnDispatcher = BridgeDispatcher & {
	open?: () => Promise<void>;
	close?: () => Promise<void>;
};

export interface AgyWakeHandlerOptions {
	db: Database;
	siteId: string;
	guest: AgyTurnHarnessGuest;
	killGate: Pick<AgyKillGate, "assertMayStart" | "endTurn">;
	login: Pick<AgyLoginController, "isLeader" | "stageFor">;
	/** The text of each file of the current login, for redaction (R-ET170). */
	loginTexts: () => readonly string[];
	/** The current login's credential ID, kept in the ledger (R-ET107). */
	credentialId: () => string;
	/** The dispatcher the turn's bridge calls run through (`ToolCallDispatcher.runInline`). */
	dispatcher: (turn: AgyBridgeTurn) => AgyTurnDispatcher;
	/** The models a new session advertised (R-ET27), each time one does. */
	onModelsDiscovered?: (models: readonly AgyModel[]) => void;
	/** Serves the bridge to the guest (listen, point the guest's route at it); returns the undo. */
	attachBridge: (bridge: AgyWakeBridge) => (() => void) | Promise<() => void>;
	/** Defaults to `new AgyBridge({ token })`. */
	createBridge?: (token: string, work: AgyTurnBridgeWork) => AgyWakeBridge;
	/** Defaults to {@link startAgyTurnHarness}. */
	startHarness?: (
		options: AgyTurnHarnessOptions,
		config: AgyHarnessConfig,
	) => Promise<AgyAcpTurnHarness>;
	/** Defaults to {@link writeAgyHarnessConfig} in the run's layer. */
	writeConfig?: (runId: string, config: AgyHarnessConfig) => Promise<void>;
	/** Defaults to an {@link AgySessionStore} over the run's layer. */
	createStore?: (runId: string) => AgyWakeStore;
	/** A redaction or thread deletion affects the thread's running session (R-ET158). */
	sessionAffected?: (threadId: string) => boolean;
	/** Redacted harness text as it streams, for display and relay. */
	onText?: (threadId: string, kind: "text" | "thinking", chunk: string) => void;
	timers?: AgyTimers;
	logger?: Pick<Logger, "warn">;
}

/** A message for a thread while its turn runs; `messageId` is its stored row. */
interface AgyWakeSteer {
	text: string;
	modelId: string;
	messageId?: string;
}

type AgyWakeSteerResult = AgySteerResult | { accepted: false; reason: "not-running" };

interface ActiveTurn {
	wakeId: string;
	/** Set for a run with the thread's history, which steering reaches. */
	threadId: string | null;
	runner: AgyTurnRunner | null;
	turnId: string | null;
	stopped: boolean;
	/** IDs of thread messages sent to the session during the turn. */
	sent: string[];
	done: Promise<void>;
}

type SessionPlan =
	| { kind: "resume"; sessionId: string; unheld: string[] }
	| { kind: "render"; history: LLMMessage[]; triggers: string[] };

/** R-ET99: the uses whose text context assembly shows to a model. */
const SHOWN_USES: ReadonlySet<string> = new Set(["message", "folded"]);

/** Whether history message `m` is the rendering of stored row `row`, bare or in its envelope. */
function rendersRow(m: LLMMessage, row: { role: string; content: string }): boolean {
	if (m.role !== row.role || typeof m.content !== "string") return false;
	return (
		m.content === row.content ||
		(m.content.startsWith("<user-message") &&
			m.content.endsWith(`>\n${row.content}\n</user-message>`))
	);
}

/** The wake's loop tools as tool definitions, whichever shape the starting host sent. */
function wakeTools(payload: ExternalNotifyWakeupPayload): ToolDefinition[] {
	return payload.tools.map((tool) => {
		const t = tool as Record<string, unknown>;
		if (t.type === "function" && typeof t.function === "object" && t.function !== null) {
			return t as unknown as ToolDefinition;
		}
		return {
			type: "function",
			function: {
				name: tool.name,
				description: typeof t.description === "string" ? t.description : "",
				parameters:
					typeof t.parameters === "object" && t.parameters !== null
						? (t.parameters as Record<string, unknown>)
						: { type: "object", properties: {} },
			},
		};
	});
}

function varyingText(varying: ExternalNotifyWakeupPayload["context"]["varying"]): string {
	if (typeof varying === "string") return varying;
	return varying
		.map((b) => {
			const block = b as { type?: unknown; text?: unknown };
			return block.type === "text" && typeof block.text === "string" ? block.text : "";
		})
		.filter((s) => s !== "")
		.join("\n\n");
}

/** R-ET108: the wake runs without the thread's history. */
function runsWithoutHistory(payload: ExternalNotifyWakeupPayload): boolean {
	return payload.no_history === true;
}

export function createAgyWakeHandler(options: AgyWakeHandlerOptions) {
	const { db, siteId, guest } = options;
	const timers = options.timers ?? realAgyTimers;
	const startHarness =
		options.startHarness ??
		((harnessOptions, config) => startAgyTurnHarness(harnessOptions, config));
	const writeConfig =
		options.writeConfig ??
		((runId, config) => writeAgyHarnessConfig(guest, guest.layerPaths(runId), config));
	const createStore =
		options.createStore ?? ((runId) => new AgySessionStore(guest, guest.layerPaths(runId)));
	const createBridge = options.createBridge ?? ((token) => new AgyBridge({ token }));

	const active = new Map<string, ActiveTurn>();
	const byThread = new Map<string, ActiveTurn>();

	const ledgerEntries = (ids: readonly string[]): LedgerMessage[] => {
		const out: LedgerMessage[] = [];
		for (const id of ids) {
			const row = findMessageById(db, id);
			if (row && row.deleted !== 1) out.push({ id, contentHash: hashStoredRow(row) });
		}
		return out;
	};

	/** R-ET107: resume the thread's latest session, or render one. Reads only. */
	async function planSession(
		payload: ExternalNotifyWakeupPayload,
		store: AgyWakeStore,
		noHistory: boolean,
		ledgerIds: { identityHash: string; credentialId: string; fileReadScope: string },
	): Promise<SessionPlan> {
		// R-ET97: the triggering messages go in the first prompt, not the rendered history.
		const render = (): SessionPlan => {
			const history = resolveSegments(payload.context.history as ContextSegment[], db, Date.now());
			const triggers: string[] = [];
			for (const { message_id } of payload.triggers) {
				const row = findMessageById(db, message_id);
				if (!row || row.deleted === 1) continue;
				let at = history.length - 1;
				while (at >= 0 && !rendersRow(history[at] as LLMMessage, row)) at--;
				// R-ET98: only move matched text triggers out of history; unmatched block/image triggers stay in history so they are not sent twice.
				if (at !== -1) {
					history.splice(at, 1);
					triggers.push(message_id);
				}
			}
			return { kind: "render", history, triggers };
		};
		if (noHistory) return render();
		const latest = findLatestSessionTurnByThread(db, payload.thread_id);
		const ledger = latest ? await store.readLedger(latest.session_id).catch(() => null) : null;
		const decision = decideResume(
			buildResumeState(db, {
				threadId: payload.thread_id,
				localSiteId: siteId,
				routeId: payload.route_id,
				runUsesHistory: true,
				...ledgerIds,
				ledger,
			}),
		);
		if (!decision.resume || !ledger) return render();
		const held = new Set(ledger.messages.map((m) => m.id));
		const unheld = payload.context.history_sources
			.filter((s) => SHOWN_USES.has(s.use ?? "message") && !held.has(s.id))
			.map((s) => s.id);
		return { kind: "resume", sessionId: decision.sessionId, unheld };
	}

	/** R-ET97, R-ET99: the first prompt of the turn. */
	function firstPrompt(payload: ExternalNotifyWakeupPayload, plan: SessionPlan): string {
		const varying = varyingText(payload.context.varying);
		const lead = plan.kind === "resume" ? plan.unheld : plan.triggers;
		if (lead.length === 0) return varying;
		const messages = lead.flatMap((id) => {
			const row = findMessageById(db, id);
			if (!row || row.deleted === 1) return [];
			return [`<message role="${row.role}">\n${row.content}\n</message>`];
		});
		if (messages.length === 0) return varying;
		const since = `<thread-messages-since-last-turn>\n${messages.join("\n")}\n</thread-messages-since-last-turn>`;
		return varying === "" ? since : `${since}\n\n${varying}`;
	}

	async function runTurn(
		entry: ActiveTurn,
		payload: ExternalNotifyWakeupPayload,
		held: HeldWork[],
		noHistory: boolean,
		runId: string,
	): Promise<void> {
		const threadId = payload.thread_id;
		const modelId = payload.model;
		const tools = wakeTools(payload);
		const rules = splitRules(payload.context.identity);
		const ruleFiles = rules.files.slice(1).map((f) => ({
			path: `${AGY_CONFIG_DIR}/rules/${f.name}`,
			content: f.content,
		}));
		const store = createStore(runId);
		const ledgerIds = {
			identityHash: hashRepeatedText(payload.context.identity),
			credentialId: options.credentialId(),
			fileReadScope: JSON.stringify(payload.file_read_scope),
		};

		// Before anything starts, and before the `open` record names a new session.
		const plan = await planSession(payload, store, noHistory, ledgerIds);
		if (entry.stopped) return;
		if (plan.kind === "resume") entry.sent.push(...plan.unheld);

		const produced: string[] = [];
		let reply = "";
		let sessionId: string | null = null;

		const runner = new AgyTurnRunner({
			runId,
			modelId,
			timers,
			killGate: options.killGate,
			login: options.login,
			loginTexts: options.loginTexts,
			harnessConfig: { tools, files: ruleFiles },
			writeConfig: (config) => writeConfig(runId, config),
			openBridge: async (config, work) => {
				const bridge = createBridge(config.token, work);
				let detach: () => void = () => {};
				let prompt: BridgePrompt;
				let dispatcher: AgyTurnDispatcher | null = null;
				try {
					detach = await options.attachBridge(bridge);
					dispatcher = options.dispatcher({
						threadId,
						modelId,
						ownerUserId: payload.owner_user_id,
						agent: payload.agent,
						tools,
						fileReadScope: payload.file_read_scope,
						taskId: payload.task_id ?? null,
					});
					await dispatcher.open?.();
					prompt = bridge.openPrompt({ dispatcher, modelId, tools });
				} catch (error) {
					await dispatcher?.close?.().catch(() => {});
					await bridge.close().catch(() => {});
					detach();
					throw error;
				}
				const opened = dispatcher;
				return {
					// R-ET133: closing cancels the turn's non-detached calls and waits for them.
					close: async () => {
						try {
							await prompt.close();
						} finally {
							try {
								// The settled calls' workspace edits are saved before the bridge goes.
								await opened.close?.();
							} finally {
								try {
									await bridge.close();
								} finally {
									detach();
								}
							}
						}
					},
				};
			},
			startHarness: (config) =>
				startHarness(
					{
						guest,
						runId,
						agentsMd: rules.files[0]?.content ?? "",
						ephemeral: noHistory,
						timers,
					},
					config,
				),
			openSession: async (harness) => {
				const acp = harness as AgyAcpTurnHarness;
				let resumeSessionId: string;
				if (plan.kind === "resume") {
					resumeSessionId = plan.sessionId;
				} else {
					const rendered = renderSession(
						{
							stable: payload.context.stable,
							...(payload.context.project && { project: payload.context.project }),
							history: plan.history,
							...(rules.overflow !== "" && { identityOverflow: rules.overflow }),
						},
						{ cwd: acp.cwd },
					);
					await store.writeRenderedSession(rendered, {
						sources: payload.context.history_sources.map((s) => ({
							id: s.id,
							contentHash: s.content_hash,
							use: s.use ?? "message",
						})),
						repeated: { known: true, keys: payload.repeated.keys },
						// R-ET106: without these the session never resumes.
						repeatedHashes: payload.repeated.hashes,
						...ledgerIds,
					});
					resumeSessionId = rendered.sessionId;
				}
				const opened = await acp.openSession({
					resumeSessionId,
					model: modelId,
					thinkingLevel: payload.thinking_level,
				});
				if (opened.models.length > 0) options.onModelsDiscovered?.(opened.models);
				sessionId = opened.sessionId;
				return opened.sessionId;
			},
			openTurn: (sid) => {
				if (entry.stopped) return null;
				const turnId = openExternalTurn(
					db,
					held,
					{
						thread_id: threadId,
						task_id: payload.task_id ?? null,
						model_id: modelId,
						route_id: payload.route_id,
						session_id: sid,
					},
					siteId,
				);
				entry.turnId = turnId;
				return turnId;
			},
			endTurn: (turnId, end) => {
				let finalMessageId: string | null = null;
				if (reply.trim() !== "") {
					finalMessageId = insertThreadMessage(
						db,
						{
							threadId,
							role: "assistant",
							content: serializeAssistantText(reply),
							hostOrigin: siteId,
							modelId,
						},
						siteId,
					);
					produced.push(finalMessageId);
				}
				// R-ET167: a harness that exited ends the turn aborted, with its notice.
				if (end.stopReason === "harness-exited") {
					abortEndedHarnessTurn(db, turnId, { siteId });
					return;
				}
				endExternalTurn(
					db,
					turnId,
					{ status: end.status, prompts: end.prompts, final_message_id: finalMessageId },
					siteId,
				);
			},
			createRecorder: (sid) =>
				new HarnessToolRecorder({
					db,
					siteId,
					threadId,
					sessionId: sid,
					modelId,
					onStored: (id) => produced.push(id),
				}),
			sessionAffected: () => options.sessionAffected?.(threadId) ?? false,
			onText: (kind, chunk) => {
				if (kind === "text") reply += chunk;
				options.onText?.(threadId, kind, chunk);
			},
		});
		entry.runner = runner;

		let result: Awaited<ReturnType<AgyTurnRunner["run"]>>;
		try {
			result = await runner.run(firstPrompt(payload, plan));
		} catch (error) {
			// R-ET167: a record left open by a failed run ends aborted with its notice.
			if (entry.turnId !== null) abortEndedHarnessTurn(db, entry.turnId, { siteId });
			throw error;
		}
		if (result.status !== "ok" || noHistory || sessionId === null) return;
		try {
			await store.appendToLedger(sessionId, ledgerEntries([...entry.sent, ...produced]));
		} catch (error) {
			// A ledger that misses what the turn sent would resend it: render next time.
			await store.deleteLedger(sessionId).catch(() => {});
			options.logger?.warn("[antigravity] the session ledger could not be extended", {
				threadId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	return {
		/** R-ET143 to R-ET146: runs the wake's turn; settles once it is over. */
		async start(wake: {
			wakeId: string;
			payload: ExternalNotifyWakeupPayload;
			held: HeldWork[];
		}): Promise<void> {
			const { wakeId, payload, held } = wake;
			const noHistory = runsWithoutHistory(payload);
			const runId = noHistory ? wakeId : payload.thread_id;
			if (active.has(wakeId)) throw new Error(`external wake ${wakeId} is already running`);
			if (!noHistory && byThread.has(payload.thread_id)) {
				throw new Error(`an external turn is already running for thread ${payload.thread_id}`);
			}
			const entry: ActiveTurn = {
				wakeId,
				threadId: noHistory ? null : payload.thread_id,
				runner: null,
				turnId: null,
				stopped: false,
				sent: [],
				done: Promise.resolve(),
			};
			active.set(wakeId, entry);
			if (entry.threadId !== null) byThread.set(entry.threadId, entry);
			entry.done = runTurn(entry, payload, held, noHistory, runId).finally(() => {
				active.delete(wakeId);
				if (entry.threadId !== null && byThread.get(entry.threadId) === entry) {
					byThread.delete(entry.threadId);
				}
			});
			await entry.done;
		},

		/**
		 * R-ET73: stops the wake's turn and resolves true once it ended; false when
		 * no turn of that wake and record runs here. A stop before the record opened
		 * keeps it from opening, so no prompt is sent.
		 */
		async stop(target: { wakeId: string; turnId: string }): Promise<boolean> {
			const entry = active.get(target.wakeId);
			if (!entry) return false;
			if (entry.turnId !== null && entry.turnId !== target.turnId) return false;
			entry.stopped = true;
			entry.runner?.cancel();
			await entry.done.catch(() => {});
			return true;
		},

		/** R-ET155: a message for a thread whose turn runs here. */
		steer(threadId: string, message: AgyWakeSteer): AgyWakeSteerResult {
			const entry = byThread.get(threadId);
			if (!entry?.runner) return { accepted: false, reason: "not-running" };
			const result = entry.runner.steer({ text: message.text, modelId: message.modelId });
			if (result.accepted && message.messageId !== undefined) entry.sent.push(message.messageId);
			return result;
		},

		/** Turns running here, started or still starting. */
		activeCount(): number {
			return active.size;
		},

		/** The end of the thread's running turn here, or null when none runs (R-ET112). */
		runningTurn(threadId: string): Promise<void> | null {
			const entry = byThread.get(threadId);
			return entry ? entry.done.catch(() => {}) : null;
		},

		/** Settles once no turn runs here (`AgyLoginHarnesses.waitForOpenTurns`). */
		async waitForOpenTurns(): Promise<void> {
			while (active.size > 0) {
				await Promise.allSettled([...active.values()].map((e) => e.done));
			}
		},
	};
}
