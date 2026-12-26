import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	BOUND_TABLE_COLUMNS,
	CONSISTENCY_TABLES,
} from "@bound/core";
import { getPeerCursor } from "../peer-cursor.js";
import type { startRecoveryEpisode } from "../recovery-episode.js";
import { getRecoveryObligation, type RecoveryObligation } from "../recovery-obligation.js";
import { firstRecoveryPage } from "../recovery-page.js";
import type { startRecoveryPageClient } from "../recovery-page-client.js";
import { type WsClientConfig, WsSyncClient } from "../ws-client.js";

const gap = {
	first_missed_hlc: "2026-01-01T00:00:00.000Z_0000_hub",
	pruned_through_hlc: "2026-01-01T00:00:00.000Z_0000_hub",
};
const minute = 60_000;

async function fixture() {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	let now = 0;
	const timers = new Set<{ at: number; run: () => void }>();
	const clock = {
		now: () => now,
		schedule(run: () => void, delay: number) {
			const timer = { at: now + delay, run };
			timers.add(timer);
			return () => {
				timers.delete(timer);
			};
		},
	};
	// Exercise the real socket driver without network or crypto timing. The send
	// stub means no test input can grant acceptance or touch a peer cursor.
	const client = new WsSyncClient({
		hubSiteId: "hub",
		siteId: "spoke",
		db,
		recoveryClock: clock,
	} as unknown as WsClientConfig);
	const internal = client as unknown as {
		ws: object;
		symmetricKey: Uint8Array;
		recoveryGap: RecoveryObligation;
		recoveryPageCredentials: () => boolean;
		recoveryPageClient: ReturnType<typeof startRecoveryPageClient>;
		recoveryEpisode?: ReturnType<typeof startRecoveryEpisode>;
		beginRecoveryPages: (gap: RecoveryObligation) => void;
		send: () => boolean;
	};
	// connected is a getter over the socket's readyState.
	internal.ws = { readyState: WebSocket.OPEN };
	internal.symmetricKey = new Uint8Array(32);
	internal.recoveryGap = gap;
	internal.recoveryPageCredentials = () => true;
	internal.send = () => true;
	let sequence = 0;
	let position = firstRecoveryPage();
	function begin(nextGap = gap) {
		internal.recoveryGap = nextGap;
		internal.beginRecoveryPages(nextGap);
		sequence = 0;
		position = firstRecoveryPage();
	}
	begin();
	await Promise.resolve();
	await Promise.resolve();
	return {
		client,
		internal,
		db,
		timers,
		async begin(nextGap: RecoveryObligation) {
			begin(nextGap);
			await Promise.resolve();
			await Promise.resolve();
		},
		advance(ms: number) {
			const through = now + ms;
			for (;;) {
				const next = [...timers].sort((a, b) => a.at - b.at)[0];
				if (!next || next.at > through) break;
				timers.delete(next);
				now = next.at;
				next.run();
			}
			now = through;
		},
		page(complete = false) {
			const current = position;
			internal.recoveryPageClient.receive({
				...internal.recoveryGap,
				kind: "recovery-page-reply",
				sequence: sequence++,
				status: "page",
				page: {
					table: current.table,
					phase: current.phase,
					columns: Object.keys(BOUND_TABLE_COLUMNS[current.table])
						.filter((c) => current.table !== "semantic_memory" || c !== "last_accessed_at")
						.sort(),
					rows: [],
					complete,
				},
			});
			if (complete) {
				const table = CONSISTENCY_TABLES[CONSISTENCY_TABLES.indexOf(current.table) + 1];
				position = table
					? { ...current, table }
					: { ...current, phase: "live", table: CONSISTENCY_TABLES[0] };
			}
		},
		busy() {
			internal.recoveryPageClient.receive({
				...internal.recoveryGap,
				kind: "recovery-page-reply",
				sequence,
				status: "busy",
			});
		},
		unchanged() {
			expect(client.pendingRecoveryGap).toEqual(internal.recoveryGap);
			expect(getPeerCursor(db, "hub")).toBeNull();
			expect(getRecoveryObligation(db, "hub")).toBeNull();
			expect(db.query("SELECT status FROM sync_recovery_transfer").get()).not.toEqual({
				status: "accepted",
			});
		},
		[Symbol.dispose]() {
			internal.recoveryEpisode?.stop();
			internal.recoveryPageClient?.stop();
			db.close();
		},
	};
}

test("page-only socket: endless empty incomplete pages stop at seven active days", async () => {
	using f = await fixture();
	for (let i = 0; i < 7 * 24 * 60 * 6 && f.client.recoveryTransferStatus !== "timeout"; i++) {
		f.page();
		f.advance(10_000);
	}
	expect(f.client.recoveryTransferStatus).toBe("timeout");
	expect(f.db.query("SELECT status FROM sync_recovery_transfer").get()).toEqual({
		status: "timeout",
	});
	expect(f.timers.size).toBe(0);
	f.unchanged();
});

test("page-only socket: endless busy replies exhaust admission durably", async () => {
	using f = await fixture();
	for (
		let i = 0;
		i < (24 * 60 * 60) / 2 + 10 && f.client.recoveryTransferStatus !== "proof-timeout";
		i++
	) {
		f.busy();
		f.advance(2_000);
	}
	expect(f.client.recoveryTransferStatus).toBe("proof-timeout");
	expect(f.db.query("SELECT status FROM sync_recovery_transfer").get()).toEqual({
		status: "proof-timeout",
	});
	expect(f.timers.size).toBe(0);
	f.unchanged();
});

test("page-only socket: no applied page stops finitely", async () => {
	using f = await fixture();
	// Refused sends keep retrying, but are not authenticated admission waits.
	f.internal.send = () => false;
	f.busy();
	f.advance(15 * minute + 2_000);
	expect(f.client.recoveryTransferStatus).toBe("timeout");
	f.unchanged();
});

test("page-only socket: a changed gap starts fresh active and admission budgets", async () => {
	using f = await fixture();
	for (let i = 0; i < 43_210 && f.client.recoveryTransferStatus !== "proof-timeout"; i++) {
		f.busy();
		f.advance(2_000);
	}
	expect(f.client.recoveryTransferStatus).toBe("proof-timeout");
	const changed = { ...gap, pruned_through_hlc: "2026-01-02T00:00:00.000Z_0000_hub" };
	await f.begin(changed);
	expect(f.client.recoveryTransferStatus).toBe("transferring");
	for (let i = 0; i < 41_400; i++) {
		f.busy();
		f.advance(2_000);
	}
	expect(f.client.recoveryTransferStatus).not.toBe("proof-timeout");
	f.unchanged();
});

test("page-only socket: long honest empty incomplete run finishes without accepting", async () => {
	using f = await fixture();
	for (let i = 0; i < 1_000; i++) {
		f.page();
		f.advance(1_000);
	}
	expect(f.client.recoveryTransferStatus).toBe("transferring");
	for (let i = 0; i < 2 * CONSISTENCY_TABLES.length; i++) {
		f.page(true);
		f.advance(135);
	}
	expect(f.client.recoveryTransferStatus).toBe("complete");
	expect(f.internal.recoveryEpisode).toBeDefined();
	expect(f.timers.size).toBe(0);
	f.unchanged();
});

test("page-only socket: changed gap resets cumulative active work, not just inactivity", async () => {
	using f = await fixture();
	for (let i = 0; i < 6 * 24 * 60 * 6; i++) {
		f.page();
		f.advance(10_000);
	}
	expect(f.client.recoveryTransferStatus).toBe("transferring");
	await f.begin({ ...gap, pruned_through_hlc: "2026-01-03T00:00:00.000Z_0000_hub" });
	for (let i = 0; i < 2 * 24 * 60 * 6; i++) {
		f.page();
		f.advance(10_000);
	}
	expect(f.client.recoveryTransferStatus).toBe("transferring");
	f.unchanged();
});

test("page-only socket: a single missing page reply retains timeout", async () => {
	using f = await fixture();
	f.advance(12_000);
	expect(f.client.recoveryTransferStatus).toBe("timeout");
	expect(f.timers.size).toBe(0);
	f.unchanged();
});
