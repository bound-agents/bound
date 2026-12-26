import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	insertRow,
	listLiveMessageDeltaByThreadSince,
} from "@bound/core";
import type { LLMMessage } from "@bound/llm";
import type { LoopModelStream } from "@bound/loop";
import {
	type ContextSegment,
	HLC_ZERO,
	inferenceRequestPayloadSchema,
	relaySchema,
	SENDER_METADATA_MIN_VERSION,
	TypedEventEmitter,
} from "@bound/shared";
import { updatePeerCursor } from "@bound/sync";
import fc from "fast-check";
import { convertDeltaMessages } from "../agent-loop-utils";
import { AuxAgentLoop } from "../aux-agent-loop";
import type { BoundPreparedFrame } from "../bound-agent-loop";
import { assembleContext, frozenClock } from "../context-assembly";
import {
	candidatesRenderSenderMetadata,
	resolveSegments,
	segmentConfirmedMessages,
} from "../delegation-segments";
import type { EligibleHost } from "../relay-router";

const AT = Date.parse("2026-01-02T00:00:00.000Z");
const STAMP = JSON.stringify({
	tz_offset: -420,
	user_id: "user-secret-id",
	user_name: "Alice",
	sender_role: "main",
});

type Row = { role: "user" | "assistant"; content: string; metadata?: string | null };

/** Applying the schema dominates a case's cost, so build it once and clone it. */
const EMPTY_DB = (() => {
	using db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	return db.serialize();
})();

function seed(rows: Row[]): Database {
	const db = Database.deserialize(EMPTY_DB);
	const now = new Date(AT).toISOString();
	db.run("INSERT INTO users (id, display_name, first_seen_at, modified_at) VALUES (?, ?, ?, ?)", [
		"user",
		"Operator",
		now,
		now,
	]);
	db.run(
		`INSERT INTO threads (id, user_id, interface, host_origin, created_at, modified_at, last_message_at)
		VALUES ('thread', 'user', 'web', 'peer', ?, ?, ?)`,
		[now, now, now],
	);
	rows.forEach((row, i) => {
		const at = new Date(AT + i * 1000).toISOString();
		insertRow(
			db,
			"messages",
			{
				id: `row-${i}`,
				thread_id: "thread",
				role: row.role,
				content: row.content,
				metadata: row.metadata ?? null,
				host_origin: "peer",
				created_at: at,
				modified_at: at,
				deleted: 0,
			},
			"peer",
		);
	});
	return db;
}

const withoutMetadata = (rows: Row[]) => rows.map((row) => ({ ...row, metadata: null }));

function assemble(db: Database): LLMMessage[] {
	const clock = frozenClock(AT + 60_000);
	return assembleContext({ db, threadId: "thread", userId: "user", clock }).messages;
}

const NOW_MS = AT + 60_000;

/** `watermark` "~" sorts after every HLC, so every row counts as confirmed. */
function produce(db: Database, senderMetadata: boolean, watermark = "~") {
	const messages = assemble(db);
	const segments = segmentConfirmedMessages(
		{ db, threadId: "thread", producerMessages: messages, nowMs: NOW_MS, senderMetadata },
		watermark,
	);
	return { messages, segments };
}

const json = (value: unknown) => JSON.stringify(value);

/** A current receiver: parses the wire payload, then resolves it. */
function newReceiver(db: Database, segments: ContextSegment[]): string {
	const payload = inferenceRequestPayloadSchema.parse(
		JSON.parse(json({ model: "m", segments, timeout_ms: 1, nowMs: NOW_MS })),
	);
	return json(resolveSegments(payload.segments as ContextSegment[], db, NOW_MS));
}

/**
 * A receiver older than the flag: its schema drops the unknown key and its
 * projection never selects `metadata`, so `bareDb` holds the rows without it.
 */
function oldReceiver(bareDb: Database, segments: ContextSegment[]): string {
	const parsed = segments.map((segment) => {
		if (segment.kind === "inline") return segment;
		const { sender_metadata: _dropped, ...range } = segment;
		return range;
	});
	return json(resolveSegments(parsed, bareDb, NOW_MS));
}

const rangeOf = (segments: ContextSegment[]) =>
	segments.find((segment) => segment.kind === "range") as
		Extract<ContextSegment, { kind: "range" }> | undefined;

const IMAGE_CONTENT = json([
	{ type: "text", text: "look" },
	{ type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } },
]);

const MIXED: Row[] = [
	{ role: "user", content: "plain" },
	{ role: "assistant", content: "one" },
	{ role: "user", content: "stamped", metadata: STAMP },
	{ role: "assistant", content: "two" },
	{ role: "user", content: IMAGE_CONTENT, metadata: STAMP },
	{ role: "assistant", content: "three" },
];

test("sender role, name and timezone reach the assembled user envelope", () => {
	using db = seed([{ role: "user", content: "hi", metadata: STAMP }]);
	const messages = assemble(db);
	expect(messages[0]?.content).toBe(
		'<user-message from="Alice" role="main" sent="Jan 1, 17:00 UTC-07:00">\nhi\n</user-message>',
	);
	expect(json(messages)).not.toContain("user-secret-id");
});

test("null and malformed metadata render the bare envelope", () => {
	const bare = '<user-message sent="Jan 2, 00:00 UTC">\nhi\n</user-message>';
	for (const metadata of [null, "{not json", "null", "[1]", '"x"', '{"tz_offset":"1"}']) {
		using db = seed([{ role: "user", content: "hi", metadata }]);
		for (const flag of [true, false]) {
			const { messages, segments } = produce(db, flag);
			expect(messages[0]?.content).toBe(bare);
			expect(rangeOf(segments)?.count).toBe(1);
			expect(newReceiver(db, segments)).toBe(json(messages));
		}
	}
});

describe("mixed thread", () => {
	test("every candidate new: a flagged range rebuilds the assembled bytes", () => {
		using db = seed(MIXED);
		const { messages, segments } = produce(db, true);
		expect(rangeOf(segments)).toMatchObject({ count: MIXED.length, sender_metadata: true });
		expect(newReceiver(db, segments)).toBe(json(messages));
	});

	test("a candidate is old: the range keeps full coverage and both releases render the bytes an old producer would", () => {
		using db = seed(MIXED);
		using bareDb = seed(withoutMetadata(MIXED));
		const { messages, segments } = produce(db, false);
		expect(json(messages)).toContain('from=\\"Alice\\"');
		expect(rangeOf(segments)).toEqual({
			kind: "range",
			thread_id: "thread",
			anchor_created_at: new Date(AT + (MIXED.length - 1) * 1000).toISOString(),
			count: MIXED.length,
		});
		// The volatile tail does not read message metadata, so whole requests compare.
		const history = (messages: string) => json(JSON.parse(messages).slice(0, MIXED.length));
		const expected = json(assemble(bareDb).slice(0, MIXED.length));
		expect(history(oldReceiver(bareDb, segments))).toBe(expected);
		expect(newReceiver(db, segments)).toBe(oldReceiver(bareDb, segments));
	});

	test("old producer: a new receiver adds nothing to an unflagged range", () => {
		using db = seed(MIXED);
		using producerDb = seed(withoutMetadata(MIXED));
		const { messages, segments } = produce(producerDb, false);
		expect(rangeOf(segments)?.count).toBe(MIXED.length);
		expect(newReceiver(db, segments)).toBe(json(messages));
	});

	test("segmenting for an old candidate leaves the assembled frame untouched", () => {
		using db = seed(MIXED);
		const { messages } = produce(db, false);
		expect(json(messages.slice(0, MIXED.length))).toBe(json(assemble(db).slice(0, MIXED.length)));
	});
});

test("a warm user row renders like cold, and delegation to an older host strips it", () => {
	for (const content of ["warm", IMAGE_CONTENT]) {
		const rows: Row[] = [...MIXED, { role: "user", content, metadata: STAMP }];
		using db = seed(rows);
		using bareDb = seed(withoutMetadata(rows));
		const cold = assemble(db).slice(0, rows.length);
		const since = new Date(AT + (MIXED.length - 1) * 1000).toISOString();
		const delta = convertDeltaMessages(listLiveMessageDeltaByThreadSince(db, "thread", since), {
			db,
			nowMs: NOW_MS,
		});
		expect(json(delta)).toContain('from=\\"Alice\\"');
		expect(json(delta)).toBe(json(cold.slice(MIXED.length)));

		const producerMessages = [...cold.slice(0, MIXED.length), ...delta];
		const expected = json(assemble(bareDb).slice(0, rows.length));
		// "~" puts the warm row in the range; HLC_ZERO ships it inline.
		for (const watermark of ["~", HLC_ZERO]) {
			const segments = segmentConfirmedMessages(
				{ db, threadId: "thread", producerMessages, nowMs: NOW_MS, senderMetadata: false },
				watermark,
			);
			expect(rangeOf(segments)?.count).toBe(watermark === "~" ? rows.length : undefined);
			expect(oldReceiver(bareDb, segments)).toBe(expected);
			expect(newReceiver(db, segments)).toBe(expected);
		}
	}
});

test("any split between range and inline yields the same bytes on both releases", () => {
	const metadata = fc.option(
		fc
			.record(
				{
					tz_offset: fc.integer({ min: -720, max: 840 }),
					user_name: fc.string({ maxLength: 8 }),
					sender_role: fc.constantFrom("main", "user", ""),
				},
				{ requiredKeys: [] },
			)
			.map(json),
		{ nil: null },
	);
	const row = fc.record({
		role: fc.constantFrom("user" as const, "assistant" as const),
		content: fc.constantFrom("a", "<user-message>\nb", IMAGE_CONTENT),
		metadata,
	});
	fc.assert(
		fc.property(
			fc.array(row, { minLength: 1, maxLength: 6 }),
			fc.nat(5),
			fc.boolean(),
			(rows, cut, senderMetadata) => {
				using db = seed(rows);
				using bareDb = seed(withoutMetadata(rows));
				const messages = assemble(db);
				const hlc = db
					.query("SELECT hlc FROM change_log WHERE table_name = 'messages' AND row_id = ?")
					.get(`row-${Math.min(cut, rows.length - 1)}`) as { hlc: string };
				const segment = (watermark: string) =>
					segmentConfirmedMessages(
						{ db, threadId: "thread", producerMessages: messages, nowMs: NOW_MS, senderMetadata },
						watermark,
					);
				const partial = newReceiver(db, segment(hlc.hlc));
				expect(partial).toBe(newReceiver(db, segment("~")));
				expect(rangeOf(segment("~"))?.count).toBe(rows.length);
				if (senderMetadata) {
					expect(partial).toBe(json(messages));
					return;
				}
				expect(oldReceiver(bareDb, segment(hlc.hlc))).toBe(partial);
				// Agreement alone would also hold if nothing were stripped.
				expect(json(JSON.parse(partial).slice(0, rows.length))).toBe(
					json(assemble(bareDb).slice(0, rows.length)),
				);
			},
		),
		{ numRuns: 60 },
	);
});

function addHost(db: Database, siteId: string, version: string | null): void {
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO hosts (site_id, host_name, version, online_at, modified_at, deleted, work_spool_capable) VALUES (?, ?, ?, ?, ?, 0, 1)",
		[siteId, siteId, version, now, now],
	);
}

test("every candidate must advertise a release that renders sender metadata", () => {
	using db = seed([]);
	addHost(db, "new", SENDER_METADATA_MIN_VERSION);
	addHost(db, "newer", "v0.1.0");
	addHost(db, "old", "0.0.345");
	addHost(db, "dev", "dev");
	addHost(db, "none", null);
	const supported = (...sites: string[]) =>
		candidatesRenderSenderMetadata(
			db,
			sites.map((site_id) => ({ site_id })),
		);
	expect(supported("new", "newer")).toBe(true);
	for (const site of ["old", "dev", "none", "unknown"]) {
		expect(supported("new", site)).toBe(false);
		expect(supported(site, "new")).toBe(false);
	}
	expect(supported()).toBe(false);
});

class RemoteProbeLoop extends AuxAgentLoop {
	openRemote(hosts: EligibleHost[], messages: LLMMessage[]): Promise<LoopModelStream> {
		this.lastModelResolution = { kind: "remote", hosts, modelId: "m", max_context: 200_000 };
		const frame = {
			messages,
			assembled: { assemblyNowMs: NOW_MS, systemPrompt: "" },
			mergedTools: [],
		} as unknown as BoundPreparedFrame;
		return this.openModelStream(frame, 0);
	}
}

test("the loop flags its relayed range only when no candidate, failover included, is old", async () => {
	for (const [versions, flagged] of [
		[["0.0.346", "0.0.346"], true],
		[["0.0.346", "0.0.345"], false],
	] as const) {
		using db = seed(MIXED);
		const hosts = versions.map((version, i) => {
			const site_id = `peer-${i}`;
			addHost(db, site_id, version);
			updatePeerCursor(db, site_id, { last_confirmed: "~" });
			return { site_id, host_name: site_id, sync_url: null, online_at: new Date().toISOString() };
		}) as unknown as EligibleHost[];
		const logger = { debug() {}, info() {}, warn() {}, error() {} };
		const loop = new RemoteProbeLoop(
			{
				db,
				siteId: "local",
				hostName: "local",
				logger,
				eventBus: new TypedEventEmitter(),
				optionalConfig: {
					sync: { ok: true, value: { relay: relaySchema.parse({ first_token_timeout_ms: 100 }) } },
				},
			} as never,
			{} as never,
			{} as never,
			{ threadId: "thread", userId: "user" } as never,
		);
		const stream = await loop.openRemote(hosts, assemble(db));
		// No host answers: draining the stream sends one request to each candidate.
		await (async () => {
			for await (const _chunk of stream.chunks);
		})().catch(() => {});
		const payloads = db
			.query("SELECT payload FROM durable_work WHERE kind = 'inference'")
			.all() as Array<{ payload: string }>;
		expect(payloads).toHaveLength(2);
		for (const { payload } of payloads) {
			const range = rangeOf(JSON.parse(payload).segments);
			expect(range?.count).toBe(MIXED.length);
			expect(range?.sender_metadata).toBe(flagged ? true : undefined);
		}
	}
});
