/** Piece 13 step 8: the starting host's builder for an external wake (R-ET75 to R-ET79, R-ET106, R-ET113). */
import Database from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { tmpdir } from "node:os";
import {
	applyMetricsSchema,
	applySchema,
	getDurableWork,
	insertRow,
	readExternalWakeSend,
	setDurableWorkEventBus,
} from "@bound/core";
import {
	EXTERNAL_WAKE_MAX_PAYLOAD_BYTES,
	externalNotifyWakeupPayloadSchema,
	HLC_ZERO,
	SPOOL_TRANSFER_MAX_FRAME_BYTES,
	TypedEventEmitter,
} from "@bound/shared";
import { getConfirmedSyncWatermark, updatePeerCursor } from "@bound/sync";
import { assembleContext, frozenClock } from "../context-assembly";
import { buildAndQueueExternalWake, buildExternalWake } from "../external-wake-builder";
import { checkExternalWake, hashRepeatedText } from "../external-wake-checks";
import { redactMessage } from "../redaction";

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const THREAD = "thread-wb";
const USER = "user-wb";
const SUMMARY = "SUMMARY-TEXT of older messages.";
const iso = (o: number) => new Date(NOW + o).toISOString();

let dbs: Database[] = [];
afterEach(() => {
	for (const db of dbs) db.close();
	dbs = [];
});

function seed(summary: string | null): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	dbs.push(db);
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, 'P', NULL, ?, ?, 0)",
		[USER, iso(-86_400_000), iso(-86_400_000)],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'local', 0, 'P', ?, ?, ?, ?, ?, 0)",
		[THREAD, USER, summary, summary ? iso(-3_000_000) : null, iso(-86_400_000), iso(0), iso(0)],
	);
	db.run(
		"INSERT INTO semantic_memory (id, key, value, tier, source, created_at, modified_at, deleted) VALUES ('mem-pin', 'pin-key', 'PINNED-BODY', 'pinned', 'test', ?, ?, 0)",
		[iso(-90_000_000), iso(-90_000_000)],
	);
	return db;
}

function msg(db: Database, id: string, role: string, content: string, o: number, thread = THREAD) {
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, 'local', 0)",
		[id, thread, role, content, iso(o), iso(o)],
	);
}

/** Another live thread of the same user, with one message. */
function sibling(db: Database, title: string, summary: string | null) {
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, created_at, last_message_at, modified_at, deleted) VALUES ('thread-sib', ?, 'web', 'local', 0, ?, ?, ?, ?, ?, ?, 0)",
		[USER, title, summary, summary ? iso(-2000) : null, iso(-86_000_000), iso(-2000), iso(-2000)],
	);
	msg(db, "sib-1", "user", "sibling message", -3000, "thread-sib");
}

const assemble = (db: Database, extra: Partial<Parameters<typeof assembleContext>[0]> = {}) =>
	assembleContext({
		db,
		threadId: THREAD,
		userId: USER,
		currentModel: "opus",
		hostName: "h",
		siteId: "site",
		clock: frozenClock(NOW),
		withParts: true,
		...extra,
	});

function buildInput(
	assembled: Parameters<typeof buildExternalWake>[1]["assembled"],
	extra: Partial<Parameters<typeof buildExternalWake>[1]> = {},
): Parameters<typeof buildExternalWake>[1] {
	return {
		assembled,
		threadId: THREAD,
		model: "gemini-4-neon",
		routeId: "site-b:antigravity:gemini-4-neon",
		routeHostSiteId: "site-b",
		thinkingLevel: "high",
		triggers: [{ message_id: "m1" }],
		triggerCount: 1,
		ownerUserId: USER,
		agent: { kind: "main" },
		tools: [{ name: "memory" }],
		fileReadScope: "all",
		nowMs: NOW,
		confirmedWatermark: HLC_ZERO,
		...extra,
	};
}

function build(
	db: Database,
	assembled: Parameters<typeof buildExternalWake>[1]["assembled"],
	extra: Partial<Parameters<typeof buildExternalWake>[1]> = {},
) {
	return buildExternalWake(db, buildInput(assembled, extra));
}

describe("external wake builder (piece 13 step 8)", () => {
	it("builds a wake that passes the schema and the route host's checks", () => {
		const db = seed(null);
		msg(db, "m1", "user", "hello", -60_000);
		const r = assemble(db);
		const built = build(db, r, { triggerCount: 2 });
		if (!built.ok) throw new Error(built.reason);
		const parsed = externalNotifyWakeupPayloadSchema.safeParse(
			JSON.parse(JSON.stringify(built.wake)),
		);
		expect(parsed.success).toBe(true);
		if (!parsed.success) return;
		expect(checkExternalWake(db, parsed.data)).toBeNull();
		expect(parsed.data.trigger_count).toBe(2);
		expect(parsed.data.context.history_sources.map((s) => s.id)).toEqual(["m1"]);
		expect(parsed.data.context.history_sources.map((s) => s.use)).toEqual(["message"]);
		expect(parsed.data.no_history).toBe(false);
		expect(parsed.data.context.history.every((s) => s.kind === "inline")).toBe(true);
		expect(parsed.data.repeated).toEqual({
			known: true,
			keys: ["memory:mem-pin"],
			hashes: { "memory:mem-pin": { value: hashRepeatedText("PINNED-BODY") } },
		});
	});

	it("carries a run without history as no_history (R-ET108)", () => {
		const db = seed(null);
		msg(db, "m1", "user", "hello", -60_000);
		const built = build(db, assemble(db), { noHistory: true });
		if (!built.ok) throw new Error(built.reason);
		const parsed = externalNotifyWakeupPayloadSchema.parse(JSON.parse(JSON.stringify(built.wake)));
		expect(parsed.no_history).toBe(true);
	});

	it("carries each history source's use, a purge record included (R-ET99)", () => {
		const db = seed(null);
		msg(db, "m1", "user", "hello", -60_000);
		msg(db, "p1", "purge", JSON.stringify({ target_ids: ["m1"] }), -50_000);
		msg(db, "m2", "user", "after", -40_000);
		const r = assemble(db);
		const built = build(db, r);
		if (!built.ok) throw new Error(built.reason);
		const parsed = externalNotifyWakeupPayloadSchema.parse(JSON.parse(JSON.stringify(built.wake)));
		expect(parsed.context.history_sources.map((s) => [s.id, s.use])).toEqual(
			(r.parts?.historySources ?? []).map((s) => [s.id, s.use]),
		);
		expect(parsed.context.history_sources.find((s) => s.id === "p1")?.use).toBe("purge-record");
	});

	it("hashes only the summary for the thread's own summary", () => {
		const db = seed(SUMMARY);
		for (let i = 0; i < 40; i++)
			msg(
				db,
				`old-${i}`,
				i % 2 ? "assistant" : "user",
				`${"word ".repeat(400)}${i}`,
				-5e6 + i * 1000,
			);
		msg(db, "m1", "user", "latest", -1000);
		const r = assemble(db, { truncationTargetTokens: 14_000 });
		const built = build(db, r);
		if (!built.ok) throw new Error(built.reason);
		expect(built.wake.repeated.hashes[`thread:${THREAD}`]).toEqual({
			summary: hashRepeatedText(SUMMARY),
		});
	});

	it("builds a wake for an own summary with quotes, markup, newlines and non-ASCII text", () => {
		const odd = `He said "stop" & 'go' <b>now</b>\n\n  indented line\n\tTab 日本語 émoji 🚉 \\ end  `;
		const db = seed(odd);
		for (let i = 0; i < 40; i++)
			msg(
				db,
				`old-${i}`,
				i % 2 ? "assistant" : "user",
				`${"word ".repeat(400)}${i}`,
				-5e6 + i * 1000,
			);
		msg(db, "m1", "user", "latest", -1000);
		const r = assemble(db, { truncationTargetTokens: 14_000 });
		expect(r.parts?.summaryIndex).toBeDefined();
		const built = build(db, r);
		if (!built.ok) throw new Error(built.reason);
		expect(built.wake.repeated.hashes[`thread:${THREAD}`]).toEqual({
			summary: hashRepeatedText(odd),
		});
		expect(checkExternalWake(db, built.wake)).toBeNull();
	});

	it("hashes summary and title for another thread's quoted summary", () => {
		const db = seed(null);
		sibling(db, 'Sibling "T" & <x>', "SIB-SUMMARY 日本");
		msg(db, "m1", "user", "hello", -60_000);
		const r = assemble(db);
		const quoted = [...r.promptSources.summaries, ...r.tailSources.summaries];
		expect(quoted.map((q) => q.threadId)).toContain("thread-sib");
		const built = build(db, r);
		if (!built.ok) throw new Error(built.reason);
		expect(built.wake.repeated.hashes["thread:thread-sib"]).toEqual({
			summary: hashRepeatedText("SIB-SUMMARY 日本"),
			title: hashRepeatedText('Sibling "T" & <x>'),
		});
		expect(checkExternalWake(db, built.wake)).toBeNull();
		db.run("UPDATE threads SET title = 'Renamed' WHERE id = 'thread-sib'");
		expect(checkExternalWake(db, built.wake)?.reason).toBe("stale");
	});

	it("builds no wake when a quoted summary was rewritten after assembly", () => {
		const db = seed(null);
		sibling(db, "Sibling", "SIB-SUMMARY");
		msg(db, "m1", "user", "hello", -60_000);
		const r = assemble(db);
		db.run("UPDATE threads SET summary = 'NEW', summary_through = ? WHERE id = 'thread-sib'", [
			iso(-500),
		]);
		expect(build(db, r)).toEqual({ ok: false, reason: "repeated_changed" });
	});

	it("builds no wake for a thread key with nothing shown to hash", () => {
		const db = seed(null);
		sibling(db, "Sibling", null);
		msg(db, "m1", "user", "hello", -60_000);
		const r = assemble(db);
		if (!r.parts?.repeated.known) throw new Error("parts missing");
		const parts = { ...r.parts, repeated: { known: true as const, keys: ["thread:thread-sib"] } };
		const tailSources = { ...r.tailSources, titles: [] };
		expect(build(db, { ...r, parts, tailSources })).toEqual({
			ok: false,
			reason: "repeated_changed",
		});
	});

	it("builds no wake when a quoted summary's thread had a message redacted after assembly", () => {
		const db = seed(null);
		sibling(db, "Sibling", "SIB-SUMMARY");
		msg(db, "m1", "user", "hello", -60_000);
		const r = assemble(db);
		// Only the redaction mark changes: summary, summary_through and title stay.
		db.run("UPDATE messages SET content = '[redacted]' WHERE id = 'sib-1'");
		expect(build(db, r)).toEqual({ ok: false, reason: "repeated_changed" });
	});

	it("hashes only the title for a thread shown by title alone", () => {
		const db = seed(null);
		sibling(db, "Digest Title é", null);
		msg(db, "m1", "user", "hello", -60_000);
		const r = assemble(db);
		expect(r.tailSources.titles?.map((t) => t.threadId)).toContain("thread-sib");
		const built = build(db, r);
		if (!built.ok) throw new Error(built.reason);
		expect(built.wake.repeated.hashes["thread:thread-sib"]).toEqual({
			title: hashRepeatedText("Digest Title é"),
		});
		expect(checkExternalWake(db, built.wake)).toBeNull();
		db.run("UPDATE threads SET title = 'Renamed' WHERE id = 'thread-sib'");
		expect(build(db, r)).toEqual({ ok: false, reason: "repeated_changed" });
	});

	it("builds no wake when the repeated sources are unknown", () => {
		const db = seed(null);
		msg(db, "m1", "user", "hello", -60_000);
		const r = assemble(db);
		if (!r.parts) throw new Error("parts missing");
		const built = build(db, { ...r, parts: { ...r.parts, repeated: { known: false } } });
		expect(built).toEqual({ ok: false, reason: "repeated_unknown" });
	});

	it("builds no wake without parts", () => {
		const db = seed(null);
		msg(db, "m1", "user", "hello", -60_000);
		const r = assemble(db, { withParts: false });
		expect(build(db, r)).toEqual({ ok: false, reason: "no_parts" });
	});

	it("builds no wake when a repeated memory changed after assembly", () => {
		const db = seed(null);
		msg(db, "m1", "user", "hello", -60_000);
		const r = assemble(db);
		db.run("UPDATE semantic_memory SET value = 'NEW', modified_at = ? WHERE id = 'mem-pin'", [
			iso(1),
		]);
		expect(build(db, r)).toEqual({ ok: false, reason: "repeated_changed" });
	});

	it("builds no wake when a repeated memory was deleted after assembly", () => {
		const db = seed(null);
		msg(db, "m1", "user", "hello", -60_000);
		const r = assemble(db);
		db.run("UPDATE semantic_memory SET deleted = 1 WHERE id = 'mem-pin'");
		expect(build(db, r)).toEqual({ ok: false, reason: "repeated_changed" });
	});

	it("builds no wake when the own summary was rewritten after assembly", () => {
		const db = seed(SUMMARY);
		for (let i = 0; i < 40; i++)
			msg(
				db,
				`old-${i}`,
				i % 2 ? "assistant" : "user",
				`${"word ".repeat(400)}${i}`,
				-5e6 + i * 1000,
			);
		msg(db, "m1", "user", "latest", -1000);
		const r = assemble(db, { truncationTargetTokens: 14_000 });
		db.run("UPDATE threads SET summary = 'REWRITTEN' WHERE id = ?", [THREAD]);
		expect(build(db, r)).toEqual({ ok: false, reason: "repeated_changed" });
	});

	it("builds no wake when a history message was edited after assembly", () => {
		const db = seed(null);
		msg(db, "m1", "user", "hello", -60_000);
		const r = assemble(db);
		db.run("UPDATE messages SET content = 'edited' WHERE id = 'm1'");
		expect(build(db, r)).toEqual({ ok: false, reason: "history_changed" });
	});

	it("builds no wake when a history message was deleted after assembly", () => {
		const db = seed(null);
		msg(db, "m1", "user", "hello", -60_000);
		const r = assemble(db);
		db.run("UPDATE messages SET deleted = 1 WHERE id = 'm1'");
		expect(build(db, r)).toEqual({ ok: false, reason: "history_changed" });
	});

	it("is refused by the route host after a repeated memory changes", () => {
		const db = seed(null);
		msg(db, "m1", "user", "hello", -60_000);
		const built = build(db, assemble(db));
		if (!built.ok) throw new Error(built.reason);
		db.run("UPDATE semantic_memory SET value = 'NEW' WHERE id = 'mem-pin'");
		expect(checkExternalWake(db, built.wake)?.reason).toBe("stale");
	});

	const longHistory = (db: Database) => {
		for (let i = 0; i < 40; i++)
			msg(
				db,
				`old-${i}`,
				i % 2 ? "assistant" : "user",
				`${"word ".repeat(400)}${i}`,
				-5e6 + i * 1000,
			);
		msg(db, "m1", "user", "latest", -1000);
	};

	it("builds no wake when the own summary was shortened after assembly", () => {
		const db = seed("First part. Second part.");
		longHistory(db);
		const r = assemble(db, { truncationTargetTokens: 14_000 });
		expect(r.parts?.summaryIndex).toBeDefined();
		// The marker still contains the shorter text; the wake would carry "Second part.".
		db.run("UPDATE threads SET summary = 'First part.' WHERE id = ?", [THREAD]);
		expect(build(db, r)).toEqual({ ok: false, reason: "repeated_changed" });
	});

	// The sibling's title also shows in the digest; drop that so only the quote repeats it.
	const quoteOnly = (r: ReturnType<typeof assemble>) => ({
		...r,
		promptSources: { ...r.promptSources, titles: [] },
		tailSources: { ...r.tailSources, titles: [] },
	});

	it("builds no wake when a quoted summary's thread was renamed after assembly", () => {
		const db = seed(null);
		sibling(db, "Sibling", "SIB-SUMMARY");
		msg(db, "m1", "user", "hello", -60_000);
		const r = quoteOnly(assemble(db));
		expect(build(db, r).ok).toBe(true);
		db.run("UPDATE threads SET title = 'Renamed' WHERE id = 'thread-sib'");
		expect(build(db, r)).toEqual({ ok: false, reason: "repeated_changed" });
	});

	it("builds no wake when a quoted summary's title was erased after assembly", () => {
		const db = seed(null);
		sibling(db, "Sibling", "SIB-SUMMARY");
		msg(db, "m1", "user", "hello", -60_000);
		const r = quoteOnly(assemble(db));
		db.run("UPDATE threads SET title = NULL WHERE id = 'thread-sib'");
		expect(build(db, r)).toEqual({ ok: false, reason: "repeated_changed" });
	});

	it("builds no wake when a quoted summary's thread was deleted after assembly", () => {
		const db = seed(null);
		sibling(db, "Sibling", "SIB-SUMMARY");
		msg(db, "m1", "user", "hello", -60_000);
		const r = assemble(db);
		db.run("UPDATE threads SET deleted = 1 WHERE id = 'thread-sib'");
		expect(build(db, r)).toEqual({ ok: false, reason: "repeated_changed" });
	});

	const emptySummarySibling = (db: Database, title: string | null) => {
		sibling(db, title ?? "x", null);
		db.run(
			"UPDATE threads SET title = ?, summary = '', summary_through = ? WHERE id = 'thread-sib'",
			[title, iso(-2000)],
		);
	};

	it("treats a quoted empty summary as no summary and hashes only its title", () => {
		const db = seed(null);
		emptySummarySibling(db, "Sibling");
		msg(db, "m1", "user", "hello", -60_000);
		const r = assemble(db);
		const quoted = [...r.promptSources.summaries, ...r.tailSources.summaries];
		expect(quoted.map((q) => q.threadId)).toContain("thread-sib");
		const built = build(db, r);
		if (!built.ok) throw new Error(built.reason);
		expect(built.wake.repeated.hashes["thread:thread-sib"]).toEqual({
			title: hashRepeatedText("Sibling"),
		});
		expect(checkExternalWake(db, built.wake)).toBeNull();
	});

	it("lists no key for a quoted empty summary of an untitled thread", () => {
		const db = seed(null);
		emptySummarySibling(db, null);
		msg(db, "m1", "user", "hello", -60_000);
		const r = assemble(db);
		const quoted = [...r.promptSources.summaries, ...r.tailSources.summaries];
		expect(quoted.map((q) => q.threadId)).toContain("thread-sib");
		const built = build(db, r);
		if (!built.ok) throw new Error(built.reason);
		expect(built.wake.repeated.keys).not.toContain("thread:thread-sib");
		expect(checkExternalWake(db, built.wake)).toBeNull();
	});
});

/** The same synced rows written to two databases through the change log. */
function pair(summary: string | null, longHistory: boolean) {
	const rows: Array<[string, Record<string, unknown>]> = [
		[
			"users",
			{
				id: USER,
				display_name: "P",
				platform_ids: null,
				first_seen_at: iso(-86_400_000),
				modified_at: iso(-86_400_000),
				deleted: 0,
			},
		],
		[
			"threads",
			{
				id: THREAD,
				user_id: USER,
				interface: "web",
				host_origin: "site-a",
				color: 0,
				title: "P",
				summary,
				summary_through: summary ? iso(-3_000_000) : null,
				created_at: iso(-86_400_000),
				last_message_at: iso(0),
				modified_at: iso(0),
				deleted: 0,
			},
		],
		[
			"threads",
			{
				id: "thread-sib",
				user_id: USER,
				interface: "web",
				host_origin: "site-a",
				color: 0,
				title: "Sibling",
				summary: "SIB-SUMMARY",
				summary_through: iso(-2000),
				created_at: iso(-86_000_000),
				last_message_at: iso(-2000),
				modified_at: iso(-2000),
				deleted: 0,
			},
		],
		[
			"semantic_memory",
			{
				id: "mem-pin",
				key: "pin-key",
				value: "PINNED-BODY",
				tier: "pinned",
				source: "test",
				created_at: iso(-90_000_000),
				modified_at: iso(-90_000_000),
				deleted: 0,
			},
		],
		[
			"agents",
			{
				id: "agent-1",
				name: "aux",
				persona: "p",
				tools: null,
				model_hint: null,
				retired_at: null,
				created_by_thread: null,
				created_at: iso(-1e6),
				modified_at: iso(-1e6),
				deleted: 0,
			},
		],
		[
			"messages",
			{
				id: "sib-1",
				thread_id: "thread-sib",
				role: "user",
				content: "sibling message",
				created_at: iso(-3000),
				modified_at: iso(-3000),
				host_origin: "site-a",
				deleted: 0,
			},
		],
	];
	const n = longHistory ? 40 : 3;
	for (let i = 0; i < n; i++)
		rows.push([
			"messages",
			{
				id: `old-${i}`,
				thread_id: THREAD,
				role: i % 2 ? "assistant" : "user",
				content: longHistory ? `${"word ".repeat(400)}${i}` : `old ${i} "q" & <a>`,
				created_at: iso(-5e6 + i * 1000),
				modified_at: iso(-5e6 + i * 1000),
				host_origin: "site-a",
				deleted: 0,
			},
		]);
	const latest = {
		id: "m1",
		thread_id: THREAD,
		role: "user",
		content: "latest",
		created_at: iso(-1000),
		modified_at: iso(-1000),
		host_origin: "site-a",
		deleted: 0,
	};
	const make = () => {
		const db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		dbs.push(db);
		for (const [table, row] of rows) insertRow(db, table as never, row as never, "site-a");
		return db;
	};
	const starting = make();
	const route = make();
	const { hlc } = starting.query("SELECT max(hlc) AS hlc FROM change_log").get() as { hlc: string };
	updatePeerCursor(starting, "site-b", { last_confirmed: hlc });
	// Written after the watermark, so it stays inline; the route host holds it too.
	for (const db of [starting, route]) insertRow(db, "messages", latest as never, "site-a");
	return { starting, route };
}

function roundTrip(longHistory: boolean, summary: string | null = null) {
	const { starting, route } = pair(summary, longHistory);
	const watermark = getConfirmedSyncWatermark(starting, "site-b");
	expect(watermark).not.toBe(HLC_ZERO);
	const r = assemble(starting, longHistory ? { truncationTargetTokens: 14_000 } : {});
	const built = build(starting, r, {
		agent: { kind: "aux", id: "agent-1" },
		confirmedWatermark: watermark,
	});
	if (!built.ok) throw new Error(built.reason);
	// What the route host receives: the wire JSON, parsed by the schema.
	const parsed = externalNotifyWakeupPayloadSchema.safeParse(
		JSON.parse(JSON.stringify(built.wake)),
	);
	if (!parsed.success) throw new Error("schema");
	expect(checkExternalWake(route, parsed.data)).toBeNull();
	return { route, wake: parsed.data };
}

describe("external wake round trip on a second database (piece 13 step 8)", () => {
	it("carries a range built from the confirmed watermark plus inline history", () => {
		const { wake } = roundTrip(false);
		const kinds = wake.context.history.map((s) => s.kind);
		expect(kinds[0]).toBe("range");
		expect(kinds).toContain("inline");
		expect(Object.keys(wake.repeated.hashes).sort()).toEqual([
			"memory:mem-pin",
			"thread:thread-sib",
		]);
	});

	const cases: Array<[string, (db: Database) => void, string | undefined, RegExp]> = [
		[
			"message edited",
			(db) => db.run("UPDATE messages SET content = 'edited' WHERE id = 'old-1'"),
			"stale",
			/history/,
		],
		[
			"message redacted",
			(db) => expect(redactMessage(db, "old-1", "site-b").ok).toBe(true),
			"stale",
			/history/,
		],
		[
			"quoted summary rewritten",
			(db) => db.run("UPDATE threads SET summary = 'NEW' WHERE id = 'thread-sib'"),
			"stale",
			/summary/,
		],
		[
			"title changed",
			(db) => db.run("UPDATE threads SET title = 'Renamed' WHERE id = 'thread-sib'"),
			"stale",
			/title/,
		],
		[
			"memory changed",
			(db) => db.run("UPDATE semantic_memory SET value = 'NEW' WHERE id = 'mem-pin'"),
			"stale",
			/memory/,
		],
		[
			"memory deleted",
			(db) => db.run("UPDATE semantic_memory SET deleted = 1 WHERE id = 'mem-pin'"),
			"stale",
			/memory/,
		],
		["row missing", (db) => db.run("DELETE FROM messages WHERE id = 'old-1'"), "stale", /history/],
		[
			"thread missing",
			(db) => db.run("DELETE FROM threads WHERE id = ?", [THREAD]),
			undefined,
			/thread not present/,
		],
		[
			"auxiliary agent retired",
			(db) => db.run("UPDATE agents SET retired_at = ? WHERE id = 'agent-1'", [iso(0)]),
			undefined,
			/retired agent/,
		],
	];
	for (const [name, change, reason, error] of cases)
		it(`is refused after: ${name}`, () => {
			const { route, wake } = roundTrip(false);
			change(route);
			const refusal = checkExternalWake(route, wake);
			expect(refusal?.reason).toBe(reason);
			expect(refusal?.error).toMatch(error);
		});

	it("is refused after the own summary is rewritten", () => {
		const { route, wake } = roundTrip(true, SUMMARY);
		expect(wake.repeated.hashes[`thread:${THREAD}`]).toEqual({
			summary: hashRepeatedText(SUMMARY),
		});
		route.run("UPDATE threads SET summary = 'REWRITTEN' WHERE id = ?", [THREAD]);
		const refusal = checkExternalWake(route, wake);
		expect(refusal?.reason).toBe("stale");
		expect(refusal?.error).toMatch(/summary/);
	});
});

describe("build and queue as one operation (piece 13 step 8)", () => {
	afterEach(() => setDurableWorkEventBus(null));
	const GATE = { hubSiteId: null, minVersion: "0.0.391" };
	const ROW = { id: "wake-1", kind: "notify_wakeup", idempotency_key: "notify:wake-1" };
	const SEND = { thread_id: THREAD, turn_kind: "message" as const, owner_id: null };
	const ready = () => {
		const db = seed(null);
		db.run(
			"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES ('site-b', 'b', '0.0.391', 'x', 0, 1)",
		);
		msg(db, "m1", "user", "hello", -60_000);
		const bus = new TypedEventEmitter();
		const seen: Array<{ id: string; inTx: boolean }> = [];
		bus.on("durable_work:written", (e) => seen.push({ id: e.id, inTx: db.inTransaction }));
		setDurableWorkEventBus(bus);
		return { db, seen };
	};
	const run = (db: Database, r: ReturnType<typeof assemble>, gate = GATE) =>
		buildAndQueueExternalWake(db, buildInput(r), ROW, SEND, gate);

	it("queues the built wake and announces once, after the commit", () => {
		const { db, seen } = ready();
		const result = run(db, assemble(db));
		expect(result.ok).toBe(true);
		const stored = getDurableWork(db, "wake-1");
		if (!result.ok || !stored) throw new Error("not queued");
		expect(JSON.parse(stored.payload)).toEqual(JSON.parse(JSON.stringify(result.wake)));
		expect(stored.target_site_id).toBe("site-b");
		expect(readExternalWakeSend(db, "wake-1")?.state).toBe("queued");
		expect(seen).toEqual([{ id: "wake-1", inTx: false }]);
	});

	it("announces nothing inside a caller's transaction that rolls back", () => {
		const { db, seen } = ready();
		const r = assemble(db);
		let inner: ReturnType<typeof run> | undefined;
		expect(() =>
			db.transaction(() => {
				inner = run(db, r);
				throw new Error("outer rollback");
			})(),
		).toThrow("outer rollback");
		expect(inner?.ok).toBe(true);
		// The caller announces after its own commit, with what the result names.
		if (inner?.ok) expect(inner.written).toEqual({ id: "wake-1", target_site_id: "site-b" });
		expect(seen).toEqual([]);
		expect(getDurableWork(db, "wake-1")).toBeNull();
		expect(readExternalWakeSend(db, "wake-1")).toBeNull();
	});

	it("refuses and queues nothing when a source changed before the transaction", () => {
		const { db, seen } = ready();
		const r = assemble(db);
		db.run("UPDATE messages SET content = 'edited' WHERE id = 'm1'");
		expect(run(db, r)).toEqual({ ok: false, reason: "history_changed" });
		expect(getDurableWork(db, "wake-1")).toBeNull();
		expect(readExternalWakeSend(db, "wake-1")).toBeNull();
		expect(seen).toEqual([]);
	});

	it("refuses below the version gate, writing nothing", () => {
		const { db, seen } = ready();
		expect(run(db, assemble(db), { hubSiteId: null, minVersion: null })).toEqual({
			ok: false,
			reason: "not_queued",
		});
		expect(getDurableWork(db, "wake-1")).toBeNull();
		expect(seen).toEqual([]);
	});

	it("leaves no row and no send record when the queue write fails", () => {
		const { db, seen } = ready();
		const r = assemble(db);
		// A ledger entry under the same id makes the ledger insert throw.
		db.run(
			"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, state, left_host, created_at, modified_at) VALUES ('wake-1', 'x', 'message', 'queued', 0, 'x', 'x')",
		);
		expect(() => run(db, r)).toThrow();
		expect(getDurableWork(db, "wake-1")).toBeNull();
		expect(readExternalWakeSend(db, "wake-1")?.thread_id).toBe("x");
		expect(seen).toEqual([]);
	});

	it("refuses a wake over the payload limit before queueing, comparing UTF-8 bytes", () => {
		const { db, seen } = ready();
		// Escape-heavy and non-ASCII text: bytes on the wire exceed the character count.
		msg(db, "m2", "user", '"quoted" \\ back\nslash\t日本語🚆é '.repeat(200), -30_000);
		const r = assemble(db);
		const probe = buildExternalWake(db, buildInput(r));
		if (!probe.ok) throw new Error("not built");
		const text = JSON.stringify(probe.wake);
		const bytes = Buffer.byteLength(text, "utf8");
		expect(bytes).toBeGreaterThan(text.length);
		for (const maxPayloadBytes of [bytes - 1, text.length]) {
			expect(
				buildAndQueueExternalWake(db, buildInput(r), ROW, SEND, GATE, { maxPayloadBytes }),
			).toEqual({ ok: false, reason: "too_large" });
			expect(getDurableWork(db, "wake-1")).toBeNull();
			expect(readExternalWakeSend(db, "wake-1")).toBeNull();
			expect(seen).toEqual([]);
		}
		const at = buildAndQueueExternalWake(db, buildInput(r), ROW, SEND, GATE, {
			maxPayloadBytes: bytes,
		});
		expect(at.ok).toBe(true);
		const stored = getDurableWork(db, "wake-1");
		expect(Buffer.byteLength(stored?.payload ?? "", "utf8")).toBe(bytes);
		// Context is sent whole, never cut to fit.
		expect(stored?.payload).toBe(text);
		expect(seen).toEqual([{ id: "wake-1", inTx: false }]);
	});

	it("defaults to the shared limit below the 16 MiB spool frame ceiling", () => {
		expect(EXTERNAL_WAKE_MAX_PAYLOAD_BYTES).toBeLessThan(SPOOL_TRANSFER_MAX_FRAME_BYTES);
		expect(SPOOL_TRANSFER_MAX_FRAME_BYTES).toBe(16 * 1024 * 1024);
	});

	it("takes the write lock before it reads the sources", () => {
		const path = `${tmpdir()}/p14m-lock-${process.pid}-${Date.now()}.db`;
		const db = new Database(path);
		const other = new Database(path);
		dbs.push(db, other);
		applySchema(db);
		applyMetricsSchema(db);
		db.run(
			"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, 'P', NULL, ?, ?, 0)",
			[USER, iso(-86_400_000), iso(-86_400_000)],
		);
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, title, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'local', 0, 'P', ?, ?, ?, 0)",
			[THREAD, USER, iso(-86_400_000), iso(0), iso(0)],
		);
		msg(db, "m1", "user", "hello", -60_000);
		const r = assemble(db);
		db.run("UPDATE messages SET content = 'edited' WHERE id = 'm1'");
		other.run("BEGIN IMMEDIATE");
		try {
			// A deferred transaction would read, refuse, and never need the lock.
			expect(() => run(db, r)).toThrow(/locked|busy/i);
		} finally {
			other.run("ROLLBACK");
		}
		expect(run(db, r)).toEqual({ ok: false, reason: "history_changed" });
	});
});

// #1085 piece 14d (R-ET38): a wake that continues a failed turn says so at the head of its tail.
describe("external wake continuation cue", () => {
	const CUE = "The previous attempt stopped partway; continue it.";
	it("prepends the cue to a string varying tail", () => {
		const db = seed(null);
		msg(db, "m1", "user", "hello", -60_000);
		const r = assemble(db);
		const plain = build(db, r);
		const cued = build(db, r, { continuationCue: CUE });
		if (!plain.ok || !cued.ok) throw new Error("not built");
		expect(JSON.stringify(plain.wake.context.varying)).not.toContain(CUE);
		const tail = plain.wake.context.varying;
		if (typeof tail === "string") expect(cued.wake.context.varying).toBe(`${CUE}\n\n${tail}`);
		else expect(cued.wake.context.varying).toEqual([{ type: "text", text: CUE }, ...tail]);
		expect(cued.wake.context.history).toEqual(plain.wake.context.history);
	});

	it("prepends the cue as a text block to a block varying tail", () => {
		const db = seed(null);
		msg(db, "m1", "user", "hello", -60_000);
		const r = assemble(db);
		if (!r.parts) throw new Error("no parts");
		const blocks = [{ type: "text", text: "TAIL" }];
		const withBlocks = { ...r, parts: { ...r.parts, varying: blocks as never } };
		const cued = build(db, withBlocks, { continuationCue: CUE });
		if (!cued.ok) throw new Error(cued.reason);
		expect(cued.wake.context.varying).toEqual([{ type: "text", text: CUE }, ...blocks]);
	});
});
