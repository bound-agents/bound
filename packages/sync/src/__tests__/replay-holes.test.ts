import { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	clearSyncRecoveryPeer,
	insertRow,
	listSyncRecoveryConflictLines,
	reconcileSyncRecoveryLocalState,
	syncRecoveryConflictHeading,
} from "@bound/core";
import {
	type ChangeLogEntry,
	HLC_ZERO,
	type SyncedTableName,
	TypedEventEmitter,
} from "@bound/shared";
import fc from "fast-check";
import { getPeerCursor } from "../peer-cursor.js";
import { applySnapshotRowsWithCounts, clearColumnCache, replayEvents } from "../reducers.js";
import { MAX_REPLAY_HOLES_PER_PEER, retireSatisfiedReplayHoles } from "../replay-holes.js";
import { WsMessageType } from "../ws-frames.js";
import { WsTransport } from "../ws-transport.js";

const PEER = "source";
const at = (n: number) => `2026-01-01T00:00:${String(n).padStart(2, "0")}.000Z`;
const hlc = (n: number) => `${at(n)}_0000_src0`;

function file(id: string, path = `${id}.txt`, version = 0) {
	return {
		id,
		path,
		content: "private-text",
		is_binary: 0,
		size_bytes: 12,
		created_at: at(0),
		modified_at: at(version),
		deleted: 0,
		created_by: null,
		host_origin: PEER,
	};
}

function event(n: number, id: string, path = `${id}-new.txt`, version = n): ChangeLogEntry {
	return {
		hlc: hlc(n),
		table_name: "files" as SyncedTableName,
		row_id: id,
		site_id: PEER,
		timestamp: at(n),
		row_data: JSON.stringify(file(id, path, version)),
	};
}

function receiver(path = ":memory:"): Database {
	const db = new Database(path);
	applySchema(db);
	applyMetricsSchema(db);
	return db;
}

function seeded(): Database {
	const db = receiver();
	for (const id of ["a", "b", "c", "d"]) insertRow(db, "files", file(id), PEER);
	insertRow(db, "files", file("owner", "taken.txt"), "local");
	return db;
}

const push = (db: Database, ...events: ChangeLogEntry[]) =>
	replayEvents(db, events, { peerSiteId: PEER }).inbound?.ackHlc;
const pathOf = (db: Database, id: string) =>
	db.query<{ path: string }, [string]>("SELECT path FROM files WHERE id = ?").get(id)?.path;
const holes = (db: Database) =>
	db
		.query<{ incoming_hlc: string }, []>(
			"SELECT incoming_hlc FROM sync_replay_holes ORDER BY incoming_hlc",
		)
		.all()
		.map((row) => row.incoming_hlc);
const received = (db: Database) => getPeerCursor(db, PEER)?.last_received;
const release = (db: Database) => db.run("UPDATE files SET path = 'freed.txt' WHERE id = 'owner'");

beforeEach(clearColumnCache);

for (const sibling of ["a", "c"]) {
	test(`#933 a conflict does not undo sibling ${sibling}`, () => {
		using db = seeded();
		push(db, event(1, "a"), event(2, "b", "taken.txt"), event(3, "c"));
		expect(pathOf(db, sibling)).toBe(`${sibling}-new.txt`);
	});
}

test("the acknowledgement stops before a hole across later batches and repeated delivery", () => {
	using db = seeded();
	const batch = [event(1, "a"), event(2, "b", "taken.txt"), event(3, "c")];
	expect(push(db, ...batch)).toBe(hlc(1));
	expect(received(db)).toBe(hlc(1));
	expect(push(db, event(4, "d"))).toBeNull();
	expect(pathOf(db, "d")).toBe("d-new.txt");
	expect(received(db)).toBe(hlc(1));

	const log = db.query("SELECT count(*) AS n FROM change_log").get();
	const again = replayEvents(db, batch, { peerSiteId: PEER });
	expect(again.inbound).toEqual({ ackHlc: hlc(1), heldTables: ["files"], newHoles: 0 });
	expect(db.query("SELECT count(*) AS n FROM change_log").get()).toEqual(log);
	expect(holes(db)).toEqual([hlc(2)]);
});

test("resolving one of two holes releases only the part before the other", () => {
	using db = seeded();
	insertRow(db, "files", file("owner2", "taken2.txt"), "local");
	const batch = [
		event(1, "a"),
		event(2, "b", "taken.txt"),
		event(3, "c"),
		event(4, "d", "taken2.txt"),
	];
	expect(push(db, ...batch)).toBe(hlc(1));
	release(db);
	expect(push(db, ...batch)).toBe(hlc(3));
	expect(holes(db)).toEqual([hlc(4)]);
	expect(received(db)).toBe(hlc(3));
});

test("an older version of the row does not retire its newer hole; a newer version retires both", () => {
	using db = seeded();
	push(db, event(2, "b", "taken.txt"), event(4, "b", "taken.txt"));
	expect(push(db, event(5, "b", "between.txt", 3))).toBeNull();
	expect(journal(db)).toEqual([[hlc(2), at(4)]]);
	expect(push(db, event(6, "b", "newest.txt"))).toBe(hlc(6));
	expect(holes(db)).toEqual([]);
	expect(received(db)).toBe(hlc(6));
});

const journal = (db: Database) =>
	db
		.query(
			"SELECT incoming_hlc, incoming_modified_at FROM sync_replay_holes ORDER BY incoming_hlc, row_id",
		)
		.values();

test("#949 more than 10,000 versions of one conflicting row hold one bounded record", () => {
	using db = seeded();
	const time = (n: number) => new Date(Date.parse(at(2)) + n).toISOString();
	const version = (n: number): ChangeLogEntry => ({
		...event(2, "b"),
		hlc: `${time(n)}_0000_src0`,
		row_data: JSON.stringify({ ...file("b", "taken.txt"), size_bytes: n, modified_at: time(n) }),
	});
	const last = MAX_REPLAY_HOLES_PER_PEER + 50;
	expect(push(db, event(1, "a"), version(0))).toBe(hlc(1));
	const versions = Array.from({ length: last + 1 }, (_, n) => version(n));
	for (let i = 1; i <= last; i += 500) {
		expect(push(db, ...versions.slice(i, i + 500))).toBeNull();
	}
	expect(journal(db)).toEqual([[hlc(2), time(last)]]);

	expect(push(db, event(30, "c"))).toBeNull();
	expect(pathOf(db, "c")).toBe("c-new.txt");
	expect(received(db)).toBe(hlc(1));

	release(db);
	// The sender kept everything after its last acknowledgement and sends it again.
	for (let i = 0; i <= last; i += 500) push(db, ...versions.slice(i, i + 500));
	expect(db.query("SELECT path, size_bytes FROM files WHERE id = 'b'").get()).toEqual({
		path: "taken.txt",
		size_bytes: last,
	});
	expect(holes(db)).toEqual([]);
	expect(push(db, event(30, "c"))).toBe(hlc(30));
	expect(received(db)).toBe(hlc(30));
});

test("#949 storing the first held version does not release the acknowledgement before the newest", () => {
	using db = seeded();
	push(db, event(2, "b", "taken.txt"), event(4, "b", "taken.txt"));
	release(db);
	expect(push(db, event(2, "b", "taken.txt"))).toBeNull();
	expect(pathOf(db, "b")).toBe("taken.txt");
	expect(journal(db)).toEqual([[hlc(2), at(4)]]);
	expect(push(db, event(4, "b", "taken.txt"))).toBe(hlc(4));
	expect(holes(db)).toEqual([]);
});

test("#949 versions delivered out of order keep the first HLC and the newest version", () => {
	using db = seeded();
	push(db, event(3, "b", "taken.txt", 9), event(4, "b", "taken.txt", 5));
	expect(journal(db)).toEqual([[hlc(3), at(9)]]);
	push(db, event(2, "b", "taken.txt", 2));
	expect(journal(db)).toEqual([[hlc(2), at(9)]]);
	expect(push(db, event(5, "b", "free.txt", 8))).toBeNull();
	expect(push(db, event(6, "b", "free.txt", 9))).toBe(hlc(6));
});

test("#949 a conflict after the held versions were settled starts a new hole at its own HLC", () => {
	using db = seeded();
	const batch = [event(2, "b", "taken.txt"), event(3, "b", "free.txt"), event(4, "b", "taken.txt")];
	expect(push(db, ...batch)).toBe(hlc(3));
	expect(journal(db)).toEqual([[hlc(4), at(4)]]);
});

test("#949 a version and a change without one are held separately for the same row", () => {
	using db = seeded();
	const unversioned = {
		...event(3, "b"),
		row_data: JSON.stringify({ id: "b", path: "taken.txt" }),
	};
	push(db, event(2, "b", "taken.txt"), unversioned, event(4, "b", "taken.txt"));
	expect(journal(db)).toEqual([
		[hlc(2), at(4)],
		[hlc(3), null],
	]);
	release(db);
	expect(push(db, event(2, "b", "taken.txt"), event(4, "b", "taken.txt"))).toBe(hlc(2));
	expect(holes(db)).toEqual([hlc(3)]);
	expect(push(db, unversioned)).toBe(hlc(3));
	expect(holes(db)).toEqual([]);
});

test("#949 a full journal with several holes for one row is merged before a batch is refused", () => {
	using db = seeded();
	const insert = db.prepare("INSERT INTO sync_replay_holes VALUES (?, ?, 'files', ?, ?, ?)");
	const old = (n: number) => `2025-01-01T00:00:00.000Z_${n.toString(16).padStart(4, "0")}_src0`;
	db.transaction(() => {
		for (let n = 0; n < MAX_REPLAY_HOLES_PER_PEER - 1; n++) {
			insert.run(PEER, old(n), "b", `v${String(n).padStart(5, "0")}`, `seen${n}`);
		}
		insert.run(PEER, old(MAX_REPLAY_HOLES_PER_PEER), "b", null, "seen");
		insert.run("other", old(0), "b", "v0", "seen");
	})();
	insert.finalize();
	expect(push(db, event(1, "a"), event(2, "c", "taken.txt"))).toBeNull();
	expect(pathOf(db, "a")).toBe("a-new.txt");
	expect(
		db
			.query(
				"SELECT incoming_hlc, row_id, incoming_modified_at FROM sync_replay_holes WHERE peer_site_id = ? ORDER BY incoming_hlc",
			)
			.values(PEER),
	).toEqual([
		[old(0), "b", "v09998"],
		[old(MAX_REPLAY_HOLES_PER_PEER), "b", null],
		[hlc(2), "c", at(2)],
	]);
	expect(
		db
			.query(
				"SELECT first_seen_at FROM sync_replay_holes WHERE peer_site_id = ? AND incoming_hlc = ?",
			)
			.get(PEER, old(0)),
	).toEqual({ first_seen_at: "seen0" });
	expect(
		db.query("SELECT * FROM sync_replay_holes WHERE peer_site_id = 'other'").all(),
	).toHaveLength(1);
});

test("#949 no acknowledgement reaches an unsettled version, and a full resend settles everything", () => {
	const change = fc.record({
		id: fc.constantFrom("a", "b"),
		taken: fc.boolean(),
		version: fc.integer({ min: 1, max: 9 }),
	});
	const step = fc.oneof(
		fc.record({ from: fc.nat(11), size: fc.integer({ min: 1, max: 4 }) }),
		fc.constant("restart" as const),
	);
	fc.assert(
		fc.property(
			fc.array(change, { minLength: 1, maxLength: 12 }),
			fc.array(step, { maxLength: 12 }),
			(changes, steps) => {
				clearColumnCache();
				let db = seeded();
				try {
					// Each row has its own taken path, so the two never conflict with each other.
					insertRow(db, "files", file("owner-a", "taken-a"), "local");
					insertRow(db, "files", file("owner-b", "taken-b"), "local");
					const log = changes.map(({ id, taken, version }, i) =>
						event(i + 1, id, taken ? `taken-${id}` : `free-${id}`, version),
					);
					const stored = (id: string) =>
						db
							.query<{ modified_at: string }, [string]>(
								"SELECT modified_at FROM files WHERE id = ?",
							)
							.get(id)?.modified_at ?? "";
					const delivered = new Set<number>();
					for (const next of steps) {
						if (next === "restart") {
							const copy = Database.deserialize(db.serialize());
							db.close();
							db = copy;
							applySchema(db);
							continue;
						}
						const batch = log.slice(next.from, next.from + next.size);
						if (batch.length === 0) continue;
						const ack = push(db, ...batch) ?? HLC_ZERO;
						for (let i = 0; i < batch.length; i++) delivered.add(next.from + i);
						for (const i of delivered) {
							if (stored(log[i].row_id) >= at(changes[i].version)) continue;
							expect(ack < log[i].hlc).toBe(true);
							expect((received(db) ?? HLC_ZERO) < log[i].hlc).toBe(true);
						}
						const perRow = db
							.query("SELECT count(*) FROM sync_replay_holes GROUP BY row_id HAVING count(*) > 1")
							.all();
						expect(perRow).toEqual([]);
					}
					db.run("UPDATE files SET path = 'freed-' || id WHERE id LIKE 'owner-%'");
					push(db, ...log);
					expect(holes(db)).toEqual([]);
					expect(received(db)).toBe(log[log.length - 1].hlc);
				} finally {
					db.close();
				}
			},
		),
		{ numRuns: 60 },
	);
}, 30_000);

test("a pulled row retires its hole only once it is really stored", () => {
	using db = seeded();
	push(db, event(1, "a"), event(2, "b", "taken.txt"));
	const pulled = [file("b", "taken.txt", 2)];
	expect(applySnapshotRowsWithCounts(db, "files", pulled).failed).toBe(1);
	retireSatisfiedReplayHoles(db, "files");
	expect(holes(db)).toEqual([hlc(2)]);
	release(db);
	expect(applySnapshotRowsWithCounts(db, "files", pulled).applied).toBe(1);
	retireSatisfiedReplayHoles(db, "files");
	expect(holes(db)).toEqual([]);
	expect(push(db, event(3, "c"))).toBe(hlc(3));
});

test("a redacted file never needs the live path, so it is stored and not held", () => {
	using db = seeded();
	const path = "/home/user/.tool-results/x";
	db.run("UPDATE files SET path = ? WHERE id = 'owner'", [path]);
	const redacted = { ...file("b", path, 2), content: "[redacted]", deleted: 1 };
	expect(push(db, { ...event(2, "b"), row_data: JSON.stringify(redacted) })).toBe(hlc(2));
	expect(holes(db)).toEqual([]);
	expect(db.query("SELECT content FROM files WHERE id = 'b'").get()).toEqual({
		content: "[redacted]",
	});
});

function memory(id: string, key = id, version = 0) {
	return {
		id,
		key,
		value: "private-text",
		source: "t",
		created_at: at(0),
		modified_at: at(version),
		last_accessed_at: at(0),
		deleted: 0,
		tier: "default",
		// The main agent's rows have a NULL agent_id, which never conflicts.
		agent_id: "aux",
	};
}

const redactedMemory = (id: string, version: number) => ({
	...memory(id, id, version),
	value: "[redacted]",
	deleted: 1,
});
const memoryEvent = (n: number, row: ReturnType<typeof memory>): ChangeLogEntry => ({
	...event(n, row.id),
	table_name: "semantic_memory",
	row_data: JSON.stringify(row),
});
const readMemory = (db: Database, id: string) =>
	db.query("SELECT key, value, deleted FROM semantic_memory WHERE id = ?").get(id);

test("#914 redacted memories in a batch with a held conflict settle as merged, discarded or stored", () => {
	using db = receiver();
	insertRow(db, "semantic_memory", memory("owner", "taken"), "local");
	insertRow(db, "semantic_memory", redactedMemory("discards", 9), "local");
	insertRow(db, "semantic_memory", redactedMemory("merges", 0), "local");
	insertRow(db, "semantic_memory", redactedMemory("after", 9), "local");
	const batch = [
		memoryEvent(1, memory("merges", "merges", 1)),
		memoryEvent(2, memory("discards", "discards", 2)),
		memoryEvent(3, memory("held", "taken", 3)),
		memoryEvent(4, memory("after", "after", 4)),
		memoryEvent(5, redactedMemory("new", 5)),
	];
	for (let delivery = 0; delivery < 2; delivery++) {
		expect(push(db, ...batch)).toBe(hlc(2));
		expect(holes(db)).toEqual([hlc(3)]);
		expect(received(db)).toBe(hlc(2));
		expect(readMemory(db, "held")).toBeNull();
		for (const id of ["discards", "merges", "after", "new"]) {
			expect(readMemory(db, id)).toEqual({ key: id, value: "[redacted]", deleted: 1 });
		}
	}
	db.run("UPDATE semantic_memory SET key = 'freed' WHERE id = 'owner'");
	expect(push(db, ...batch)).toBe(hlc(5));
	expect(holes(db)).toEqual([]);
	expect(received(db)).toBe(hlc(5));
});

test("#914 a newer redaction of a held memory settles its hole while the key is still taken", () => {
	using db = receiver();
	insertRow(db, "semantic_memory", memory("owner", "taken"), "local");
	const held = memoryEvent(2, memory("held", "taken", 2));
	expect(push(db, memoryEvent(1, memory("a")), held)).toBe(hlc(1));
	const redaction = { ...redactedMemory("held", 3), key: "taken" };
	expect(push(db, memoryEvent(3, redaction))).toBe(hlc(3));
	expect(holes(db)).toEqual([]);
	expect(received(db)).toBe(hlc(3));
	expect(push(db, held)).toBe(hlc(2));
	expect(readMemory(db, "held")).toEqual({ key: "taken", value: "[redacted]", deleted: 1 });
	expect(readMemory(db, "owner")).toEqual({ key: "taken", value: "private-text", deleted: 0 });
});

test("#914 an older redaction from another peer settles the hole when the held memory replays", () => {
	using db = receiver();
	insertRow(db, "semantic_memory", memory("owner", "taken"), "local");
	insertRow(db, "semantic_memory", memory("held"), "local");
	const held = memoryEvent(2, memory("held", "taken", 2));
	expect(push(db, held)).toBeNull();
	replayEvents(db, [memoryEvent(3, redactedMemory("held", 1))], { peerSiteId: "other" });
	// The held version is newer, so its other columns still have to merge.
	expect(holes(db)).toEqual([hlc(2)]);
	expect(push(db, memoryEvent(4, memory("a", "a", 4)))).toBeNull();
	expect(push(db, held, memoryEvent(4, memory("a", "a", 4)))).toBe(hlc(4));
	expect(holes(db)).toEqual([]);
	expect(received(db)).toBe(hlc(4));
	expect(readMemory(db, "held")).toEqual({ key: "taken", value: "[redacted]", deleted: 1 });
});

test("#914 a snapshot row that a redaction discards does not withhold the snapshot's acknowledgement", () => {
	using db = receiver();
	insertRow(db, "semantic_memory", redactedMemory("m", 5), "local");
	insertRow(db, "semantic_memory", memory("owner", "taken"), "local");
	const rows = [memory("m", "m", 1)];
	expect(applySnapshotRowsWithCounts(db, "semantic_memory", rows)).toEqual({
		applied: 0,
		skipped: 1,
		failed: 0,
	});
	const transport = new WsTransport({
		db,
		siteId: "local",
		eventBus: new TypedEventEmitter(),
		isHub: false,
	});
	transport.applySnapshotChunk("semantic_memory", rows);
	expect(transport.takeSnapshotRowsRejected()).toBe(false);
	transport.applySnapshotChunk("semantic_memory", [...rows, memory("b", "taken", 1)]);
	expect(transport.takeSnapshotRowsRejected()).toBe(true);
});

test("the fence survives a restart, and a cursor an older build moved past it", () => {
	using first = seeded();
	push(first, event(1, "a"), event(2, "b", "taken.txt"));
	using db = Database.deserialize(first.serialize());
	applySchema(db);
	expect(push(db, event(3, "c"))).toBeNull();
	db.run("UPDATE sync_state SET last_received = ?", [hlc(9)]);
	expect(push(db, event(4, "d"))).toBeNull();
	expect((received(db) ?? "") < hlc(2)).toBe(true);
});

test("a rolled-back event queues no notification", () => {
	using db = seeded();
	const eventBus = new TypedEventEmitter();
	let logged = 0;
	eventBus.on("changelog:written", () => logged++);
	const seen: string[] = [];
	replayEvents(db, [event(1, "a"), event(2, "b", "taken.txt"), event(3, "c")], {
		peerSiteId: PEER,
		eventBus,
		onApplied: (info) => seen.push(info.row_id),
	});
	expect(seen).toEqual(["a", "c"]);
	expect(logged).toBe(2);
});

for (const [name, trigger] of [
	["a trigger", "BEFORE UPDATE ON files WHEN NEW.id = 'c'"],
	["an insert trigger", "BEFORE INSERT ON files WHEN NEW.id = 'c'"],
	["a journal write", "BEFORE INSERT ON sync_replay_holes"],
	["a cursor write", "BEFORE INSERT ON sync_state"],
] as const) {
	test(`${name} failure undoes the whole batch, even when its text mentions UNIQUE`, () => {
		using db = seeded();
		if (name === "an insert trigger") db.run("DELETE FROM files WHERE id = 'c'");
		db.run(
			`CREATE TRIGGER fail ${trigger} BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: x'); END`,
		);
		expect(() => push(db, event(1, "a"), event(2, "b", "taken.txt"), event(3, "c"))).toThrow();
		expect(pathOf(db, "a")).toBe("a.txt");
		expect(holes(db)).toEqual([]);
		expect(received(db)).toBeUndefined();
	});
}

test("a full journal refuses the batch and drops nothing", () => {
	using db = seeded();
	db.run(
		`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${MAX_REPLAY_HOLES_PER_PEER})
		INSERT INTO sync_replay_holes SELECT ?, 'held-' || i, 'files', 'x' || i, NULL, 'then' FROM n`,
		[PEER],
	);
	expect(() => push(db, event(1, "a"), event(2, "b", "taken.txt"))).toThrow("batch refused");
	expect(holes(db)).toHaveLength(MAX_REPLAY_HOLES_PER_PEER);
	expect(pathOf(db, "a")).toBe("a.txt");
	const lines = listSyncRecoveryConflictLines(db).get(PEER) ?? [];
	expect(lines).toHaveLength(65);
	expect(lines.at(-1)).toContain("9936 more");
});

test("status names the table and row without contents, and removing the peer clears its holes", () => {
	using db = seeded();
	push(db, event(2, "b", "taken.txt"));
	const lines = listSyncRecoveryConflictLines(db).get(PEER) ?? [];
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain('files key "b": incoming-unique-conflict');
	expect(lines[0]).not.toContain("taken.txt");
	expect(syncRecoveryConflictHeading(lines)).toBe("incoming changes held");
	const stored = JSON.stringify(db.query("SELECT * FROM sync_replay_holes").all());
	expect(stored).not.toContain("private-text");
	expect(stored).not.toContain("taken.txt");
	reconcileSyncRecoveryLocalState(db, new Set([PEER]));
	expect(holes(db)).toHaveLength(1);
	reconcileSyncRecoveryLocalState(db, new Set());
	expect(holes(db)).toEqual([]);
	push(db, event(2, "b", "taken.txt"));
	clearSyncRecoveryPeer(db, PEER);
	expect(holes(db)).toEqual([]);
});

for (const [name, version] of [
	["without a version", {}],
	["with an empty version", { modified_at: "" }],
] as const)
	test(`changes ${name} each get their own hole`, () => {
		using db = seeded();
		const unversioned = (n: number) => ({
			...event(n, "b"),
			row_data: JSON.stringify({ id: "b", path: "taken.txt", ...version }),
		});
		push(db, unversioned(2), unversioned(3));
		expect(holes(db)).toEqual([hlc(2), hlc(3)]);
		release(db);
		// Storing one says nothing about the other, so each waits for its own replay.
		expect(push(db, unversioned(2))).toBe(hlc(2));
		expect(holes(db)).toEqual([hlc(3)]);
		expect(push(db, unversioned(3))).toBe(hlc(3));
		expect(holes(db)).toEqual([]);
	});

test("two credential generations with one modified_at are held and settled separately", () => {
	using db = receiver();
	// No shipped index can conflict on credentials, so add one to reach this path.
	db.run("CREATE UNIQUE INDEX fixture_scope ON credentials(scope_id) WHERE deleted = 0");
	const credential = (id: string, generation: number) => ({
		id,
		kind: "oauth_bundle",
		scope_type: "mcp",
		scope_id: "x",
		ciphertext: "sealed",
		nonce: "n",
		key_id: "k",
		generation,
		updated_by: PEER,
		status: "active",
		created_at: at(0),
		modified_at: at(1),
		deleted: 0,
	});
	const change = (n: number, generation: number): ChangeLogEntry => ({
		...event(n, "held"),
		table_name: "credentials",
		row_data: JSON.stringify(credential("held", generation)),
	});
	insertRow(db, "credentials", credential("owner", 1), "local");
	push(db, change(2, 1), change(3, 2));
	expect(holes(db)).toEqual([hlc(2), hlc(3)]);

	db.run("UPDATE credentials SET scope_id = 'freed' WHERE id = 'owner'");
	expect(push(db, change(2, 1))).toBe(hlc(2));
	expect(holes(db)).toEqual([hlc(3)]);
	expect(push(db, change(3, 2))).toBe(hlc(3));
	expect(holes(db)).toEqual([]);
	expect(db.query("SELECT generation FROM credentials WHERE id = 'held'").get()).toEqual({
		generation: 2,
	});
});

test("the same version under a new HLC shares the first hole", () => {
	using db = seeded();
	push(db, event(2, "b", "taken.txt", 2), event(3, "b", "taken.txt", 2));
	expect(push(db, event(4, "b", "taken.txt", 2))).toBeNull();
	expect(holes(db)).toEqual([hlc(2)]);
	release(db);
	expect(push(db, event(2, "b", "taken.txt", 2), event(4, "b", "taken.txt", 2))).toBe(hlc(4));
	expect(holes(db)).toEqual([]);
});

test("two peers hold the same row separately, and one stored version settles both", () => {
	using db = seeded();
	const other = (...events: ChangeLogEntry[]) =>
		replayEvents(db, events, { peerSiteId: "other" }).inbound?.ackHlc;
	push(db, event(2, "b", "taken.txt", 2));
	expect(other(event(1, "a"), event(3, "b", "taken.txt", 2))).toBe(hlc(1));
	expect(holes(db)).toEqual([hlc(2), hlc(3)]);
	// Each peer's acknowledgement stops at its own hole.
	expect(push(db, event(4, "c"))).toBeNull();
	release(db);
	expect(other(event(3, "b", "taken.txt", 2))).toBe(hlc(3));
	expect(holes(db)).toEqual([]);
	expect(push(db, event(5, "d"))).toBe(hlc(5));
});

test("a stored row with an equal timestamp settles the hole, and so does a newer tombstone", () => {
	using db = seeded();
	push(db, event(2, "b", "taken.txt"));
	db.run("UPDATE files SET modified_at = ? WHERE id = 'b'", [at(2)]);
	expect(push(db, event(3, "a"))).toBe(hlc(3));
	expect(holes(db)).toEqual([]);

	push(db, event(4, "c", "taken.txt"));
	expect(holes(db)).toEqual([hlc(4)]);
	const tombstone = { ...file("c", "c.txt", 5), deleted: 1 };
	expect(push(db, { ...event(5, "c"), row_data: JSON.stringify(tombstone) })).toBe(hlc(5));
	expect(holes(db)).toEqual([]);
});

test("an oversized row ID is journaled as a digest and retired by its own replay", () => {
	using db = seeded();
	const id = "x".repeat(5_000);
	expect(push(db, event(1, "a"), event(2, id, "taken.txt"))).toBe(hlc(1));
	const row = db.query<{ row_id: string }, []>("SELECT row_id FROM sync_replay_holes").get();
	expect(row?.row_id).toMatch(/^sha256:[0-9a-f]{64}$/);
	release(db);
	expect(push(db, event(2, id, "taken.txt"))).toBe(hlc(2));
	expect(holes(db)).toEqual([]);
});

test("retries of an unacknowledged suffix back off from 5 minutes to an hour", () => {
	using db = receiver();
	const transport = new WsTransport({
		db,
		siteId: "local",
		eventBus: new TypedEventEmitter(),
		isHub: true,
	});
	let sent = 0;
	transport.addPeer(
		PEER,
		(frame) => {
			if (frame[0] === WsMessageType.CHANGELOG_PUSH) sent++;
			return true;
		},
		new Uint8Array(32),
	);
	insertRow(db, "files", file("a"), "local");
	transport.drainChangelog(PEER);
	expect(sent).toBe(1);
	const minutes: number[] = [];
	for (let minute = 0; minute <= 200; minute++) {
		const before = sent;
		transport.retryUnacknowledgedChangelog(minute * 60_000);
		if (sent > before) minutes.push(minute);
	}
	expect(minutes).toEqual([5, 15, 35, 75, 135, 195]);
});

test("snapshot completion neither clears nor passes a hole", () => {
	using db = seeded();
	push(db, event(1, "a"), event(2, "b", "taken.txt"));
	const transport = new WsTransport({
		db,
		siteId: "local",
		eventBus: new TypedEventEmitter(),
		isHub: true,
	});
	(
		transport as unknown as { snapshotStates: Map<string, { snapshotHlc: string }> }
	).snapshotStates.set(PEER, { snapshotHlc: hlc(9) });
	transport.handleSnapshotAck(PEER, { snapshot_hlc: hlc(9) });
	expect(received(db)).toBe(hlc(1));
	expect(holes(db)).toEqual([hlc(2)]);
	transport.applySnapshotChunk("files", [file("b", "taken.txt", 2)]);
	expect(transport.takeSnapshotRowsRejected()).toBe(true);
	expect(transport.takeSnapshotRowsRejected()).toBe(false);
});
