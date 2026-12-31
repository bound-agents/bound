// #1083 requirements for recording pulls that changed nothing, through the
// core recorder and through WsTransport.runBackfill with real hub and spoke
// databases whose `users` tables differ by one column.

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	applySchema,
	getBackfillableEntriesSorted,
	installRowHashInvalidationTriggers,
	loadRowEquivalences,
	readRedactionMark,
	recordNoOpPulls,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { applySnapshotRowsWithCounts, clearColumnCache } from "../reducers.js";
import {
	decodeFrame,
	type RowPullRequestPayload,
	type RowPullResponsePayload,
	WsMessageType,
} from "../ws-frames.js";
import { WsTransport } from "../ws-transport.js";

const at = (n: number) => `2026-12-01T00:00:0${n}.000Z`;

beforeEach(() => clearColumnCache());

function host(withColumn = false, table = "users"): Database {
	const db = new Database(":memory:");
	applySchema(db);
	db.run("INSERT OR REPLACE INTO host_meta (key, value) VALUES ('site_id', ?)", [
		`site-${Math.random()}`,
	]);
	if (withColumn) {
		db.run(`ALTER TABLE ${table} ADD COLUMN future_column TEXT`);
		installRowHashInvalidationTriggers(db);
		clearColumnCache();
	}
	return db;
}

function insert(db: Database, id: string, name = `name-${id}`): void {
	db.run(
		"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, 0)",
		[id, name, at(0), at(1)],
	);
}

function recordCount(db: Database): number {
	return (db.query("SELECT count(*) AS n FROM row_hash_equivalences").get() as { n: number }).n;
}

/** Diff and pull `pks` of users from `hub` into `spoke`; returns the pieces the recorder needs. */
function pullAndApply(hub: Database, spoke: Database) {
	const local = getBackfillableEntriesSorted(spoke, "users");
	const remote = getBackfillableEntriesSorted(hub, "users");
	const before = new Map(local.map((e) => [e.pk, e.hash]));
	const rows = hub.query("SELECT * FROM users").all() as Array<Record<string, unknown>>;
	const applied = new Set<string>();
	clearColumnCache();
	applySnapshotRowsWithCounts(spoke, "users", rows, undefined, applied);
	const receivedHashes = new Map(remote.map((e) => [e.pk, e.hash]));
	return { before, remote, applied, receivedHashes, chunked: new Set<string>() };
}

describe("recording no-op pulls (#1083 requirements)", () => {
	it("req 1: a row the hub changed between advertising and answering is not recorded", async () => {
		using hub = host(true);
		using spoke = host();
		insert(hub, "a");
		insert(spoke, "a");
		const p = pullAndApply(hub, spoke);
		p.receivedHashes.set("a", "hash-of-a-later-image");
		expect(await recordNoOpPulls(spoke, "hub", "users", p.before, p.remote, p)).toBe(0);
		expect(recordCount(spoke)).toBe(0);
	});

	it("req 2: a row sent in column chunks is not recorded; other rows still are", async () => {
		using hub = host(true);
		using spoke = host();
		for (const id of ["a", "b"]) {
			insert(hub, id);
			insert(spoke, id);
		}
		const p = pullAndApply(hub, spoke);
		p.chunked.add("a");
		expect(await recordNoOpPulls(spoke, "hub", "users", p.before, p.remote, p)).toBe(1);
		expect([...loadRowEquivalences(spoke, "hub", "users").keys()]).toEqual(["b"]);
	});

	it("req 3: failed, version-skipped and redaction-merged rows are not recorded", async () => {
		using hub = host(true);
		using spoke = host();
		for (const id of ["failed", "skipped", "merged", "ok"]) {
			insert(hub, id);
			insert(spoke, id);
		}
		const p = pullAndApply(hub, spoke);
		// The apply reports only rows it wrote as sent; a failed, skipped or
		// merged row is absent from `applied`, which the recorder trusts.
		for (const pk of ["failed", "skipped", "merged"]) p.applied.delete(pk);
		expect(await recordNoOpPulls(spoke, "hub", "users", p.before, p.remote, p)).toBe(1);
		expect([...loadRowEquivalences(spoke, "hub", "users").keys()]).toEqual(["ok"]);
	});

	it("req 3: the apply itself leaves a version-skipped row out of `applied`", () => {
		using hub = host(true);
		using spoke = host();
		insert(hub, "a");
		spoke.run(
			"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES ('a', 'newer', ?, ?, 0)",
			[at(0), at(9)],
		);
		const applied = new Set<string>();
		const rows = hub.query("SELECT * FROM users").all() as Array<Record<string, unknown>>;
		const counts = applySnapshotRowsWithCounts(spoke, "users", rows, undefined, applied);
		expect(counts.skipped).toBe(1);
		expect(applied.size).toBe(0);
	});

	it("req 4: a local write between pass start and recording is not recorded", async () => {
		using hub = host(true);
		using spoke = host();
		for (const id of ["a", "b"]) {
			insert(hub, id);
			insert(spoke, id);
		}
		const p = pullAndApply(hub, spoke);
		spoke.run("UPDATE users SET display_name = 'local edit' WHERE id = 'a'");
		expect(await recordNoOpPulls(spoke, "hub", "users", p.before, p.remote, p)).toBe(1);
		expect([...loadRowEquivalences(spoke, "hub", "users").keys()]).toEqual(["b"]);
	});

	it("real redaction merge: the merged row is applied but not reported as written as sent", () => {
		using db = host();
		const msg = (content: string, seconds: number) => ({
			id: "m1",
			thread_id: "t",
			role: "user",
			content,
			model_id: null,
			tool_name: null,
			created_at: at(0),
			modified_at: at(seconds),
			host_origin: "h",
			deleted: 0,
		});
		applySnapshotRowsWithCounts(db, "messages", [msg("[redacted]", 2)]);
		const applied = new Set<string>();
		const counts = applySnapshotRowsWithCounts(
			db,
			"messages",
			[msg("the secret", 5)],
			undefined,
			applied,
		);
		expect(counts.applied).toBe(1);
		expect((db.query("SELECT content FROM messages").get() as { content: string }).content).toBe(
			"[redacted]",
		);
		expect(applied.has("m1")).toBe(false);
	});

	it("real summary fix-up: a thread whose summary is cleared on receipt is not reported", () => {
		using db = host();
		const message = (id: string, content: string, created: number, modified = created) => ({
			id,
			thread_id: "t",
			role: "user",
			content,
			model_id: null,
			tool_name: null,
			created_at: at(created),
			modified_at: at(modified),
			host_origin: "h",
			deleted: 0,
		});
		applySnapshotRowsWithCounts(db, "messages", [
			message("m1", "the secret", 1),
			message("m2", "x", 2),
		]);
		// The peer summarised both messages before it heard of any redaction.
		const coverage = JSON.stringify({
			v: 1,
			status: "ok",
			throughCreatedAt: at(2),
			throughId: "m2",
			redactions: readRedactionMark(db, "t", at(2)),
			failures: 0,
		});
		applySnapshotRowsWithCounts(db, "messages", [message("m1", "[redacted]", 1, 3)]);
		const threadRow = {
			id: "t",
			user_id: "u",
			interface: "web",
			host_origin: "h",
			color: 0,
			title: "a title",
			summary: "recap of the secret",
			summary_through: at(2),
			summary_model_id: "default",
			summary_coverage: coverage,
			created_at: at(0),
			last_message_at: at(2),
			modified_at: at(6),
			deleted: 0,
		};
		const applied = new Set<string>();
		const counts = applySnapshotRowsWithCounts(db, "threads", [threadRow], undefined, applied);
		expect(counts.applied).toBe(1);
		expect(
			(db.query("SELECT summary FROM threads").get() as { summary: string | null }).summary,
		).toBeNull();
		expect(applied.has("t")).toBe(false);
	});

	it("the delete trigger, the load query and the deletes use the primary key", () => {
		using db = host();
		const plan = (sql: string) =>
			(db.query(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>)
				.map((row) => row.detail)
				.join("; ");
		// The trigger body looks a row up by (table_name, pk) alone.
		expect(
			plan("DELETE FROM row_hash_equivalences WHERE table_name = 'users' AND pk = 'a'"),
		).toContain("(table_name=? AND pk=?)");
		expect(
			plan(
				"DELETE FROM row_hash_equivalences WHERE table_name = 'users' AND peer_site_id = 'p' AND pk = 'a'",
			),
		).toContain("(table_name=? AND pk=? AND peer_site_id=?)");
		expect(
			plan(
				"SELECT pk, local_hash, remote_hash FROM row_hash_equivalences WHERE table_name = 'users' AND peer_site_id = 'p'",
			),
		).toContain("USING PRIMARY KEY (table_name=?)");
		// Replacing other peers' records touches only the recorded row.
		expect(
			plan(
				"DELETE FROM row_hash_equivalences WHERE table_name = 'users' AND pk = 'a' AND peer_site_id != 'p'",
			),
		).toContain("(table_name=? AND pk=?)");
	});

	it("one page's recording never walks the pass's loaded records or other rows' records", async () => {
		using hub = host(true);
		using spoke = host();
		for (const id of ["a", "b", "c"]) {
			insert(hub, id);
			insert(spoke, id);
		}
		const first = pullAndApply(hub, spoke);
		expect(
			await recordNoOpPulls(spoke, "old-hub", "users", first.before, first.remote, first),
		).toBe(3);
		// Records loaded for the pass may only be probed by pk, never iterated.
		class ProbeOnly<K, V> extends Map<K, V> {
			override keys(): MapIterator<K> {
				throw new Error("walked");
			}
			override entries(): MapIterator<[K, V]> {
				throw new Error("walked");
			}
			override [Symbol.iterator](): MapIterator<[K, V]> {
				throw new Error("walked");
			}
		}
		const existing = new ProbeOnly([...loadRowEquivalences(spoke, "old-hub", "users")]);
		const p = pullAndApply(hub, spoke);
		// One page holding only row a, recorded against a new hub.
		const page = {
			...p,
			before: new Map([["a", p.before.get("a") as string]]),
			remote: p.remote.filter((e) => e.pk === "a"),
			existing,
		};
		expect(await recordNoOpPulls(spoke, "new-hub", "users", page.before, page.remote, page)).toBe(
			1,
		);
		// Row a has one record, the new hub's; the former hub's records of rows
		// not on this page stay until those rows are pulled, deleted or re-columned.
		expect([...loadRowEquivalences(spoke, "new-hub", "users").keys()]).toEqual(["a"]);
		expect([...loadRowEquivalences(spoke, "old-hub", "users").keys()]).toEqual(["b", "c"]);
	});

	it("req 5: records go on delete, on a column-set change, and on replacement", async () => {
		using hub = host(true);
		using spoke = host();
		for (const id of ["a", "b"]) {
			insert(hub, id);
			insert(spoke, id);
		}
		let p = pullAndApply(hub, spoke);
		expect(await recordNoOpPulls(spoke, "hub", "users", p.before, p.remote, p)).toBe(2);
		spoke.run("DELETE FROM users WHERE id = 'a'");
		expect([...loadRowEquivalences(spoke, "hub", "users").keys()]).toEqual(["b"]);

		// Replacement: a record for another peer removes this table's records for "hub".
		p = pullAndApply(hub, spoke);
		expect(await recordNoOpPulls(spoke, "other", "users", p.before, p.remote, p)).toBe(1);
		expect(loadRowEquivalences(spoke, "hub", "users").size).toBe(0);
		expect(loadRowEquivalences(spoke, "other", "users").size).toBe(1);

		// Column-set change: startup sees the new column and clears the table's records.
		spoke.run("ALTER TABLE users ADD COLUMN future_column TEXT");
		installRowHashInvalidationTriggers(spoke);
		expect(recordCount(spoke)).toBe(0);
	});

	it("req 5: a stale record for a re-pulled row is deleted when it no longer qualifies", async () => {
		using hub = host(true);
		using spoke = host();
		insert(hub, "a");
		insert(spoke, "a");
		let p = pullAndApply(hub, spoke);
		await recordNoOpPulls(spoke, "hub", "users", p.before, p.remote, p);
		const existing = loadRowEquivalences(spoke, "hub", "users");
		p = pullAndApply(hub, spoke);
		p.applied.clear();
		expect(
			await recordNoOpPulls(spoke, "hub", "users", p.before, p.remote, { ...p, existing }),
		).toBe(0);
		expect(recordCount(spoke)).toBe(0);
	});
});

// ── Through the transport ────────────────────────────────────────────────

const key = new Uint8Array(32).fill(7);

function connect(
	spokeDb: Database,
	hubDb: Database,
	opts: {
		table?: string;
		/** Return false to drop a response frame; may rewrite it in place. */
		response?: (payload: RowPullResponsePayload, index: number) => boolean;
		beforeAnswer?: () => void;
	} = {},
) {
	const table = opts.table ?? "users";
	const hub = new WsTransport({
		db: hubDb,
		siteId: "hub-1",
		eventBus: new TypedEventEmitter(),
		isHub: true,
	});
	const spoke = new WsTransport({
		db: spokeDb,
		siteId: "spoke-1",
		eventBus: new TypedEventEmitter(),
		isHub: false,
	});
	let index = 0;
	hub.addPeer(
		"spoke-1",
		(frame) => {
			const decoded = decodeFrame(frame, key);
			if (decoded.ok && decoded.value.type === WsMessageType.ROW_PULL_RESPONSE) {
				const payload = decoded.value.payload as RowPullResponsePayload;
				if (opts.response && !opts.response(payload, index++)) return true;
				queueMicrotask(() => spoke.handleRowPullResponse(payload));
			}
			return true;
		},
		key,
	);
	spoke.addPeer(
		"hub-1",
		(frame) => {
			const decoded = decodeFrame(frame, key);
			if (decoded.ok && decoded.value.type === WsMessageType.ROW_PULL_REQUEST) {
				const payload = decoded.value.payload as RowPullRequestPayload;
				queueMicrotask(() => {
					opts.beforeAnswer?.();
					hub.handleRowPullRequest("spoke-1", payload);
				});
			}
			return true;
		},
		key,
	);
	// The hub's advertisement: per-row entries, as a real exchange sends.
	spoke.requestConsistency = async () => {
		const entries = getBackfillableEntriesSorted(hubDb, table);
		return new Map([[table, { count: entries.length, pks: entries.map((e) => e.pk), entries }]]);
	};
	return { hub, spoke };
}

describe("runBackfill with column skew (#1083)", () => {
	let transports: WsTransport[] = [];
	afterEach(() => {
		for (const t of transports) t.stop();
		transports = [];
	});

	async function passes(
		spokeDb: Database,
		hubDb: Database,
		n: number,
		opts?: Parameters<typeof connect>[2],
	): Promise<number[]> {
		const { hub, spoke } = connect(spokeDb, hubDb, opts);
		transports.push(hub, spoke);
		const pulled: number[] = [];
		for (let i = 0; i < n; i++) {
			clearColumnCache();
			// Each pass is a fresh periodic pass; skip the 5-minute cooldown.
			(spoke as unknown as { lastBackfillAt: number }).lastBackfillAt = 0;
			const result = await spoke.runBackfill({ trigger: "periodic" } as never);
			pulled.push(result.requested);
		}
		return pulled;
	}

	for (const direction of ["hub newer", "spoke newer"] as const) {
		it(`${direction}: pulls the skewed rows once, then none`, async () => {
			using hubDb = host(direction === "hub newer");
			using spokeDb = host(direction === "spoke newer");
			for (const id of ["a", "b", "c"]) {
				insert(hubDb, id);
				insert(spokeDb, id);
			}
			expect(await passes(spokeDb, hubDb, 3)).toEqual([3, 0, 0]);
			expect(recordCount(spokeDb)).toBe(3);
		});
	}

	it("a row that fails to apply does not stop the table's other rows being recorded", async () => {
		using hubDb = host(true);
		using spokeDb = host();
		for (const id of ["a", "b"]) {
			insert(hubDb, id);
			insert(spokeDb, id);
		}
		// Row 'a' fails on the spoke every time.
		spokeDb.run(
			"CREATE TRIGGER fail_a BEFORE UPDATE ON users WHEN NEW.id = 'a' BEGIN SELECT RAISE(ABORT, 'no'); END",
		);
		expect(await passes(spokeDb, hubDb, 2)).toEqual([2, 1]);
		expect([...loadRowEquivalences(spokeDb, "hub-1", "users").keys()]).toEqual(["b"]);
	});

	it("req 6: without skew nothing is recorded and equivalences are read once per table", async () => {
		using hubDb = host();
		using spokeDb = host();
		insert(hubDb, "a");
		insert(spokeDb, "a");
		insert(hubDb, "b");
		const reads: string[] = [];
		const query = spokeDb.query.bind(spokeDb);
		spokeDb.query = ((sql: string) => {
			if (sql.includes("FROM row_hash_equivalences")) reads.push(sql);
			return query(sql);
		}) as typeof spokeDb.query;
		expect(await passes(spokeDb, hubDb, 2)).toEqual([1, 0]);
		// One range read per advertised table per pass (only `users` here), no per-row query.
		expect(reads.length).toBe(2);
		expect(recordCount(spokeDb)).toBe(0);
	});

	it("req 7: a failure while recording leaves the pull applied and the pass complete", async () => {
		using hubDb = host(true);
		using spokeDb = host();
		insert(hubDb, "a");
		insert(spokeDb, "a");
		spokeDb.run(
			"CREATE TRIGGER no_records BEFORE INSERT ON row_hash_equivalences BEGIN SELECT RAISE(ABORT, 'disk'); END",
		);
		const { hub, spoke } = connect(spokeDb, hubDb);
		transports.push(hub, spoke);
		const result = await spoke.runBackfill({ trigger: "periodic" } as never);
		expect(result.pulled).toBe(1);
		expect(result.incomplete).toBeUndefined();
		expect(recordCount(spokeDb)).toBe(0);
	});

	const many = (db: Database, n: number) => {
		for (let i = 0; i < n; i++) insert(db, `r${String(i).padStart(4, "0")}`);
	};
	const pass = async (spoke: WsTransport) => {
		clearColumnCache();
		(spoke as unknown as { lastBackfillAt: number }).lastBackfillAt = 0;
		return spoke.runBackfill({ trigger: "periodic" } as never);
	};

	it("several pages (250 rows): every page is recorded and the next pass pulls nothing", async () => {
		using hubDb = host(true);
		using spokeDb = host();
		many(hubDb, 250);
		many(spokeDb, 250);
		let frames = 0;
		expect(
			await passes(spokeDb, hubDb, 2, {
				response: () => {
					frames++;
					return true;
				},
			}),
		).toEqual([250, 0]);
		expect(frames).toBeGreaterThanOrEqual(3);
		expect(recordCount(spokeDb)).toBe(250);
	});

	for (const interruption of ["timeout", "abandoned"] as const) {
		it(`${interruption} partway: finished pages are recorded, the next pass pulls only the rest`, async () => {
			using hubDb = host(true);
			using spokeDb = host();
			many(hubDb, 250);
			many(spokeDb, 250);
			const statics = WsTransport as unknown as { CATCHUP_IDLE_MS: number };
			const idle = statics.CATCHUP_IDLE_MS;
			if (interruption === "timeout") statics.CATCHUP_IDLE_MS = 50;
			let cut = true;
			let spoke: WsTransport | undefined;
			const conn = connect(spokeDb, hubDb, {
				// Deliver the first two pages (200 rows), then go silent.
				response: (_payload, index) => {
					if (!cut || index < 2) return true;
					if (index === 2 && interruption === "abandoned") {
						setTimeout(() => spoke?.removePeer("hub-1"), 20);
					}
					return false;
				},
			});
			spoke = conn.spoke;
			transports.push(conn.hub, conn.spoke);
			try {
				await expect(pass(conn.spoke)).rejects.toThrow();
			} finally {
				statics.CATCHUP_IDLE_MS = idle;
			}
			expect(recordCount(spokeDb)).toBe(200);
			cut = false;
			const again = connect(spokeDb, hubDb);
			transports.push(again.hub, again.spoke);
			expect((await pass(again.spoke)).requested).toBe(50);
			expect(recordCount(spokeDb)).toBe(250);
		});
	}

	it("a stop during the pull writes no record after it", async () => {
		using hubDb = host(true);
		using spokeDb = host();
		many(hubDb, 150);
		many(spokeDb, 150);
		let spoke: WsTransport | undefined;
		const conn = connect(spokeDb, hubDb, {
			response: (_payload, index) => {
				// Stop as the first page arrives: its recording is queued but must not write.
				if (index === 0) queueMicrotask(() => queueMicrotask(() => spoke?.stop()));
				return true;
			},
		});
		spoke = conn.spoke;
		transports.push(conn.hub, conn.spoke);
		await expect(pass(conn.spoke)).rejects.toThrow();
		await new Promise((r) => setTimeout(r, 20));
		expect(recordCount(spokeDb)).toBeLessThanOrEqual(100);
	});

	it("a recording queued before stop() but starting after it writes nothing, and the pass still settles", async () => {
		using hubDb = host(true);
		using spokeDb = host();
		many(hubDb, 150);
		many(spokeDb, 150);
		let spoke: WsTransport | undefined;
		const conn = connect(spokeDb, hubDb, {
			response: (payload, index) => {
				if (index > 0) return false;
				// Apply page 1 (queues its recording), then stop in the same task,
				// before the queued recording has started.
				queueMicrotask(() => {
					spoke?.handleRowPullResponse(payload);
					spoke?.stop();
				});
				return false;
			},
		});
		spoke = conn.spoke;
		transports.push(conn.hub, conn.spoke);
		await expect(pass(conn.spoke)).rejects.toThrow();
		await new Promise((r) => setTimeout(r, 20));
		expect(recordCount(spokeDb)).toBe(0);
	});

	it("a real hub change between advertising and answering is not recorded", async () => {
		using hubDb = host(true);
		using spokeDb = host();
		for (const id of ["a", "b"]) {
			insert(hubDb, id);
			insert(spokeDb, id);
		}
		let changed = false;
		const beforeAnswer = () => {
			if (changed) return;
			changed = true;
			// Same modified_at, so only the new column differs from what was advertised.
			hubDb.run("UPDATE users SET future_column = 'later' WHERE id = 'a'");
		};
		expect(await passes(spokeDb, hubDb, 2, { beforeAnswer })).toEqual([2, 1]);
		expect([...loadRowEquivalences(spokeDb, "hub-1", "users").keys()]).toEqual(["a", "b"]);
	});

	it("a column-chunked row (blank skeleton plus chunk) is not recorded", async () => {
		using hubDb = host(true);
		using spokeDb = host();
		for (const id of ["a", "b"]) {
			insert(hubDb, id);
			insert(spokeDb, id);
		}
		const response = (payload: RowPullResponsePayload) => {
			// As a chunking sender would: blank the oversized column, chunk it after.
			const row = payload.rows.find((r) => (r as { id?: string }).id === "a") as
				Record<string, unknown> | undefined;
			if (row) {
				row.display_name = "";
				Object.assign(payload, { col_chunk_row_id: "a", col_chunk_data: "name-a" });
			}
			return true;
		};
		const { hub, spoke } = connect(spokeDb, hubDb, { response });
		transports.push(hub, spoke);
		await pass(spoke);
		expect([...loadRowEquivalences(spokeDb, "hub-1", "users").keys()]).toEqual(["b"]);
	});

	it("a row with NULL modified_at on the hub only is pulled on every pass", async () => {
		using hubDb = host(true, "messages");
		using spokeDb = host();
		const message = (db: Database, modified: string | null) =>
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES ('m', 't', 'user', 'x', ?, ?, 'h', 0)",
				[at(0), modified],
			);
		message(hubDb, null);
		message(spokeDb, at(1));
		const pulled = await passes(spokeDb, hubDb, 2, { table: "messages" });
		// Known limit: the NULL-versioned image is version-skipped, so nothing is recorded.
		expect(pulled).toEqual([1, 1]);
		expect(recordCount(spokeDb)).toBe(0);
	});
});
