// Producer-flip coverage for the connector (MCP) intake write. With
// BOUND_DURABLE_INTAKE ON (the 4C-3 default), a leader-local delivery writes
// a durable_work row (kind connector_intake) keyed
// connector_intake:<handleId>:<eventId> and NO relay_inbox twin, and a
// duplicate eventId folds to exactly one row.
//
// deliverBatch is @internal (test-only) and both push/poll modes route
// through it, so it is the direct producer seam. Leader-local mode is
// selected by leaving hubSiteId unset (or equal to siteId), which is the
// path that folds connector_intake rows through buildEventWakeupContent.

import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { applySchema, insertDurableWork, insertRow, setDurableWorkEventBus } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { createConnectorHandle } from "../connector-handle.js";
import { PlatformMcpRegistry } from "../mcp-registry.js";

const mockLogger = {
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {},
};

class SimpleEventBus {
	emit(_event: string, _payload: unknown): void {}
	on(): void {}
	off(): void {}
}

interface McpEvent {
	eventId: string;
	name: string;
	timestamp: string;
	data: Record<string, unknown>;
	cursor: string;
}

interface ActiveSubscription {
	handleId: string;
	serverName: string;
	eventName: string;
	params: Record<string, unknown>;
	taskId: string;
	threadId: string;
	buffer: McpEvent[];
	flushTimer: ReturnType<typeof setTimeout> | null;
	deduplicationSet: Set<string>;
}

describe("connector intake producer flip (deliverBatch, leader-local)", () => {
	let db: Database.Database;
	let siteId: string;
	let registry: PlatformMcpRegistry;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		siteId = `test-site-${randomBytes(4).toString("hex")}`;
		db.prepare("INSERT INTO host_meta (key, value) VALUES (?, ?)").run("site_id", siteId);
		registry = new PlatformMcpRegistry({
			db,
			siteId,
			// Leader-local: no hub mismatch, so deliverBatch writes connector_intake.
			eventBus: new SimpleEventBus() as unknown as TypedEventEmitter,
			logger: mockLogger,
			pollIntervalSeconds: 0.001,
		});
	});

	afterEach(async () => {
		await registry.shutdown();
		db.close();
	});

	function seedSubscription(): ActiveSubscription {
		const threadId = `thread-${randomBytes(4).toString("hex")}`;
		const taskId = `task-${randomBytes(4).toString("hex")}`;
		const now = new Date().toISOString();
		insertRow(
			db,
			"threads",
			{
				id: threadId,
				user_id: "test-user",
				interface: "mcp",
				host_origin: siteId,
				summary: null,
				last_message_at: now,
				created_at: now,
				deleted: 0,
				modified_at: now,
			},
			siteId,
		);
		insertRow(
			db,
			"tasks",
			{
				id: taskId,
				type: "event",
				status: "pending",
				trigger_spec: `connector:event:${taskId}`,
				thread_id: threadId,
				created_at: now,
				deleted: 0,
				modified_at: now,
			},
			siteId,
		);
		const handleId = createConnectorHandle(db, siteId, {
			serverName: "test-server",
			eventName: "test.event",
			eventArgs: {},
			deliveryMode: "poll",
			taskId,
		});
		return {
			handleId,
			serverName: "test-server",
			eventName: "test.event",
			params: {},
			taskId,
			threadId,
			buffer: [],
			flushTimer: null,
			deduplicationSet: new Set<string>(),
		};
	}

	function makeEvent(eventId: string, seq: number): McpEvent {
		return {
			eventId,
			name: "test.event",
			timestamp: new Date().toISOString(),
			data: { hello: eventId },
			cursor: `cursor-${seq}`,
		};
	}

	function durableRows() {
		return db
			.query(
				"SELECT idempotency_key, ref_id, source_site, kind, received_at, expires_at, claim_state, payload FROM durable_work ORDER BY received_at ASC",
			)
			.all() as Array<{
			idempotency_key: string;
			ref_id: string;
			source_site: string;
			kind: string;
			received_at: string;
			expires_at: string;
			claim_state: string;
			payload: string;
		}>;
	}

	describe("durable intake", () => {
		it("writes one connector_intake row keyed connector_intake:<handleId>:<eventId> and no relay twin", () => {
			const sub = seedSubscription();
			const deliver = registry as unknown as {
				deliverBatch: (s: ActiveSubscription, events: McpEvent[]) => void;
			};

			deliver.deliverBatch(sub, [makeEvent("evt-1", 1)]);

			const rows = durableRows();
			expect(rows.length).toBe(1);
			expect(rows[0].kind).toBe("connector_intake");
			expect(rows[0].idempotency_key).toBe(`connector_intake:${sub.handleId}:evt-1`);
			expect(rows[0].ref_id).toBe(sub.threadId);
			expect(rows[0].source_site).toBe(siteId);
			expect(rows[0].received_at).toEqual(expect.any(String));
			expect(rows[0].claim_state).toBe("pending");
			expect(Date.parse(rows[0].expires_at) - Date.parse(rows[0].received_at)).toBeGreaterThan(
				6 * 24 * 60 * 60 * 1000,
			);
			expect(JSON.parse(rows[0].payload)).toEqual([{ hello: "evt-1" }]);
		});

		it("a duplicate eventId folds to exactly one row", () => {
			const sub = seedSubscription();
			const deliver = registry as unknown as {
				deliverBatch: (s: ActiveSubscription, events: McpEvent[]) => void;
			};

			// deduplicationSet drops the second same-eventId delivery before the
			// write; even if it slipped past, insertDurableWork's (kind, key) fence
			// would still keep it a single row. Assert the observable end state.
			deliver.deliverBatch(sub, [makeEvent("evt-dup", 1)]);
			deliver.deliverBatch(sub, [makeEvent("evt-dup", 2)]);

			const rows = durableRows();
			expect(rows.length).toBe(1);
			expect(rows[0].idempotency_key).toBe(`connector_intake:${sub.handleId}:evt-dup`);
		});

		it("#506: persists inline-base64 image attachments to files and stores only file_refs", () => {
			const sub = seedSubscription();
			const deliver = registry as unknown as {
				deliverBatch: (s: ActiveSubscription, events: McpEvent[]) => void;
			};
			const b64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]).toString(
				"base64",
			);
			const event: McpEvent = {
				...makeEvent("evt-img", 1),
				data: {
					content: "pic",
					attachments: [
						{
							type: "image",
							filename: "cat.png",
							source: { type: "base64", media_type: "image/png", data: b64 },
						},
					],
				},
			};

			deliver.deliverBatch(sub, [event]);

			const rows = durableRows();
			expect(rows.length).toBe(1);
			expect(rows[0].payload).not.toContain(b64);
			const [data] = JSON.parse(rows[0].payload) as Array<{
				attachments: Array<{
					type: string;
					filename: string;
					source: { type: string; file_id: string; media_type: string };
				}>;
			}>;
			const att = data.attachments[0];
			expect(att.type).toBe("image");
			expect(att.filename).toBe("cat.png");
			expect(att.source.type).toBe("file_ref");
			expect(att.source.media_type).toBe("image/png");
			const file = db
				.query("SELECT content, is_binary, created_by FROM files WHERE id = ?")
				.get(att.source.file_id) as {
				content: string;
				is_binary: number;
				created_by: string | null;
			} | null;
			// #865: owned by the delivery thread's user.
			expect(file?.created_by).toBe("test-user");
			expect(file?.content).toBe(b64);
			expect(file?.is_binary).toBe(1);

			// A crash-replayed event (dedup set lost) maps onto the same file id:
			// no duplicate or orphan files row.
			sub.deduplicationSet.clear();
			deliver.deliverBatch(sub, [event]);
			const count = db.query("SELECT COUNT(*) AS n FROM files").get() as { n: number };
			expect(count.n).toBe(1);
		});

		it("#1121: persists inline-base64 file attachments to files with id, path and metadata", () => {
			const sub = seedSubscription();
			const deliver = registry as unknown as {
				deliverBatch: (s: ActiveSubscription, events: McpEvent[]) => void;
			};
			const csv = Buffer.from("a,b\n1,2\n").toString("base64");
			const img = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]).toString(
				"base64",
			);
			const event: McpEvent = {
				...makeEvent("evt-file", 1),
				data: {
					content: "data",
					attachments: [
						{
							type: "image",
							filename: "pic.png",
							source: { type: "base64", media_type: "image/png", data: img },
						},
						{
							type: "file",
							filename: "data.csv",
							size: 8,
							media_type: "text/csv",
							source: { type: "base64", data: csv },
						},
						{ type: "file_ref", file_id: "att-big", filename: "big.zip", size: 5_000_000 },
					],
				},
			};

			deliver.deliverBatch(sub, [event]);

			const rows = durableRows();
			expect(rows.length).toBe(1);
			expect(rows[0].payload).not.toContain(csv);
			const [data] = JSON.parse(rows[0].payload) as Array<{
				attachments: Array<Record<string, unknown>>;
			}>;
			const [image, file, ref] = data.attachments;
			expect((image.source as { type: string }).type).toBe("file_ref");
			expect(ref).toEqual({
				type: "file_ref",
				file_id: "att-big",
				filename: "big.zip",
				size: 5_000_000,
			});
			const fileId = file.file_id as string;
			expect(file).toEqual({
				type: "file",
				filename: "data.csv",
				size: 8,
				media_type: "text/csv",
				file_id: fileId,
				path: `/connector-attachment/${fileId}/data.csv`,
			});
			const row = db
				.query("SELECT path, content, is_binary, created_by FROM files WHERE id = ?")
				.get(fileId) as {
				path: string;
				content: string;
				is_binary: number;
				created_by: string | null;
			} | null;
			expect(row).toEqual({
				path: `connector-attachment/${fileId}/data.csv`,
				content: csv,
				is_binary: 1,
				created_by: "test-user",
			});

			// Replay maps onto the same ids: still exactly two files rows.
			sub.deduplicationSet.clear();
			deliver.deliverBatch(sub, [event]);
			const count = db.query("SELECT COUNT(*) AS n FROM files").get() as { n: number };
			expect(count.n).toBe(2);
		});
	});
});

describe("connector intake producer flip (deliverBatch, spoke leader)", () => {
	let db: Database.Database;
	let siteId: string;
	let registry: PlatformMcpRegistry;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		siteId = `spoke-${randomBytes(4).toString("hex")}`;
		db.prepare("INSERT INTO host_meta (key, value) VALUES (?, ?)").run("site_id", siteId);
	});
	afterEach(async () => {
		await registry.shutdown();
		db.close();
	});

	function setup(insert: (key: string, payload: string) => boolean) {
		registry = new PlatformMcpRegistry({
			db,
			siteId,
			hubSiteId: "hub",
			eventBus: new SimpleEventBus() as unknown as TypedEventEmitter,
			logger: mockLogger,
			pollIntervalSeconds: 0.001,
			routeRelayRequest: (params) => ({
				path: "durable",
				id: params.idempotencyKey,
				inserted: insert(params.idempotencyKey, params.payload),
			}),
		});
		const threadId = "spoke-thread";
		const now = new Date().toISOString();
		insertRow(
			db,
			"threads",
			{
				id: threadId,
				user_id: "u",
				interface: "mcp",
				host_origin: siteId,
				summary: null,
				last_message_at: now,
				created_at: now,
				deleted: 0,
				modified_at: now,
			},
			siteId,
		);
		const taskId = "spoke-task";
		insertRow(
			db,
			"tasks",
			{
				id: taskId,
				type: "event",
				status: "pending",
				trigger_spec: `connector:event:${taskId}`,
				thread_id: threadId,
				created_at: now,
				deleted: 0,
				modified_at: now,
			},
			siteId,
		);
		const handleId = createConnectorHandle(db, siteId, {
			serverName: "discord",
			eventName: "x",
			eventArgs: {},
			deliveryMode: "poll",
			taskId,
		});
		return {
			threadId,
			taskId,
			handleId,
			deliver: registry as unknown as {
				deliverBatch: (s: ActiveSubscription, e: McpEvent[]) => void;
			},
		};
	}

	it("routes capable spoke intake durably and gates a replayed developer message on inserted", () => {
		const { threadId, taskId, handleId, deliver } = setup((key, payload) => {
			const result = db.run(
				"INSERT OR IGNORE INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at) VALUES (?, 'hub', 'intake', ?, ?, 'pending', 0, ?)",
				[randomBytes(8).toString("hex"), payload, key, new Date().toISOString()],
			);
			return result.changes === 1;
		});
		const sub: ActiveSubscription = {
			handleId,
			serverName: "discord",
			eventName: "x",
			params: {},
			taskId,
			threadId,
			buffer: [],
			flushTimer: null,
			deduplicationSet: new Set(),
		};
		const event = makeSpokeEvent("event-1");
		deliver.deliverBatch(sub, [event]);
		// Clear only the in-memory early dedupe: persistence's idempotency fence must
		// still gate the dependent message on a crash/replay.
		sub.deduplicationSet.clear();
		deliver.deliverBatch(sub, [event]);
		expect(db.query("SELECT idempotency_key FROM durable_work").all()).toEqual([
			// Owner-less handle: the legacy key and payload shape are unchanged.
			{ idempotency_key: "intake:discord:event-1" },
		]);
		expect(
			(
				JSON.parse(
					(db.query("SELECT payload FROM durable_work").get() as { payload: string }).payload,
				) as Record<string, unknown>
			).handle_id,
		).toBeUndefined();
		expect(db.query("SELECT COUNT(*) AS count FROM messages").get()).toEqual({ count: 1 });
	});

	it("stamps the forwarded event's sender on the message the hub handles (#1110)", () => {
		const { threadId, taskId, handleId, deliver } = setup(() => true);
		const sub: ActiveSubscription = {
			handleId,
			serverName: "discord",
			eventName: "x",
			params: {},
			taskId,
			threadId,
			buffer: [],
			flushTimer: null,
			deduplicationSet: new Set(),
		};
		deliver.deliverBatch(sub, [
			{ ...makeSpokeEvent("dm-1"), data: { author: { id: "kara-discord" }, content: "hi" } },
			{ ...makeSpokeEvent("sys-1"), data: { content: "no author" } },
		]);
		const metas = (
			db.query("SELECT metadata FROM messages ORDER BY content").all() as Array<{
				metadata: string;
			}>
		).map((r) => JSON.parse(r.metadata).connector_senders);
		expect(metas).toContainEqual([{ platform: "discord", id: "kara-discord" }]);
		expect(metas).toContainEqual([{ platform: "discord", id: "" }]);
	});

	it("a spoke's connector image belongs to the delivery thread's user (#865)", () => {
		const { threadId, taskId, handleId, deliver } = setup(() => true);
		const data = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
		deliver.deliverBatch(
			{
				handleId,
				serverName: "discord",
				eventName: "x",
				params: {},
				taskId,
				threadId,
				buffer: [],
				flushTimer: null,
				deduplicationSet: new Set(),
			},
			[
				{
					...makeSpokeEvent("event-img"),
					data: {
						attachments: [
							{ type: "image", source: { type: "base64", media_type: "image/png", data } },
						],
					},
				},
			],
		);
		expect(db.query("SELECT content, created_by FROM files").all()).toEqual([
			{ content: data, created_by: "u" },
		]);
	});

	for (const refused of ["messages", "durable_work"] as const) {
		it(`stores the relay row and its message together or not at all, ${refused} refused (#1005)`, () => {
			const { threadId, taskId, handleId, deliver } = setup((key, payload) =>
				insertDurableWork(db, {
					id: key,
					target_site_id: "hub",
					kind: "intake",
					payload,
					idempotency_key: key,
				}),
			);
			const sub: ActiveSubscription = {
				handleId,
				serverName: "discord",
				eventName: "x",
				params: {},
				taskId,
				threadId,
				buffer: [],
				flushTimer: null,
				deduplicationSet: new Set(),
			};
			const counts = () =>
				db
					.query(
						"SELECT (SELECT COUNT(*) FROM durable_work) AS relays, (SELECT COUNT(*) FROM messages) AS messages",
					)
					.get();
			// Stopping between the two writes leaves the same state as a refused second write.
			db.run(
				`CREATE TRIGGER refuse BEFORE INSERT ON ${refused} BEGIN SELECT RAISE(ABORT, 'refused'); END`,
			);
			expect(() => deliver.deliverBatch(sub, [makeSpokeEvent("event-1")])).toThrow("refused");
			expect(counts()).toEqual({ relays: 0, messages: 0 });
			db.run("DROP TRIGGER refuse");

			for (let replay = 0; replay < 2; replay++) {
				sub.deduplicationSet.clear();
				deliver.deliverBatch(sub, [makeSpokeEvent("event-1")]);
				expect(counts()).toEqual({ relays: 1, messages: 1 });
			}
			const { payload } = db.query("SELECT payload FROM durable_work").get() as { payload: string };
			expect(db.query("SELECT id FROM messages").get()).toEqual({
				id: (JSON.parse(payload) as { message_id: string }).message_id,
			});
		});
	}

	it("announces the relay row only after both rows are committed (#1005)", () => {
		const { threadId, taskId, handleId, deliver } = setup((key, payload) =>
			insertDurableWork(db, {
				id: key,
				target_site_id: "hub",
				kind: "intake",
				payload,
				idempotency_key: key,
			}),
		);
		const bus = new TypedEventEmitter();
		const seen: unknown[] = [];
		bus.on("durable_work:written", ({ id }) => {
			seen.push({
				id,
				inTransaction: db.inTransaction,
				messages: db.query("SELECT COUNT(*) AS n FROM messages").get(),
			});
		});
		setDurableWorkEventBus(bus);
		try {
			deliver.deliverBatch(
				{
					handleId,
					serverName: "discord",
					eventName: "x",
					params: {},
					taskId,
					threadId,
					buffer: [],
					flushTimer: null,
					deduplicationSet: new Set(),
				},
				[makeSpokeEvent("event-1")],
			);
		} finally {
			setDurableWorkEventBus(null);
		}
		expect(seen).toEqual([
			{ id: "intake:discord:event-1", inTransaction: false, messages: { n: 1 } },
		]);
	});
});

function makeSpokeEvent(eventId: string): McpEvent {
	return {
		eventId,
		name: "x",
		timestamp: new Date().toISOString(),
		data: { eventId },
		cursor: eventId,
	};
}
