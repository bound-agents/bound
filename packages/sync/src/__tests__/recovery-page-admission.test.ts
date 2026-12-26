import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { applyMetricsSchema, applySchema, recordSyncRecoveryConflict } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { RECOVERY_PAGE_CAPABILITY } from "../recovery-capability.js";
import { type RecoveryPagePosition, readRecoveryTransferPage } from "../recovery-page.js";
import { startRecoveryPageClient } from "../recovery-page-client.js";
import { RECOVERY_PAGE_PACE_MS, type RecoveryPageReply } from "../recovery-page-wire.js";
import { DIGEST_VERSION, MAX_VERIFICATION_MS } from "../recovery-state.js";
import { RecoveryVerificationError } from "../recovery-verification.js";
import type { TransferReadReply } from "../recovery-verification-worker.js";
import { decodeFrame, WsMessageType } from "../ws-frames.js";
import { WsTransport } from "../ws-transport.js";
import { recoveryWalFixture } from "./recovery-wal-fixture.js";

const first = "2026-01-01T00:00:00.000Z_0000_hub";
const later = "2026-01-01T00:01:00.000Z_0000_hub";
const gap = { first_missed_hlc: first, pruned_through_hlc: first };
const digest = `${DIGEST_VERSION}:${"0".repeat(64)}`;

function fixture(
	proofFailure?: Error,
	script?: (position: RecoveryPagePosition) => TransferReadReply,
) {
	const warnings: unknown[][] = [];
	const ignore = () => {};
	const wal = recoveryWalFixture();
	const db = wal.open("hub");
	let now = 0;
	const reads: { peer: string; release: () => void }[] = [];
	const proofReads: string[] = [];
	let proofHeld = Promise.withResolvers<void>();
	const transport = new WsTransport({
		db,
		siteId: "hub",
		isHub: true,
		eventBus: new TypedEventEmitter(),
		recoveryPages: true,
		logger: {
			debug: ignore,
			info: ignore,
			warn: (...args) => void warnings.push(args),
			error: ignore,
		},
		recoveryMonotonicNow: () => now,
		readRecoveryPage: ({ peer, gap, position }) => {
			// Capture the worker's snapshot result before returning control to the test.
			const result = script
				? script(position)
				: readRecoveryTransferPage(db, peer, gap, position, () => true);
			const held = Promise.withResolvers<TransferReadReply>();
			reads.push({ peer, release: () => held.resolve(result) });
			return held.promise;
		},
		async verifyRecovery(_path, options) {
			const peer = options?.peerSiteId;
			if (!peer) throw new Error("Proof reader must be scoped to a peer");
			proofReads.push(peer);
			await proofHeld.promise;
			if (proofFailure) throw proofFailure;
			return {
				digest,
				history: { gap: { ...gap, peerSiteId: peer }, hlcFloor: first, latestRetainedHlc: null },
			};
		},
	});
	transport.start();

	return {
		db,
		transport,
		warnings,
		reads,
		proofReads,
		clock: () => now,
		advance(ms: number) {
			now += ms;
		},
		async finishPage() {
			for (const read of reads) read.release();
			await transport.waitForRecoveryIdle();
		},
		async finishProof() {
			proofHeld.resolve();
			await transport.waitForRecoveryIdle();
			proofHeld = Promise.withResolvers<void>();
		},
		peer(id: string, reply?: (payload: RecoveryPageReply) => void) {
			const key = new Uint8Array(32);
			const pages: string[] = [];
			const proofs: string[] = [];
			transport.addPeer(
				id,
				(frame) => {
					const result = decodeFrame(frame, key);
					if (!result.ok) throw new Error(`Invalid fixture frame: ${result.error}`);
					const { type, payload } = result.value;
					if (type === WsMessageType.RECOVERY_PAGE_REPLY) {
						pages.push(payload.status);
						queueMicrotask(() => reply?.(payload));
					}
					if (type === WsMessageType.RECOVERY_PROOF)
						proofs.push(payload.kind === "result" ? payload.status : payload.kind);
					return true;
				},
				key,
			);
			transport.recordRecoveryCapability(id, () => true, RECOVERY_PAGE_CAPABILITY);
			db.run("INSERT INTO sync_recovery_obligations VALUES (?, ?, ?)", [id, first, first]);
			transport.drainChangelog(id);
			const watch = () => () => {};
			return {
				pages,
				proofs,
				page(sequence = 0) {
					transport.handleRecoveryPageRequest(
						id,
						{ ...gap, kind: "recovery-page-request", sequence },
						watch,
					);
				},
				proof() {
					transport.handleRecoveryProof(
						id,
						{ ...gap, kind: "verify", peerSiteId: id, digestVersion: DIGEST_VERSION, digest },
						watch,
					);
				},
			};
		},
		async [Symbol.asyncDispose]() {
			transport.stop();
			proofHeld.resolve();
			for (const read of reads) read.release();
			await transport.waitForRecoveryIdle();
			db.close();
			wal[Symbol.dispose]();
		},
	};
}

test.each(["parent-stalled", "clock-expired", "read-failed"] as const)(
	"the hub log names %s without error details",
	async (code) => {
		await using f = fixture(new RecoveryVerificationError(code, "private database path"));
		const a = f.peer("a");
		a.proof();
		await f.finishProof();
		expect(a.proofs).toEqual(["verification-failed"]);
		expect(f.warnings.filter(([message]) => /verification/i.test(String(message)))).toEqual([
			["[sync] Recovery verification failed", { peerSiteId: "a", reason: code }],
		]);
		expect(f.db.query("SELECT reason, failure_count FROM sync_recovery_retry").all()).toEqual([
			{ reason: "read-failed", failure_count: 1 },
		]);
	},
);

test("shared slot refuses both kinds of work during a held page read", async () => {
	await using f = fixture();
	const a = f.peer("a");
	const b = f.peer("b");
	const c = f.peer("c");
	a.page();
	b.page();
	c.proof();
	expect(f.reads.map((read) => read.peer)).toEqual(["a"]);
	expect(f.proofReads).toEqual([]);
	expect(b.pages).toEqual(["busy"]);
	expect(c.proofs).toEqual(["verification-busy"]);
});

test("per-peer pacing drops a too-fast repeat even when no reader started", async () => {
	await using f = fixture();
	const a = f.peer("a");
	a.page(1);
	expect(a.pages).toEqual(["invalid-sequence"]);
	f.advance(RECOVERY_PAGE_PACE_MS - 1);
	a.page();
	expect(f.reads).toHaveLength(0);
	expect(a.pages).toEqual(["invalid-sequence"]);
	f.advance(1);
	a.page();
	expect(f.reads).toHaveLength(1);
});

test("cross-peer pacing holds after the reader exits even with no earlier waiter", async () => {
	await using f = fixture();
	const a = f.peer("a");
	const b = f.peer("b");
	a.page();
	await f.finishPage();
	f.advance(RECOVERY_PAGE_PACE_MS - 1);
	b.page();
	expect(b.pages).toEqual(["busy"]);
	expect(f.reads.map((read) => read.peer)).toEqual(["a"]);
	f.advance(RECOVERY_PAGE_PACE_MS);
	b.page();
	expect(f.reads.map((read) => read.peer)).toEqual(["a", "b"]);
});

test("reservation serves the oldest peer across pages and proofs without giving a peer two turns", async () => {
	await using f = fixture();
	const a = f.peer("a");
	const b = f.peer("b");
	const c = f.peer("c");
	a.page();
	b.page();
	b.proof();
	c.proof();
	await f.finishPage();
	f.advance(RECOVERY_PAGE_PACE_MS);
	// Neither the prior reader nor a later proof can steal B's reserved turn.
	a.page(1);
	c.proof();
	expect(a.pages).toEqual(["page", "busy"]);
	expect(c.proofs).toEqual(["verification-busy", "verification-busy"]);
	b.page();
	expect(f.reads.map((read) => read.peer)).toEqual(["a", "b"]);
	await f.finishPage();
	f.advance(RECOVERY_PAGE_PACE_MS);
	c.proof();
	expect(f.proofReads).toEqual(["c"]);
	// B queues again while C holds the reader longer than the front-of-queue lease.
	b.page(1);
	f.advance(MAX_VERIFICATION_MS);
	await f.finishProof();
	// A was already queued; disconnect removes it without waiting for expiry.
	f.transport.removePeer("a");
	f.advance(249);
	b.page(1);
	expect(b.pages).toEqual(["busy", "page", "busy", "busy"]);
	f.advance(RECOVERY_PAGE_PACE_MS);
	b.page(1);
	expect(f.reads.map((read) => read.peer)).toEqual(["a", "b", "b"]);
});

test.each(["gap removed", "gap widened", "disconnected", "expired"] as const)(
	"reservation stops blocking other peers when %s",
	async (cause) => {
		await using f = fixture();
		const a = f.peer("a");
		const b = f.peer("b");
		const c = f.peer("c");
		a.page();
		b.page();
		await f.finishPage();
		f.advance(RECOVERY_PAGE_PACE_MS);
		c.page();
		expect(c.pages).toEqual(["busy"]);
		if (cause === "gap removed")
			f.db.run("DELETE FROM sync_recovery_obligations WHERE peer_site_id = 'b'");
		if (cause === "gap widened")
			f.db.run(
				"UPDATE sync_recovery_obligations SET pruned_through_hlc = ? WHERE peer_site_id = 'b'",
				[later],
			);
		if (cause === "disconnected") f.transport.removePeer("b");
		f.advance(cause === "expired" ? 5_000 : RECOVERY_PAGE_PACE_MS);
		c.page();
		expect(f.reads.map((read) => read.peer)).toEqual(["a", "c"]);
	},
);

test("silent waiters do not get fresh turns after an idle gap", async () => {
	await using f = fixture();
	const a = f.peer("a");
	const b = f.peer("b");
	const c = f.peer("c");
	const d = f.peer("d");
	a.page();
	b.page();
	c.page();
	await f.finishPage();
	f.advance(RECOVERY_PAGE_PACE_MS + 10_000);
	d.page();
	expect(f.reads.map((read) => read.peer)).toEqual(["a", "d"]);
});

/** Pages for `users`, the first table: tombstones, a partial live page, then complete live pages. */
function sourceSizeScript(position: RecoveryPagePosition): TransferReadReply {
	const { table, phase } = position;
	const page = (complete: boolean, next: RecoveryPagePosition): TransferReadReply => ({
		status: "page",
		page: { table, phase, columns: [], rows: [], complete },
		next,
	});
	if (phase === "deleted") return page(true, { phase: "live", table, after: null });
	return page(position.after !== null, { phase: "live", table, after: "partial" });
}

async function pageTurn(
	f: ReturnType<typeof fixture>,
	peer: { page(sequence?: number): void },
	sequence: number,
) {
	peer.page(sequence);
	await f.finishPage();
	f.advance(RECOVERY_PAGE_PACE_MS);
}

const sizeDiagnoses = (db: Database) =>
	db.query("SELECT table_name, reason FROM sync_recovery_conflicts").all();
const sizeDiagnosis = { table_name: "users", reason: "source-row-too-large" };

test("only a complete live page retires a source size diagnosis", async () => {
	await using f = fixture(undefined, sourceSizeScript);
	const a = f.peer("a");
	recordSyncRecoveryConflict(f.db, "a", "users", null, "source-row-too-large");
	await pageTurn(f, a, 0); // complete tombstone page
	expect(sizeDiagnoses(f.db)).toEqual([sizeDiagnosis]);
	await pageTurn(f, a, 1); // partial live page
	expect(sizeDiagnoses(f.db)).toEqual([sizeDiagnosis]);
	await pageTurn(f, a, 2); // complete live page
	expect(sizeDiagnoses(f.db)).toEqual([]);
	expect(a.pages).toEqual(["page", "page", "page"]);
});

test("completed live tables without a diagnosis do not write", async () => {
	await using f = fixture(undefined, sourceSizeScript);
	const a = f.peer("a");
	for (let sequence = 0; sequence < 2; sequence++) await pageTurn(f, a, sequence);
	const writes: string[] = [];
	const run = f.db.run.bind(f.db);
	f.db.run = ((sql: string, ...args: unknown[]) => {
		writes.push(sql);
		return run(sql, ...(args as never[]));
	}) as typeof f.db.run;
	await pageTurn(f, a, 2);
	expect(writes.filter((sql) => sql.includes("sync_recovery_conflict"))).toEqual([]);
	expect(a.pages).toEqual(["page", "page", "page"]);
});

test("a failed diagnosis cleanup does not stop a healthy transfer", async () => {
	await using f = fixture(undefined, sourceSizeScript);
	const a = f.peer("a");
	recordSyncRecoveryConflict(f.db, "a", "users", null, "source-row-too-large");
	const run = f.db.run.bind(f.db);
	f.db.run = ((sql: string, ...args: unknown[]) => {
		if (sql.includes("DELETE FROM sync_recovery_conflict"))
			throw new Error("private fixture detail");
		return run(sql, ...(args as never[]));
	}) as typeof f.db.run;
	for (let sequence = 0; sequence < 4; sequence++) await pageTurn(f, a, sequence);
	expect(a.pages).toEqual(["page", "page", "page", "page"]);
	expect(sizeDiagnoses(f.db)).toEqual([sizeDiagnosis]);
	expect(JSON.stringify(f.warnings)).not.toContain("private fixture detail");
});

test("exact-gap recheck rejects a captured page after a direct hub database write", async () => {
	await using f = fixture();
	const a = f.peer("a");
	a.page();
	expect(f.reads).toHaveLength(1);
	// No drain, gap notice, or disconnect can invalidate the captured continuation for us.
	f.db.run("UPDATE sync_recovery_obligations SET pruned_through_hlc = ? WHERE peer_site_id = 'a'", [
		later,
	]);
	await f.finishPage();
	expect(a.pages).toEqual(["stale-gap"]);
});

test("spoke finishes on its original connection behind several maximum-length proof waiters", async () => {
	await using f = fixture();
	using db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const blockers = ["first", "second", "third"].map((id) => f.peer(id));
	let receive: (reply: RecoveryPageReply) => void;
	const spoke = f.peer("spoke", (reply) => receive(reply));
	for (const blocker of blockers) blocker.proof();
	const timers = new Set<{ at: number; run: () => void }>();
	const statuses: string[] = [];
	const client = startRecoveryPageClient({
		db,
		hub: "hub",
		gap,
		current: () => true,
		send: ({ sequence }) => {
			spoke.page(sequence);
			return true;
		},
		status: (status) => statuses.push(status),
		schedule(run, delay) {
			const timer = { at: f.clock() + delay, run };
			timers.add(timer);
			return () => {
				timers.delete(timer);
			};
		},
	});
	receive = client.receive;
	async function advanceTo(at: number) {
		await Promise.resolve(); // initial request
		await Promise.resolve(); // its reply
		for (;;) {
			const [timer] = timers;
			if (!timer || timer.at > at) break;
			f.advance(timer.at - f.clock());
			timers.delete(timer);
			const before = f.reads.length;
			timer.run();
			if (f.reads.length > before) await f.finishPage();
			else await Promise.resolve();
		}
		f.advance(at - f.clock());
	}
	try {
		for (const [i, blocker] of blockers.entries()) {
			if (i > 0) {
				await advanceTo(f.clock() + 250 + 4_999);
				blocker.proof();
			}
			await advanceTo(f.clock() + MAX_VERIFICATION_MS);
			await f.finishProof();
		}
		expect(f.proofReads).toEqual(["first", "second", "third"]);
		await advanceTo(f.clock() + 30_000);
		expect(statuses.at(-1)).toBe("complete");
		expect(timers.size).toBe(0);
	} finally {
		client.stop();
	}
});
