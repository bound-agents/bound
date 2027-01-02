/**
 * #1085 piece 14f-d: the route host's external-turn provider for Antigravity
 * (2026-12-29-antigravity-external-turns.md R-ET91, R-ET97, R-ET99, R-ET105 to
 * R-ET108, R-ET133, R-ET143 to R-ET146, R-ET155, R-ET167, R-ET168).
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	claimLocalDurableWork,
	createDatabase,
	type HeldWork,
	insertDurableWork,
} from "@bound/core";
import { type ExternalNotifyWakeupPayload, externalNotifyWakeupPayloadSchema } from "@bound/shared";
import { decodeSession } from "../../agy-session/decode";
import {
	type AgySessionLedger,
	type LedgerMessage,
	ledgerAppend,
	ledgerFromRender,
} from "../../agy-session/ledger";
import type { AgyRenderedSession } from "../../agy-session/render";
import type { AgyRenderLedgerInfo } from "../../agy-session/store";
import { hashStoredRow } from "../../context-assembly";
import { hashRepeatedText } from "../../external-wake-checks";
import { AgyKillGate } from "../cancel";
import type {
	AgyAcpTurnHarness,
	AgyTurnHarnessGuest,
	AgyTurnHarnessOptions,
} from "../harness-adapter";
import type { AgyTurnEvent, AgyTurnPromptResult } from "../runner";
import { type AgyWakeHandlerOptions, createAgyWakeHandler } from "../wake-handler";
import { FakeTimers, flush } from "./fake-timers";

const SITE = "route-host";
const THREAD = "thread-1";
const MODEL = "gemini-4-neon";
const ROUTE = "route-host:antigravity:gemini-4-neon";
const T0 = Date.UTC(2027, 0, 1, 12, 0, 0);
const iso = (s: number) => new Date(T0 + s * 1000).toISOString();

interface Pending {
	text: string;
	resolve: (r: AgyTurnPromptResult) => void;
	reject: (e: Error) => void;
}

class FakeHarness implements AgyAcpTurnHarness {
	readonly cwd = "/run/bound/external/x";
	readonly sessions: Array<{
		resumeSessionId: string | null;
		model: string;
		thinkingLevel: string;
	}> = [];
	readonly prompts: Pending[] = [];
	sink: ((e: AgyTurnEvent) => void) | null = null;
	cancels = 0;
	kills = 0;
	resolveOnCancel = false;
	readonly processes = { kill: async () => {}, confirmGone: async () => true };
	async openSession(r: { resumeSessionId: string | null; model: string; thinkingLevel: string }) {
		this.sessions.push(r);
		return {
			sessionId: r.resumeSessionId ?? "fresh",
			applied: { model: r.model, thoughtLevel: r.thinkingLevel },
			models: [],
		};
	}
	prompt(_sessionId: string, text: string): Promise<AgyTurnPromptResult> {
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
		for (const p of this.prompts) p.reject(new Error("harness exited"));
	}
	emit(e: AgyTurnEvent): void {
		this.sink?.(e);
	}
	answer(i: number): void {
		this.prompts[i]?.resolve({
			stopReason: "end_turn",
			usage: { inputTokens: 10, outputTokens: 2 },
		});
	}
}

class FakeStore {
	readonly ledgers = new Map<string, AgySessionLedger>();
	readonly rendered: Array<{ sessionId: string; bytes: Uint8Array; info: AgyRenderLedgerInfo }> =
		[];
	readonly reads: string[] = [];
	readonly appended: Array<{ sessionId: string; added: LedgerMessage[] }> = [];
	readonly deleted: string[] = [];
	failAppend = false;
	async readLedger(id: string): Promise<AgySessionLedger | null> {
		this.reads.push(id);
		return this.ledgers.get(id) ?? null;
	}
	async writeRenderedSession(
		session: AgyRenderedSession,
		info: AgyRenderLedgerInfo,
	): Promise<AgySessionLedger> {
		this.rendered.push({ sessionId: session.sessionId, bytes: session.bytes, info });
		const ledger = ledgerFromRender({ sessionId: session.sessionId, ...info });
		this.ledgers.set(session.sessionId, ledger);
		return ledger;
	}
	async appendToLedger(
		id: string,
		added: readonly LedgerMessage[],
	): Promise<AgySessionLedger | null> {
		this.appended.push({ sessionId: id, added: [...added] });
		if (this.failAppend) throw new Error("ledger write failed");
		const ledger = this.ledgers.get(id);
		if (!ledger) return null;
		const next = ledgerAppend(ledger, added);
		this.ledgers.set(id, next);
		return next;
	}
	async deleteLedger(id: string): Promise<void> {
		this.deleted.push(id);
		this.ledgers.delete(id);
	}
}

let db: Database;
let at = 10;

function message(id: string, role: string, content: string): void {
	at++;
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, 'local', 0)",
		[id, THREAD, role, content, iso(at), iso(at)],
	);
}

function rowHash(id: string): string {
	const row = db
		.query<{ role: string; tool_name: string | null; content: string }, [string]>(
			"SELECT role, tool_name, content FROM messages WHERE id = ?",
		)
		.get(id);
	if (!row) throw new Error(`no message ${id}`);
	return hashStoredRow(row);
}

/** Every live thread message, oldest first, as `history_sources`; `use` per ID, else `message`. */
function sources(
	use: Record<string, string> = {},
): Array<{ id: string; content_hash: string; use: string }> {
	return db
		.query<{ id: string }, [string]>(
			"SELECT id FROM messages WHERE thread_id = ? AND deleted = 0 ORDER BY created_at, rowid",
		)
		.all(THREAD)
		.map((r) => ({ id: r.id, content_hash: rowHash(r.id), use: use[r.id] ?? "message" }));
}

type Wake = ExternalNotifyWakeupPayload;

/** What the starting host's wake carries once the route host parsed it. */
const parsed = (w: Wake): Wake =>
	externalNotifyWakeupPayloadSchema.parse(JSON.parse(JSON.stringify(w)));

const since = (...texts: string[]) =>
	`<thread-messages-since-last-turn>\n${texts.map((t) => `<message role="user">\n${t}\n</message>`).join("\n")}\n</thread-messages-since-last-turn>`;

const alertCount = () =>
	db
		.query<{ n: number }, [string]>(
			"SELECT count(*) AS n FROM messages WHERE thread_id = ? AND role = 'alert'",
		)
		.get(THREAD)?.n;

function wake(over: Partial<Wake> = {}): Wake {
	return {
		thread_id: THREAD,
		model: MODEL,
		route_id: ROUTE,
		thinking_level: "high",
		triggers: [{ message_id: "m1" }],
		trigger_count: 1,
		repeated: {
			known: true,
			keys: ["memory:mem-1"],
			hashes: { "memory:mem-1": { value: hashRepeatedText("PINNED") } },
		},
		owner_user_id: "u",
		agent: { kind: "main" },
		tools: [{ name: "memory", description: "m", parameters: { type: "object", properties: {} } }],
		file_read_scope: ["u"],
		context: {
			identity: "You are Bound.",
			stable: "STABLE",
			project: null,
			history: [{ kind: "inline", message: { role: "user", content: "hello" } }],
			history_sources: sources(),
			varying: "VARYING",
		},
		...over,
	} as Wake;
}

function claim(wakeId: string, payload: Wake): HeldWork {
	insertDurableWork(db, {
		id: wakeId,
		target_site_id: SITE,
		kind: "notify_wakeup",
		payload: JSON.stringify(payload),
		idempotency_key: `notify:${wakeId}`,
		source_site: "starter",
	});
	const row = claimLocalDurableWork(db, SITE, "notify_wakeup");
	if (!row?.claim_token) throw new Error("nothing claimed");
	return { id: row.id, claimToken: row.claim_token };
}

async function until(cond: () => boolean): Promise<void> {
	for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 0));
	if (!cond()) throw new Error("condition never held");
}

beforeEach(() => {
	db = createDatabase(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	at = 10;
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES ('u', 'U', NULL, ?, ?, 0)",
		[iso(0), iso(0)],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, created_at, last_message_at, modified_at, deleted) VALUES (?, 'u', 'web', 'local', 0, 'T', NULL, NULL, ?, ?, ?, 0)",
		[THREAD, iso(0), iso(0), iso(0)],
	);
	db.run(
		"INSERT INTO semantic_memory (id, key, value, tier, source, created_at, modified_at, deleted) VALUES ('mem-1', 'k', 'PINNED', 'pinned', 'test', ?, ?, 0)",
		[iso(0), iso(0)],
	);
	message("m1", "user", "hello");
});
afterEach(() => db.close());

function setup(over: Partial<AgyWakeHandlerOptions> = {}) {
	const timers = new FakeTimers();
	const store = new FakeStore();
	const harnesses: FakeHarness[] = [];
	const starts: AgyTurnHarnessOptions[] = [];
	const tokens: string[] = [];
	const counts = { bridgeClosed: 0, detached: 0 };
	let gate: Promise<void> = Promise.resolve();
	const handler = createAgyWakeHandler({
		db,
		siteId: SITE,
		guest: {} as AgyTurnHarnessGuest,
		killGate: new AgyKillGate({ openPrompts: () => 0, restartGuest: async () => {}, timers }),
		login: { isLeader: true, stageFor: async () => {} },
		loginTexts: () => [],
		credentialId: () => "cred-1",
		dispatcher: () => ({ runInline: async () => ({ content: "", exitCode: 0, stored: false }) }),
		createBridge: (token) => {
			tokens.push(token);
			return {
				openPrompt: () => ({ signal: new AbortController().signal, close: async () => {} }),
				close: async () => {
					counts.bridgeClosed++;
				},
			};
		},
		attachBridge: () => () => {
			counts.detached++;
		},
		startHarness: async (options) => {
			await gate;
			starts.push(options);
			const h = new FakeHarness();
			harnesses.push(h);
			return h;
		},
		writeConfig: async () => {},
		createStore: () => store,
		timers,
		...over,
	});
	return {
		handler,
		store,
		harnesses,
		starts,
		tokens,
		counts,
		holdStart(): () => void {
			let release = () => {};
			gate = new Promise((r) => {
				release = r;
			});
			return release;
		},
		last: () => harnesses[harnesses.length - 1] as FakeHarness,
	};
}

/** Runs one whole turn that answers "reply" and returns its assistant message ID. */
async function completeTurn(t: ReturnType<typeof setup>, wakeId: string, payload: Wake) {
	const held = claim(wakeId, payload);
	const done = t.handler.start({ wakeId, payload, held: [held] });
	const before = t.harnesses.length;
	await until(() => t.harnesses.length > before && t.last().prompts.length === 1);
	const h = t.last();
	h.emit({ type: "text", text: `reply to ${wakeId}` });
	h.answer(0);
	await done;
	return h;
}

const turnRow = (id: string) =>
	db
		.query<{ status: string; session_id: string; host_origin: string }, [string]>(
			"SELECT status, session_id, host_origin FROM turns WHERE id = ?",
		)
		.get(id);

const assistantIds = () =>
	db
		.query<{ id: string; content: string }, [string]>(
			"SELECT id, content FROM messages WHERE thread_id = ? AND role = 'assistant' ORDER BY rowid",
		)
		.all(THREAD);

describe("a first wake on a thread (R-ET91, R-ET105, R-ET106, R-ET143 to R-ET146)", () => {
	it("renders a session with the repeated hashes, opens the turn on its held work, and ends it", async () => {
		const t = setup();
		const payload = wake();
		const h = await completeTurn(t, "wake-1", payload);

		expect(t.starts[0]).toMatchObject({
			runId: THREAD,
			ephemeral: false,
			agentsMd: "You are Bound.",
		});
		expect(t.tokens[0]).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(t.store.rendered).toHaveLength(1);
		const rendered = t.store.rendered[0] as (typeof t.store.rendered)[number];
		expect(rendered.info.repeated).toEqual({ known: true, keys: ["memory:mem-1"] });
		expect(rendered.info.repeatedHashes).toEqual(payload.repeated.hashes);
		expect(rendered.info.sources).toEqual([
			{ id: "m1", contentHash: rowHash("m1"), use: "message" },
		]);
		// The rendered session is what the harness resumes (R-ET91).
		expect(h.sessions).toEqual([
			{ resumeSessionId: rendered.sessionId, model: MODEL, thinkingLevel: "high" },
		]);
		expect(h.prompts.map((p) => p.text)).toEqual([`${since("hello")}\n\nVARYING`]);

		const work = db
			.query<{ claim_state: string }, []>(
				"SELECT claim_state FROM durable_work WHERE id = 'wake-1'",
			)
			.get();
		expect(work?.claim_state).toBe("consumed");
		expect(turnRow("wake-1")).toEqual({
			status: "ok",
			session_id: rendered.sessionId,
			host_origin: SITE,
		});
		const replies = assistantIds();
		expect(replies.map((r) => r.content)).toEqual(["reply to wake-1"]);
		const reply = (replies[0] as { id: string }).id;
		const link = db
			.query<{ state: string; outcome: string }, []>(
				"SELECT state, outcome FROM external_wake_turns WHERE wake_id = 'wake-1'",
			)
			.get();
		expect(link?.state).toBe("finished");
		expect(link?.outcome).toContain(reply);

		// The render already holds m1; the turn adds what it produced.
		expect(t.store.appended).toEqual([
			{ sessionId: rendered.sessionId, added: [{ id: reply, contentHash: rowHash(reply) }] },
		]);
		expect(t.store.ledgers.get(rendered.sessionId)?.messages.map((m) => m.id)).toEqual([
			"m1",
			reply,
		]);
		expect(t.counts).toEqual({ bridgeClosed: 1, detached: 1 });
		expect(t.handler.activeCount()).toBe(0);
	});
});

describe("a later wake on the same thread (R-ET99, R-ET107)", () => {
	it("resumes the session whose ledger still matches, and sends what it does not hold", async () => {
		const t = setup();
		await completeTurn(t, "wake-1", wake());
		const first = (t.store.rendered[0] as { sessionId: string }).sessionId;
		message("m3", "user", "and then?");
		const h = await completeTurn(t, "wake-2", wake({ triggers: [{ message_id: "m3" }] }));

		expect(t.store.rendered).toHaveLength(1);
		expect(t.store.reads).toEqual([first]);
		expect(h.sessions[0]?.resumeSessionId).toBe(first);
		expect(h.prompts[0]?.text).toBe(
			'<thread-messages-since-last-turn>\n<message role="user">\nand then?\n</message>\n</thread-messages-since-last-turn>\n\nVARYING',
		);
		expect(turnRow("wake-2")).toMatchObject({ status: "ok", session_id: first });
		const ledger = t.store.ledgers.get(first) as AgySessionLedger;
		expect(ledger.messages.map((m) => m.id)).toContain("m3");
	});

	it("renders again when the held history changed since", async () => {
		const t = setup();
		await completeTurn(t, "wake-1", wake());
		db.run("UPDATE messages SET content = 'hello, edited' WHERE id = 'm1'");
		const h = await completeTurn(t, "wake-2", wake());
		expect(t.store.rendered).toHaveLength(2);
		expect(h.sessions[0]?.resumeSessionId).toBe(
			(t.store.rendered[1] as { sessionId: string }).sessionId,
		);
	});
});

describe("a run without history (R-ET108)", () => {
	it("runs under the wake's ID in an ephemeral layer and never resumes or extends a ledger", async () => {
		const t = setup();
		await completeTurn(t, "wake-1", wake());
		const reads = t.store.reads.length;
		const appended = t.store.appended.length;
		const h = await completeTurn(t, "wake-2", parsed(wake({ no_history: true })));

		expect(t.starts[1]).toMatchObject({ runId: "wake-2", ephemeral: true });
		expect(t.store.reads).toHaveLength(reads);
		expect(t.store.rendered).toHaveLength(2);
		const fresh = (t.store.rendered[1] as { sessionId: string }).sessionId;
		expect(h.sessions[0]?.resumeSessionId).toBe(fresh);
		expect(fresh).not.toBe((t.store.rendered[0] as { sessionId: string }).sessionId);
		expect(t.store.appended).toHaveLength(appended);
		expect(turnRow("wake-2")).toMatchObject({ status: "ok", session_id: fresh });
	});
});

describe("history sources by use (R-ET99)", () => {
	it("renders with each source's use, so the ledger holds no purge record as a message", async () => {
		message("m4", "user", "zz-purged-text");
		message("p1", "purge", JSON.stringify({ target_ids: ["m4"] }));
		const t = setup();
		const base = wake();
		const payload = parsed({
			...base,
			context: { ...base.context, history_sources: sources({ m4: "purged", p1: "purge-record" }) },
		});
		await completeTurn(t, "wake-1", payload);
		const rendered = t.store.rendered[0] as (typeof t.store.rendered)[number];
		expect(rendered.info.sources.map((s) => [s.id, s.use])).toEqual([
			["m1", "message"],
			["m4", "purged"],
			["p1", "purge-record"],
		]);
		const ledger = t.store.ledgers.get(rendered.sessionId) as AgySessionLedger;
		expect(ledger.messages.map((m) => m.id)).not.toContain("m4");
		expect(ledger.messages.map((m) => m.id)).not.toContain("p1");
		expect(ledger.purgeRecords).toEqual(["p1"]);
	});

	it("sends a resumed session no purge record, purged row or row not shown", async () => {
		const t = setup();
		await completeTurn(t, "wake-1", wake());
		const first = (t.store.rendered[0] as { sessionId: string }).sessionId;
		message("m4", "user", "zz-purged-text");
		message("p1", "purge", JSON.stringify({ target_ids: ["m4"], note: "zz-purge-record" }));
		message("m6", "user", "zz-not-shown");
		message("m5", "user", "next question");
		const base = wake({ triggers: [{ message_id: "m5" }] });
		const payload = parsed({
			...base,
			context: {
				...base.context,
				history_sources: sources({ m4: "purged", p1: "purge-record", m6: "not-shown" }),
			},
		});
		const h = await completeTurn(t, "wake-2", payload);

		expect(h.sessions[0]?.resumeSessionId).toBe(first);
		const text = h.prompts[0]?.text ?? "";
		expect(text).toBe(`${since("next question")}\n\nVARYING`);
		expect(text).not.toContain("zz-");
		const ledger = t.store.ledgers.get(first) as AgySessionLedger;
		expect(ledger.messages.map((m) => m.id)).toContain("m5");
		expect(ledger.messages.map((m) => m.id)).not.toContain("m4");
	});
});

describe("the triggering messages of a rendered session (R-ET97)", () => {
	it("leaves them out of the rendered history and puts them at the head of the first prompt", async () => {
		message("m2", "user", "the question");
		const t = setup();
		const base = wake({ triggers: [{ message_id: "m2" }] });
		const payload = parsed({
			...base,
			context: {
				...base.context,
				history: [
					{ kind: "inline", message: { role: "user", content: "hello" } },
					{
						kind: "inline",
						message: {
							role: "user",
							content: '<user-message sent="Jan 1, 12:00 UTC">\nthe question\n</user-message>',
						},
					},
				],
			},
		});
		const h = await completeTurn(t, "wake-1", payload);

		const rendered = t.store.rendered[0] as (typeof t.store.rendered)[number];
		const turns = JSON.stringify(decodeSession(rendered.bytes).turns);
		expect(turns).toContain("hello");
		expect(turns).not.toContain("the question");
		expect(h.prompts[0]?.text).toBe(`${since("the question")}\n\nVARYING`);
		const ledger = t.store.ledgers.get(rendered.sessionId) as AgySessionLedger;
		expect(ledger.messages.map((m) => m.id)).toContain("m2");
	});
});

describe("a harness that exits mid-turn (R-ET167, R-ET168)", () => {
	it("ends the turn aborted, settles its wake link and says once that it was interrupted", async () => {
		const t = setup();
		const payload = wake();
		const done = t.handler.start({ wakeId: "wake-1", payload, held: [claim("wake-1", payload)] });
		await until(() => t.harnesses.length === 1 && t.last().prompts.length === 1);
		t.last().prompts[0]?.reject(new Error("harness exited"));
		await done;

		expect(turnRow("wake-1")?.status).toBe("aborted");
		expect(alertCount()).toBe(1);
		const link = db
			.query<{ state: string }, []>(
				"SELECT state FROM external_wake_turns WHERE wake_id = 'wake-1'",
			)
			.get();
		expect(link?.state).toBe("finished");
		expect(t.store.appended).toEqual([]);
		expect(t.counts).toEqual({ bridgeClosed: 1, detached: 1 });
	});
});

describe("a ledger that cannot be extended", () => {
	it("is removed, so the next turn renders rather than resending what the session holds", async () => {
		const t = setup();
		t.store.failAppend = true;
		await completeTurn(t, "wake-1", wake());
		const first = (t.store.rendered[0] as { sessionId: string }).sessionId;
		expect(t.store.deleted).toEqual([first]);
		t.store.failAppend = false;
		await completeTurn(t, "wake-2", wake());
		expect(t.store.rendered).toHaveLength(2);
	});
});

describe("held work lost (R-ET144)", () => {
	it("returns without sending a prompt and writes no turn", async () => {
		const t = setup();
		const payload = wake();
		const held = claim("wake-1", payload);
		await t.handler.start({
			wakeId: "wake-1",
			payload,
			held: [{ id: held.id, claimToken: "not-the-token" }],
		});
		expect(t.last().prompts).toHaveLength(0);
		expect(t.last().kills).toBe(1);
		expect(turnRow("wake-1")).toBeNull();
		expect(t.counts.bridgeClosed).toBe(1);
		expect(t.store.appended).toEqual([]);
		expect(t.handler.activeCount()).toBe(0);
	});
});

describe("stop (R-ET73, R-ET160)", () => {
	it("cancels the running turn and resolves true once it ended", async () => {
		const t = setup();
		const payload = wake();
		const done = t.handler.start({ wakeId: "wake-1", payload, held: [claim("wake-1", payload)] });
		await until(() => t.harnesses.length === 1 && t.last().prompts.length === 1);
		t.last().resolveOnCancel = true;
		expect(await t.handler.stop({ wakeId: "wake-1", turnId: "other-turn" })).toBe(false);
		expect(await t.handler.stop({ wakeId: "wake-x", turnId: "wake-1" })).toBe(false);
		const stopped = await t.handler.stop({ wakeId: "wake-1", turnId: "wake-1" });
		expect(stopped).toBe(true);
		expect(t.last().cancels).toBeGreaterThan(0);
		expect(turnRow("wake-1")?.status).toBe("aborted");
		expect(t.handler.activeCount()).toBe(0);
		await done;
		expect(t.store.appended).toEqual([]);
	});

	it("a stop before the turn opened keeps it from opening", async () => {
		const t = setup();
		const release = t.holdStart();
		const payload = wake();
		const done = t.handler.start({ wakeId: "wake-1", payload, held: [claim("wake-1", payload)] });
		await flush();
		const stopped = t.handler.stop({ wakeId: "wake-1", turnId: "wake-1" });
		release();
		expect(await stopped).toBe(true);
		await done;
		expect(t.last().prompts).toHaveLength(0);
		expect(turnRow("wake-1")).toBeNull();
	});
});

describe("steer (R-ET155)", () => {
	it("forwards a message to the thread's running turn and records it in the ledger", async () => {
		const t = setup();
		const payload = wake();
		const done = t.handler.start({ wakeId: "wake-1", payload, held: [claim("wake-1", payload)] });
		await until(() => t.harnesses.length === 1 && t.last().prompts.length === 1);
		message("m9", "user", "also this");
		expect(t.handler.steer("thread-other", { text: "x", modelId: MODEL })).toEqual({
			accepted: false,
			reason: "not-running",
		});
		expect(t.handler.steer(THREAD, { text: "x", modelId: "other-model" })).toEqual({
			accepted: false,
			reason: "model-changed",
		});
		expect(t.handler.steer(THREAD, { text: "also this", modelId: MODEL, messageId: "m9" })).toEqual(
			{ accepted: true },
		);
		const h = t.last();
		expect(h.prompts.map((p) => p.text)).toEqual([`${since("hello")}\n\nVARYING`, "also this"]);
		h.answer(0);
		h.answer(1);
		await done;
		const added = (t.store.appended[0] as { added: LedgerMessage[] }).added.map((m) => m.id);
		expect(added).toContain("m9");
		expect(t.handler.steer(THREAD, { text: "late", modelId: MODEL })).toEqual({
			accepted: false,
			reason: "not-running",
		});
	});
});

describe("waitForOpenTurns", () => {
	it("settles once every running turn has ended", async () => {
		const t = setup();
		await t.handler.waitForOpenTurns();
		const payload = wake();
		const done = t.handler.start({ wakeId: "wake-1", payload, held: [claim("wake-1", payload)] });
		await until(() => t.harnesses.length === 1 && t.last().prompts.length === 1);
		expect(t.handler.activeCount()).toBe(1);
		let waited = false;
		void t.handler.waitForOpenTurns().then(() => {
			waited = true;
		});
		await flush();
		expect(waited).toBe(false);
		t.last().answer(0);
		await done;
		await flush();
		expect(waited).toBe(true);
		expect(t.handler.activeCount()).toBe(0);
	});

	it("refuses a second turn for a thread that has one running", async () => {
		const t = setup();
		const payload = wake();
		const done = t.handler.start({ wakeId: "wake-1", payload, held: [claim("wake-1", payload)] });
		await until(() => t.harnesses.length === 1 && t.last().prompts.length === 1);
		await expect(
			t.handler.start({ wakeId: "wake-2", payload, held: [{ id: "wake-2", claimToken: "t" }] }),
		).rejects.toThrow("already running");
		t.last().answer(0);
		await done;
	});

	it("exposes the end of a thread's running turn, and null when none runs (R-ET112)", async () => {
		const t = setup();
		expect(t.handler.runningTurn(THREAD)).toBeNull();
		const payload = wake();
		const done = t.handler.start({ wakeId: "wake-1", payload, held: [claim("wake-1", payload)] });
		await until(() => t.harnesses.length === 1 && t.last().prompts.length === 1);
		const running = t.handler.runningTurn(THREAD);
		expect(running).not.toBeNull();
		expect(t.handler.runningTurn("thread-other")).toBeNull();
		let ended = false;
		void running?.then(() => {
			ended = true;
		});
		await flush();
		expect(ended).toBe(false);
		t.last().answer(0);
		await done;
		await flush();
		expect(ended).toBe(true);
		expect(t.handler.runningTurn(THREAD)).toBeNull();
	});
});

describe("the bridge dispatcher and discovered models (R-ET27, R-ET116)", () => {
	it("builds each turn's dispatcher from its wake's thread, principal, agent, tools and read scope", async () => {
		const turns: unknown[] = [];
		const found: unknown[] = [];
		const t = setup({
			dispatcher: (turn) => {
				turns.push(turn);
				return { runInline: async () => ({ content: "", exitCode: 0, stored: false }) };
			},
			createBridge: () => ({
				openPrompt: () => ({ signal: new AbortController().signal, close: async () => {} }),
				close: async () => {},
			}),
			onModelsDiscovered: (models) => found.push(...models),
		});
		const payload = wake({ agent: { kind: "aux", id: "agent-7" }, file_read_scope: ["u", "v"] });
		await completeTurn(t, "wake-1", payload);
		expect(turns).toEqual([
			{
				threadId: THREAD,
				modelId: MODEL,
				ownerUserId: "u",
				agent: { kind: "aux", id: "agent-7" },
				tools: [
					{
						type: "function",
						function: {
							name: "memory",
							description: "m",
							parameters: { type: "object", properties: {} },
						},
					},
				],
				fileReadScope: ["u", "v"],
				taskId: null,
			},
		]);
		// The fake harness advertises no models: nothing is reported.
		expect(found).toEqual([]);
	});

	it("carries a task run's task id to its dispatcher (R-ET176)", async () => {
		const turns: Array<{ taskId?: string | null }> = [];
		const t = setup({
			dispatcher: (turn) => {
				turns.push(turn);
				return { runInline: async () => ({ content: "", exitCode: 0, stored: false }) };
			},
		});
		await completeTurn(t, "wake-1", wake({ task_id: "task-3" }));
		expect(turns.map((turn) => turn.taskId)).toEqual(["task-3"]);
	});

	it("opens the dispatcher before the prompt and closes it after the prompt's calls settle", async () => {
		const log: string[] = [];
		const t = setup({
			dispatcher: () => ({
				runInline: async () => ({ content: "", exitCode: 0, stored: false }),
				open: async () => void log.push("open"),
				close: async () => void log.push("close"),
			}),
			createBridge: () => ({
				openPrompt: () => {
					log.push("prompt");
					return {
						signal: new AbortController().signal,
						close: async () => void log.push("prompt-close"),
					};
				},
				close: async () => void log.push("bridge-close"),
			}),
		});
		await completeTurn(t, "wake-1", wake());
		expect(log).toEqual(["open", "prompt", "prompt-close", "close", "bridge-close"]);
	});

	it("reports the models a new session advertised", async () => {
		const found: unknown[] = [];
		const advertised = [
			{
				modelId: "gemini-4-neon",
				name: "Gemini Neon (High)",
				family: "Gemini Neon",
				level: "High",
			},
		];
		const t = setup({
			onModelsDiscovered: (models) => found.push(...models),
			startHarness: async () => {
				const h = new FakeHarness();
				const open = h.openSession.bind(h);
				h.openSession = async (r) => ({ ...(await open(r)), models: advertised });
				t.harnesses.push(h);
				return h;
			},
		});
		await completeTurn(t, "wake-1", wake());
		expect(found).toEqual(advertised);
	});
});
