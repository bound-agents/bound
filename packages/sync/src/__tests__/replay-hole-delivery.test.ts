import { Database } from "bun:sqlite";
import { beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMetricsSchema, applySchema, insertRow, updateRow } from "@bound/core";
import { HLC_ZERO, TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { encodeKeyringPublicKey, ensureKeypair } from "../crypto.js";
import { acceptHandshakeInit, HandshakeReplayCache } from "../handshake.js";
import { KeyManager } from "../key-manager.js";
import { getPeerCursor } from "../peer-cursor.js";
import { clearColumnCache } from "../reducers.js";
import { WsSyncClient } from "../ws-client.js";
import { decodeFrame, encodeFrame, WsMessageType } from "../ws-frames.js";
import { WsTransport } from "../ws-transport.js";
import { createWsTestCluster } from "./test-harness.js";
import { waitFor } from "./wait-helpers.js";

const OLD = "2026-01-01T00:00:00.000Z";
const NEW = "2026-01-01T00:00:01.000Z";

function file(id: string, path = `${id}.txt`) {
	return {
		id,
		path,
		content: "fixture",
		is_binary: 0,
		size_bytes: 7,
		created_at: OLD,
		modified_at: OLD,
		deleted: 0,
		created_by: null,
		host_origin: "source",
	};
}

/** Store a row without a change_log entry, so only a backfill can send it. */
function putFixture(db: Database, row: ReturnType<typeof file>) {
	db.run(
		"INSERT INTO files (id, path, content, is_binary, size_bytes, created_at, modified_at, deleted, created_by, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		Object.values(row),
	);
}

const count = (db: Database, table: "change_log" | "sync_replay_holes") =>
	db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table} WHERE table_name = 'files'`).get()
		?.n;
const release = (db: Database) => db.run("UPDATE files SET path = 'freed.txt' WHERE id = 'owner'");
const backfillState = (transport: WsTransport) =>
	transport as unknown as { lastBackfillAt: number; backfillRunning: boolean };

beforeEach(clearColumnCache);

async function connected() {
	const cluster = await createWsTestCluster({
		spokeCount: 1,
		basePort: 0,
		testRunId: `holes-${crypto.randomUUID()}`,
		inMemoryDb: true,
		initializeDb: (db) => {
			applySchema(db);
			applyMetricsSchema(db);
		},
	});
	const spoke = cluster.spokes[0];
	await waitFor({
		description: "the backfill on connect to finish",
		observe: () => backfillState(spoke.wsTransport),
		isReady: (state) => state.lastBackfillAt > 0 && !state.backfillRunning,
		timeoutMs: 10_000,
	});
	return { cluster, hub: cluster.hub, spoke };
}

test("#933 repeated backfills against one conflict log the version once; a newer one is sent and joins its hole", async () => {
	const { cluster, hub, spoke } = await connected();
	const received = spyOn(hub.wsTransport, "handleChangelogPush");
	const backfill = async () => {
		backfillState(spoke.wsTransport).lastBackfillAt = 0;
		return spoke.wsTransport.runBackfill();
	};
	const held = (...versions: string[]) =>
		waitFor({
			description: `held versions [${versions}] on the hub`,
			observe: () =>
				hub.db
					.query<{ v: string }, []>("SELECT incoming_modified_at AS v FROM sync_replay_holes")
					.all()
					.map((hole) => hole.v),
			isReady: (found) => found.join() === versions.join(),
			timeoutMs: 5_000,
		});
	try {
		putFixture(hub.db, file("owner", "occupied.txt"));
		putFixture(spoke.db, file("b", "occupied.txt"));
		expect((await backfill()).backfilled).toBe(1);
		await held(OLD);
		for (let round = 0; round < 3; round++) await backfill();
		expect(count(spoke.db, "change_log")).toBe(1);
		expect(count(hub.db, "sync_replay_holes")).toBe(1);

		spoke.db.run("UPDATE files SET content = 'newer', modified_at = ? WHERE id = 'b'", [NEW]);
		expect((await backfill()).backfilled).toBe(1);
		await held(NEW);
		await backfill();
		expect(count(spoke.db, "change_log")).toBe(2);

		release(hub.db);
		spoke.wsTransport.retryUnacknowledgedChangelog(0);
		spoke.wsTransport.retryUnacknowledgedChangelog(300_000);
		await held();
		expect(hub.db.query("SELECT content FROM files WHERE id = 'b'").get()).toEqual({
			content: "newer",
		});
	} finally {
		received.mockRestore();
		await cluster.cleanup();
	}
}, 40_000);

for (const role of ["spoke", "hub"] as const) {
	test(`#933 a ${role} drops batches queued behind a failed one, sends no ACK, and stores both later`, async () => {
		const { cluster, hub, spoke } = await connected();
		const [receiver, sender] = role === "spoke" ? [spoke, hub] : [hub, spoke];
		const received = spyOn(receiver.wsTransport, "handleChangelogPush");
		const acked = spyOn(sender.wsTransport, "handleChangelogAck");
		const stored = () =>
			receiver.db
				.query<{ id: string }, []>("SELECT id FROM files ORDER BY id")
				.all()
				.map((row) => row.id);
		const client = spoke.wsClient as unknown as { reconnectInterval: number };
		try {
			receiver.db.run(
				"CREATE TRIGGER fail BEFORE INSERT ON files WHEN NEW.id = 'a' BEGIN SELECT RAISE(ABORT, 'disk trouble'); END",
			);
			for (const id of ["a", "b"]) {
				insertRow(sender.db, "files", file(id), sender.siteId);
				sender.wsTransport.drainChangelog(receiver.siteId);
			}
			await waitFor({
				description: "the batch to fail again on a second socket",
				observe: () => received.mock.calls.length,
				isReady: (n) => n >= 2,
				timeoutMs: 10_000,
			});
			// Each socket got as far as the failing batch and no further.
			for (const [, payload] of received.mock.calls) {
				expect(payload.entries[0]?.row_id).toBe("a");
			}
			expect(stored()).toEqual([]);
			expect(acked).not.toHaveBeenCalled();
			if (role === "spoke") expect(client.reconnectInterval).toBe(4);

			receiver.db.run("DROP TRIGGER fail");
			await waitFor({
				description: "both batches stored after the cause is gone",
				observe: stored,
				isReady: (ids) => ids.length === 2,
				timeoutMs: 15_000,
			});
		} finally {
			received.mockRestore();
			acked.mockRestore();
			await cluster.cleanup();
		}
	}, 40_000);
}

test("#933 a failed batch among frames queued during the handshake drops the ones behind it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "bound-handshake-queue-"));
	const [hubKeys, spokeKeys] = await Promise.all([
		ensureKeypair(join(dir, "hub")),
		ensureKeypair(join(dir, "spoke")),
	]);
	const keyring = {
		hosts: Object.fromEntries(
			[hubKeys, spokeKeys].map((keys) => [
				keys.siteId,
				{
					public_keys: { "ml-dsa-87": encodeKeyringPublicKey(keys) },
					url: "http://localhost",
				},
			]),
		),
	};
	const hubKeyManager = new KeyManager(hubKeys, hubKeys.siteId);
	const spokeKeyManager = new KeyManager(spokeKeys, spokeKeys.siteId);
	await Promise.all([hubKeyManager.init(keyring), spokeKeyManager.init(keyring)]);

	using db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	db.run(
		"CREATE TRIGGER fail BEFORE INSERT ON files WHEN NEW.id = 'a' BEGIN SELECT RAISE(ABORT, 'disk trouble'); END",
	);
	const batches = ["a", "b"].map((id, i) => ({
		entries: [
			{
				hlc: `2026-01-01T00:00:0${i + 1}.000Z_0000_hub0`,
				table_name: "files",
				row_id: id,
				site_id: hubKeys.siteId,
				timestamp: OLD,
				row_data: file(id),
			},
		],
	}));

	// A hub that sends both batches right behind its handshake response.
	const sessions = new WeakMap<object, Uint8Array>();
	const acks: unknown[] = [];
	const replayCache = new HandshakeReplayCache();
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response(null, { status: 400 })),
		websocket: {
			async message(ws, message) {
				const frame = new Uint8Array(message as Buffer);
				const session = sessions.get(ws);
				if (session) {
					const decoded = decodeFrame(frame, session);
					if (decoded.ok && decoded.value.type === WsMessageType.CHANGELOG_ACK) {
						acks.push(decoded.value.payload);
					}
					return;
				}
				const accepted = await acceptHandshakeInit(frame, {
					keyManager: hubKeyManager,
					hubSiteId: hubKeys.siteId,
					replayCache,
				});
				if (!accepted.ok) throw new Error(accepted.error.message);
				const { responseFrame, sessionKey } = accepted.value;
				sessions.set(ws, sessionKey);
				ws.send(responseFrame);
				for (const batch of batches) {
					ws.send(encodeFrame(WsMessageType.CHANGELOG_PUSH, batch, sessionKey));
				}
			},
		},
	});

	const transport = new WsTransport({
		db,
		siteId: spokeKeys.siteId,
		eventBus: new TypedEventEmitter(),
		isHub: false,
	});
	const client = new WsSyncClient({
		hubUrl: `http://127.0.0.1:${server.port}`,
		privateKey: spokeKeys.privateKey,
		siteId: spokeKeys.siteId,
		keyManager: spokeKeyManager,
		hubSiteId: hubKeys.siteId,
		wsTransport: transport,
		backfillIntervalSeconds: 0,
	});
	// Hold the client's verification until both batches are queued behind it.
	const queue = client as unknown as { handshakeBacklog: Uint8Array[] | null };
	const { signature } = spokeKeyManager.suite;
	const verify = signature.verify.bind(signature);
	const verifying = spyOn(signature, "verify").mockImplementation(async (...args) => {
		if (queue.handshakeBacklog) {
			await waitFor({
				description: "both batches to queue during the handshake",
				observe: () => queue.handshakeBacklog?.length,
				isReady: (n) => n === batches.length,
				timeoutMs: 5_000,
			});
		}
		return verify(...args);
	});
	const received = spyOn(transport, "handleChangelogPush");
	const stored = () => db.query("SELECT id FROM files ORDER BY id").all();
	try {
		await client.connect();
		await waitFor({
			description: "the first batch to fail again on a second socket",
			observe: () => received.mock.calls.length,
			isReady: (n) => n >= 2,
			timeoutMs: 10_000,
		});
		for (const [, payload] of received.mock.calls) {
			expect(payload.entries[0]?.row_id).toBe("a");
		}
		expect(stored()).toEqual([]);
		expect(acks).toEqual([]);
		// A failed frame is not a failed handshake: the backoff carries over.
		expect((client as unknown as { reconnectInterval: number }).reconnectInterval).toBe(4);

		db.run("DROP TRIGGER fail");
		await waitFor({
			description: "both batches acknowledged after the cause is gone",
			observe: () => acks.length,
			isReady: (n) => n === 2,
			timeoutMs: 15_000,
		});
		expect(stored()).toEqual([{ id: "a" }, { id: "b" }]);
	} finally {
		verifying.mockRestore();
		received.mockRestore();
		client.close();
		transport.stop();
		server.stop(true);
		await cleanupTmpDir(dir);
	}
}, 40_000);

test("#933 redacting a held memory releases the ACK while the key is still taken", async () => {
	const { cluster, hub, spoke } = await connected();
	const confirmed = () => getPeerCursor(spoke.db, hub.siteId)?.last_confirmed ?? HLC_ZERO;
	const memory = (id: string) => ({
		id,
		key: "taken",
		value: "fixture",
		source: "t",
		created_at: OLD,
		modified_at: OLD,
		last_accessed_at: OLD,
		deleted: 0,
		tier: "default",
		agent_id: "aux",
	});
	const newest = () =>
		spoke.db
			.query<{ hlc: string }, []>(
				"SELECT max(hlc) AS hlc FROM change_log WHERE table_name = 'semantic_memory' AND row_id = 'held'",
			)
			.get()?.hlc ?? "";
	const journal = () => hub.db.query("SELECT row_id FROM sync_replay_holes").all();
	try {
		// Logged under the spoke, so the hub does not send its row back and conflict there.
		insertRow(hub.db, "semantic_memory", memory("owner"), spoke.siteId);
		insertRow(spoke.db, "semantic_memory", memory("held"), spoke.siteId);
		spoke.wsTransport.drainChangelog(hub.siteId);
		await waitFor({
			description: "the hub to hold the memory",
			observe: journal,
			isReady: (rows) => rows.length === 1,
			timeoutMs: 5_000,
		});
		expect(journal()).toEqual([{ row_id: "held" }]);
		expect(confirmed() < newest()).toBe(true);

		const redaction = { value: "[redacted]", deleted: 1 };
		updateRow(spoke.db, "semantic_memory", "held", redaction, spoke.siteId, { modifiedAt: NEW });
		spoke.wsTransport.drainChangelog(hub.siteId);
		await waitFor({
			description: "the redaction to release the ACK",
			observe: confirmed,
			isReady: (hlc) => hlc >= newest(),
			timeoutMs: 5_000,
		});
		expect(journal()).toEqual([]);
		const stored = hub.db.query("SELECT id, value, deleted FROM semantic_memory ORDER BY id");
		expect(stored.all()).toEqual([
			{ id: "held", ...redaction },
			{ id: "owner", value: "fixture", deleted: 0 },
		]);
	} finally {
		await cluster.cleanup();
	}
}, 30_000);

test("#933 a spoke holds a hub change, and a real row pull retires it", async () => {
	const { cluster, hub, spoke } = await connected();
	const confirmed = () => getPeerCursor(hub.db, spoke.siteId)?.last_confirmed ?? HLC_ZERO;
	try {
		putFixture(spoke.db, file("owner", "occupied.txt"));
		insertRow(hub.db, "files", file("b", "occupied.txt"), hub.siteId);
		hub.wsTransport.drainChangelog(spoke.siteId);
		await waitFor({
			description: "the spoke to hold the change",
			observe: () => count(spoke.db, "sync_replay_holes"),
			isReady: (n) => n === 1,
			timeoutMs: 5_000,
		});
		const pull = () => spoke.wsTransport.requestRowPull([{ table: "files", pks: ["b"] }]);
		expect(await pull()).toMatchObject({ applied: 0, failed: 1 });
		expect(count(spoke.db, "sync_replay_holes")).toBe(1);

		release(spoke.db);
		expect(await pull()).toMatchObject({ applied: 1, failed: 0 });
		expect(count(spoke.db, "sync_replay_holes")).toBe(0);

		const held = hub.db
			.query<{ hlc: string }, []>("SELECT hlc FROM change_log WHERE row_id = 'b'")
			.get()?.hlc;
		if (!held) throw new Error("missing change");
		expect(confirmed() < held).toBe(true);
		hub.wsTransport.retryUnacknowledgedChangelog(0);
		hub.wsTransport.retryUnacknowledgedChangelog(300_000);
		await waitFor({
			description: "the hub to receive the ACK",
			observe: confirmed,
			isReady: (hlc) => hlc >= held,
			timeoutMs: 5_000,
		});
	} finally {
		await cluster.cleanup();
	}
}, 30_000);
