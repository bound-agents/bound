import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import {
	CONSISTENCY_TABLES,
	computePkBucket,
	computeTableBucketDigests,
	getBackfillableEntriesSorted,
	installRowHashInvalidationTriggers,
	TABLE_DIGEST_BUCKET_COUNT,
} from "@bound/core";
import type { SyncedTableName } from "@bound/shared";
import type { ConsistencyResponsePayload } from "../ws-frames.js";
import { WsTransport } from "../ws-transport.js";
import { createWsTestCluster, type WsTestCluster } from "./test-harness.js";
import { waitFor } from "./wait-helpers.js";

/**
 * #410: bucketed table digests. A converged table answers with one row-free
 * frame, a changed table streams only its mismatched buckets, and peers that
 * do not speak buckets fall back to the #248 v1 table digest.
 */

function until(description: string, isReady: () => boolean): Promise<boolean> {
	return waitFor({ description, observe: isReady, isReady: (ready) => ready, timeoutMs: 5_000 });
}

type TransportInternals = {
	backfillRunning: boolean;
	lastBackfillAt: number;
	computeLocalTableDigests: (
		tables: readonly string[],
		includeV1: boolean,
	) => { digests: Map<string, string>; bucketDigests: Map<string, string[]> };
	refreshBucketDigestSlice: (table: SyncedTableName) => boolean;
	handleConsistencyRequest: (peerSiteId: string, payload: Record<string, unknown>) => void;
	handleConsistencyResponse: (payload: ConsistencyResponsePayload) => void;
};

function internals(transport: WsTransport): TransportInternals {
	return transport as unknown as TransportInternals;
}

type Db = WsTestCluster["hub"]["db"];

function insertMemory(db: Db, id: string, value: string, modifiedAt = "2026-01-01T00:00:00.000Z") {
	db.run(
		"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, last_accessed_at, deleted) VALUES (?, ?, ?, 'test', '2026-01-01T00:00:00.000Z', ?, '2026-01-01T00:00:00.000Z', 0)",
		[id, `key-${id}`, value, modifiedAt],
	);
}

function insertMessage(db: Db, id: string, role: string): void {
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES (?, 'thread-1', ?, 'content', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'hub', 0)",
		[id, role],
	);
}

const MEMORY_ROWS = 200;

describe("consistency bucketed digests (#410)", () => {
	let cluster: WsTestCluster;
	let requests: Array<Record<string, unknown>>;

	beforeEach(async () => {
		cluster = await createWsTestCluster({
			spokeCount: 1,
			basePort: 0,
			testRunId: `buckets-${randomBytes(4).toString("hex")}`,
			// These tests exercise the wire protocol and digest cache, not durability.
			// Each cold cache rebuild commits once per bucket, so keep it off disk.
			inMemoryDb: true,
		});
		const spoke = internals(cluster.spokes[0].wsTransport);
		await until("backfill idle", () => !spoke.backfillRunning);
		for (const db of [cluster.hub.db, cluster.spokes[0].db]) {
			db.transaction(() => {
				installRowHashInvalidationTriggers(db);
				for (let i = 0; i < MEMORY_ROWS; i++) insertMemory(db, `mem-${i}`, `value-${i}`);
				insertMessage(db, "msg-1", "user");
			})();
		}
		// Unsyncable rows must not break bucket equality (invariant #19).
		insertMessage(cluster.hub.db, "sys-hub", "system");

		requests = [];
		const hubTransport = cluster.hub.wsTransport;
		const hub = internals(hubTransport);
		const original = hub.handleConsistencyRequest.bind(hubTransport);
		hub.handleConsistencyRequest = (peerSiteId, payload) => {
			requests.push(structuredClone(payload));
			original(peerSiteId, payload);
		};
	});

	afterEach(async () => {
		await cluster.cleanup();
	});

	async function runBackfill(): Promise<{
		result: { backfilled: number; requested: number; pulled: number };
		frames: ConsistencyResponsePayload[];
	}> {
		const transport = cluster.spokes[0].wsTransport;
		const spoke = internals(transport);
		const frames: ConsistencyResponsePayload[] = [];
		const original = spoke.handleConsistencyResponse.bind(transport);
		spoke.handleConsistencyResponse = (payload) => {
			frames.push(structuredClone(payload));
			original(payload);
		};
		await until("backfill idle", () => !spoke.backfillRunning);
		spoke.lastBackfillAt = 0;
		try {
			const result = await transport.runBackfill({ trigger: "periodic" });
			return { result, frames };
		} finally {
			spoke.handleConsistencyResponse = original;
		}
	}

	it("a converged cluster answers every table with a verified bucket summary", async () => {
		const { result, frames } = await runBackfill();
		expect(frames.length).toBe(CONSISTENCY_TABLES.length);
		expect(frames.every((frame) => frame.digest_match === true)).toBe(true);
		expect(frames.every((frame) => frame.digest?.startsWith("bt1:"))).toBe(true);
		expect(frames.reduce((sum, frame) => sum + frame.pks.length, 0)).toBe(0);
		expect(result).toMatchObject({ backfilled: 0, requested: 0, pulled: 0 });
		expect(requests[0]?.table_bucket_digests).toBeDefined();
	});

	it("a one-row change streams only that row's bucket and converges", async () => {
		cluster.hub.db.run(
			"UPDATE semantic_memory SET value = 'hub-newer', modified_at = '2026-02-01T00:00:00.000Z' WHERE id = 'mem-3'",
		);
		const bucket = computePkBucket("mem-3");
		const { result, frames } = await runBackfill();
		const rowFrames = frames.filter((frame) => frame.digest_match !== true);
		expect(rowFrames.map((frame) => frame.table)).toEqual(["semantic_memory"]);
		expect(rowFrames[0].bucket_scope).toEqual([bucket]);
		const expectedPks = getBackfillableEntriesSorted(cluster.hub.db, "semantic_memory", [
			bucket,
		]).map((entry) => entry.pk);
		expect(rowFrames[0].pks).toEqual(expectedPks);
		expect(rowFrames[0].pks.length).toBeLessThan(MEMORY_ROWS / 10);
		expect(rowFrames[0].pks.every((pk) => computePkBucket(pk) === bucket)).toBe(true);
		expect(result).toMatchObject({ backfilled: 0, requested: 1 });
		await until("hub-newer row applied", () => {
			const row = cluster.spokes[0].db
				.query("SELECT value FROM semantic_memory WHERE id = 'mem-3'")
				.get() as { value: string } | null;
			return row?.value === "hub-newer";
		});
	});

	it("a spoke-only row in a scoped bucket pushes just that row", async () => {
		insertMemory(cluster.spokes[0].db, "spoke-only", "local");
		const { result, frames } = await runBackfill();
		const rowFrames = frames.filter((frame) => frame.digest_match !== true);
		expect(rowFrames.map((frame) => frame.table)).toEqual(["semantic_memory"]);
		expect(rowFrames[0].bucket_scope).toEqual([computePkBucket("spoke-only")]);
		expect(result).toMatchObject({ backfilled: 1, requested: 0 });
	});

	it("drops the O(N) v1 digest once the hub has proven bucket support on this connection", async () => {
		await runBackfill();
		await runBackfill();
		expect(requests).toHaveLength(2);
		expect(requests[0].table_digests).toBeDefined();
		expect(requests[1].table_digests).toBeUndefined();
		expect(requests[1].table_bucket_digests).toBeDefined();
	});

	it("keeps omitting v1 digests after a reconnect to the same bucket-capable hub (#649)", async () => {
		await runBackfill();
		const transport = cluster.spokes[0].wsTransport;
		const peers = (transport as unknown as { peerConnections: Map<string, object> })
			.peerConnections;
		const [hubSiteId, hubPeer] = [...peers.entries()][0] as [string, object];
		// A reconnect allocates a fresh PeerConnection for the same peer site.
		peers.set(hubSiteId, { ...hubPeer });
		await runBackfill();
		expect(requests).toHaveLength(2);
		expect(requests[0].table_digests).toBeDefined();
		expect(requests[1].table_digests).toBeUndefined();
		expect(requests[1].table_bucket_digests).toBeDefined();
	});

	it("returns to v1 digests when a previously bucket-capable hub stops answering with buckets", async () => {
		await runBackfill();
		const hub = internals(cluster.hub.wsTransport);
		const recording = hub.handleConsistencyRequest;
		hub.handleConsistencyRequest = (peerSiteId, payload) => {
			const { table_bucket_digests: _buckets, resume_bucket_scope: _scope, ...legacy } = payload;
			recording(peerSiteId, legacy);
		};
		await runBackfill();
		await runBackfill();
		expect(requests).toHaveLength(3);
		expect(requests[1].table_digests).toBeUndefined();
		expect(requests[2].table_digests).toBeDefined();
	});

	it("an old hub that ignores bucket digests falls back to v1 digests and converges", async () => {
		const hubTransport = cluster.hub.wsTransport;
		const hub = internals(hubTransport);
		const recording = hub.handleConsistencyRequest;
		hub.handleConsistencyRequest = (peerSiteId, payload) => {
			const { table_bucket_digests: _buckets, resume_bucket_scope: _scope, ...legacy } = payload;
			recording(peerSiteId, legacy);
		};
		insertMemory(cluster.spokes[0].db, "spoke-only", "local");
		const first = await runBackfill();
		expect(first.frames.some((frame) => frame.bucket_scope !== undefined)).toBe(false);
		expect(first.frames.filter((frame) => frame.digest_match === true).length).toBe(
			CONSISTENCY_TABLES.length - 1,
		);
		expect(first.frames.every((frame) => !frame.digest?.startsWith("bt1:"))).toBe(true);
		expect(first.result).toMatchObject({ backfilled: 1, requested: 0 });
		// Still no bucket evidence from this hub, so the next request keeps v1.
		await runBackfill();
		expect(requests[1]?.table_digests).toBeDefined();
	});

	it("an old spoke without bucket digests gets the v1 short-circuit", async () => {
		const transport = cluster.spokes[0].wsTransport;
		const spoke = internals(transport);
		const real = spoke.computeLocalTableDigests.bind(transport);
		spoke.computeLocalTableDigests = (tables) => ({
			digests: real(tables, true).digests,
			bucketDigests: new Map(),
		});
		const { result, frames } = await runBackfill();
		expect(frames.every((frame) => frame.digest_match === true)).toBe(true);
		expect(frames.every((frame) => frame.digest?.startsWith("v1:"))).toBe(true);
		expect(result).toMatchObject({ backfilled: 0, requested: 0, pulled: 0 });
	});

	it("an invalid bucket payload for one table falls back to its v1 digest", async () => {
		const transport = cluster.spokes[0].wsTransport;
		const spoke = internals(transport);
		const real = spoke.computeLocalTableDigests.bind(transport);
		spoke.computeLocalTableDigests = (tables, includeV1) => {
			const local = real(tables, includeV1);
			const buckets = local.bucketDigests.get("semantic_memory");
			expect(buckets).toHaveLength(TABLE_DIGEST_BUCKET_COUNT);
			local.bucketDigests.set("semantic_memory", buckets?.slice(1) ?? []);
			return local;
		};
		const { result, frames } = await runBackfill();
		expect(frames.map((frame) => frame.table)).toEqual(CONSISTENCY_TABLES);
		const memory = frames.find((frame) => frame.table === "semantic_memory");
		expect(memory?.digest_match).toBe(true);
		expect(memory?.digest?.startsWith("v1:")).toBe(true);
		expect(
			frames
				.filter((frame) => frame.table !== "semantic_memory")
				.every((frame) => frame.digest?.startsWith("bt1:")),
		).toBe(true);
		expect(result).toMatchObject({ backfilled: 0, requested: 0, pulled: 0 });
	});

	it("an unverifiable bucket scope is skipped, never diffed against a narrowed local set", async () => {
		insertMemory(cluster.spokes[0].db, "spoke-only", "local");
		const transport = cluster.spokes[0].wsTransport;
		const spoke = internals(transport);
		const original = spoke.handleConsistencyResponse.bind(transport);
		spoke.handleConsistencyResponse = (payload) => {
			original(
				payload.table === "semantic_memory" ? { ...payload, bucket_scope: [9, 3] } : payload,
			);
		};
		const { result } = await runBackfill();
		expect(result.backfilled).toBe(0);
	});

	it("a multi-page, multi-bucket scope streams every scoped row exactly once and resumes by offset", async () => {
		const staticTransport = WsTransport as unknown as { CONSISTENCY_PAGE_SIZE: number };
		const pageSize = staticTransport.CONSISTENCY_PAGE_SIZE;
		staticTransport.CONSISTENCY_PAGE_SIZE = 3;
		try {
			for (const id of ["mem-1", "mem-2", "mem-5", "mem-8", "mem-13"]) {
				cluster.hub.db.run(
					"UPDATE semantic_memory SET value = 'hub-newer', modified_at = '2026-02-01T00:00:00.000Z' WHERE id = ?",
					[id],
				);
			}
			const scope = [
				...new Set(["mem-1", "mem-2", "mem-5", "mem-8", "mem-13"].map(computePkBucket)),
			].sort((a, b) => a - b);
			const ordered = getBackfillableEntriesSorted(cluster.hub.db, "semantic_memory", scope)
				.map((entry) => entry.pk)
				.sort((a, b) => computePkBucket(a) - computePkBucket(b) || (a < b ? -1 : a > b ? 1 : 0));

			const { result, frames } = await runBackfill();
			const memoryFrames = frames.filter((frame) => frame.table === "semantic_memory");
			expect(memoryFrames.length).toBe(Math.ceil(ordered.length / 3) || 1);
			expect(
				memoryFrames.every((frame) => JSON.stringify(frame.bucket_scope) === JSON.stringify(scope)),
			).toBe(true);
			expect(memoryFrames.flatMap((frame) => frame.pks)).toEqual(ordered);
			expect(result.requested).toBe(5);

			// A reconnect resume carries the scope and an offset into the same order.
			const resumed: ConsistencyResponsePayload[] = [];
			const spoke = internals(cluster.spokes[0].wsTransport);
			const original = spoke.handleConsistencyResponse.bind(cluster.spokes[0].wsTransport);
			spoke.handleConsistencyResponse = (payload) => {
				if (payload.request_id === "resume-probe") resumed.push(structuredClone(payload));
				original(payload);
			};
			const tableIndex = 6; // semantic_memory in CONSISTENCY_TABLES
			internals(cluster.hub.wsTransport).handleConsistencyRequest(cluster.spokes[0].siteId, {
				tables: ["semantic_memory"],
				request_id: "resume-probe",
				resume_table_index: 0,
				resume_offset: 3,
				resume_bucket_scope: scope,
			});
			await until("resume stream done", () => resumed.some((frame) => frame.all_done));
			spoke.handleConsistencyResponse = original;
			expect(tableIndex).toBeGreaterThan(0);
			expect(
				resumed.every((frame) => JSON.stringify(frame.bucket_scope) === JSON.stringify(scope)),
			).toBe(true);
			// The pulled rows changed hub-side order nothing; the hub's scope is unchanged.
			expect(resumed.flatMap((frame) => frame.pks)).toEqual(ordered.slice(3));
		} finally {
			staticTransport.CONSISTENCY_PAGE_SIZE = pageSize;
		}
	});

	it("hub and spoke bucket digests agree for every converged table", () => {
		for (const table of ["semantic_memory", "messages", "cluster_config"] as const) {
			expect(computeTableBucketDigests(cluster.hub.db, table).digests).toEqual(
				computeTableBucketDigests(cluster.spokes[0].db, table).digests,
			);
		}
	});

	describe("cold bucket rebuilds yield to the event loop", () => {
		const staticTransport = WsTransport as unknown as { BUCKET_REFRESH_SLICE_MS: number };
		let sliceMs: number;

		beforeEach(() => {
			sliceMs = staticTransport.BUCKET_REFRESH_SLICE_MS;
			// One bucket per event-loop turn.
			staticTransport.BUCKET_REFRESH_SLICE_MS = 0;
		});

		afterEach(() => {
			staticTransport.BUCKET_REFRESH_SLICE_MS = sliceMs;
		});

		function storedBuckets(db: Db, table?: string): number {
			const row = (
				table === undefined
					? db.query("SELECT COUNT(*) AS c FROM table_bucket_digests").get()
					: db
							.query("SELECT COUNT(*) AS c FROM table_bucket_digests WHERE table_name = ?")
							.get(table)
			) as { c: number };
			return row.c;
		}

		it("the responder rebuilds a cold table across event-loop turns, then answers", async () => {
			const spokeTransport = cluster.spokes[0].wsTransport;
			const remote = internals(spokeTransport).computeLocalTableDigests(
				["semantic_memory"],
				false,
			).bucketDigests;
			cluster.hub.db.run("DELETE FROM table_bucket_digests");

			const frames: ConsistencyResponsePayload[] = [];
			const spoke = internals(spokeTransport);
			const original = spoke.handleConsistencyResponse.bind(spokeTransport);
			spoke.handleConsistencyResponse = (payload) => {
				if (payload.request_id === "cold-probe") frames.push(structuredClone(payload));
				original(payload);
			};
			try {
				internals(cluster.hub.wsTransport).handleConsistencyRequest(cluster.spokes[0].siteId, {
					tables: ["semantic_memory"],
					request_id: "cold-probe",
					table_bucket_digests: Object.fromEntries(remote),
				});
				// The request handler returned after one bucket, not the whole table.
				expect(storedBuckets(cluster.hub.db, "semantic_memory")).toBe(1);
				await until("cold probe answered", () => frames.some((frame) => frame.all_done));
			} finally {
				spoke.handleConsistencyResponse = original;
			}
			expect(storedBuckets(cluster.hub.db, "semantic_memory")).toBe(TABLE_DIGEST_BUCKET_COUNT);
			expect(frames).toHaveLength(1);
			expect(frames[0].digest_match).toBe(true);
			expect(frames[0].digest?.startsWith("bt1:")).toBe(true);
		});

		it("the requester warms its cold bucket cache across event-loop turns before asking", async () => {
			const transport = cluster.spokes[0].wsTransport;
			const spoke = internals(transport);
			const spokeDb = cluster.spokes[0].db;
			// Two stale buckets exercise the second turn on every table. Leave four
			// in semantic_memory so even two deferred rounds cannot finish it.
			// Include a populated bucket so warm-up must hash real rows.
			for (const db of [cluster.hub.db, spokeDb]) {
				db.transaction(() => {
					for (const table of CONSISTENCY_TABLES) computeTableBucketDigests(db, table);
				})();
			}
			const populatedBucket = computePkBucket("mem-0");
			spokeDb.run("DELETE FROM table_bucket_digests WHERE bucket IN (?, ?)", [
				populatedBucket,
				(populatedBucket + 1) % TABLE_DIGEST_BUCKET_COUNT,
			]);
			spokeDb.run("DELETE FROM table_bucket_digests WHERE table_name = ? AND bucket IN (?, ?)", [
				"semantic_memory",
				(populatedBucket + 2) % TABLE_DIGEST_BUCKET_COUNT,
				(populatedBucket + 3) % TABLE_DIGEST_BUCKET_COUNT,
			]);
			for (const table of CONSISTENCY_TABLES) {
				const stale = table === "semantic_memory" ? 4 : 2;
				expect(storedBuckets(spokeDb, table)).toBe(TABLE_DIGEST_BUCKET_COUNT - stale);
			}
			let ticks = 0;
			const ticker = setInterval(() => ticks++, 0);
			let memorySlices = 0;
			const refresh = spoke.refreshBucketDigestSlice;
			spoke.refreshBucketDigestSlice = (table) => {
				if (table === "semantic_memory") memorySlices++;
				return refresh.call(transport, table);
			};
			const atCompute: Array<{ stored: number; ticks: number; memorySlices: number }> = [];
			const real = spoke.computeLocalTableDigests.bind(transport);
			spoke.computeLocalTableDigests = (tables, includeV1) => {
				atCompute.push({ stored: storedBuckets(spokeDb), ticks, memorySlices });
				return real(tables, includeV1);
			};
			try {
				const { result, frames } = await runBackfill();
				expect(result).toMatchObject({ backfilled: 0, requested: 0, pulled: 0 });
				expect(requests).toHaveLength(1);
				expect(frames).toHaveLength(CONSISTENCY_TABLES.length);
				expect(frames.every((frame) => frame.digest_match === true)).toBe(true);
			} finally {
				clearInterval(ticker);
				spoke.computeLocalTableDigests = real;
				spoke.refreshBucketDigestSlice = refresh;
			}
			expect(atCompute).toHaveLength(1);
			// One initial slice plus at least three deferred slices on the same table.
			expect(atCompute[0].memorySlices).toBeGreaterThanOrEqual(4);
			// Every table was already warm when the request was built...
			expect(atCompute[0].stored).toBe(TABLE_DIGEST_BUCKET_COUNT * CONSISTENCY_TABLES.length);
			// ...and the warm-up let other timers run while it worked.
			expect(atCompute[0].ticks).toBeGreaterThan(0);
		});
	});
});
