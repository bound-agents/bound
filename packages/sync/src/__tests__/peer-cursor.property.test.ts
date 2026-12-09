import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import { HLC_ZERO } from "@bound/shared";
import fc from "fast-check";
import {
	getConfirmedSyncWatermark,
	getPeerCursor,
	incrementSyncErrors,
	resetSyncErrors,
	updatePeerCursor,
} from "../peer-cursor.js";

const peers = ["0", "1", "-1", "", "__proto__", "a:b|c"] as const;
const cursor = fc.integer({ min: 1, max: 5 });
const hlc = (n: number) => (n === 0 ? HLC_ZERO : `2026-01-01T00:00:00.000Z_000${n}_peer`);
const operation = fc.oneof(
	{ weight: 4, arbitrary: cursor.map((n) => ({ kind: "ack", n }) as const) },
	{ weight: 2, arbitrary: cursor.map((n) => ({ kind: "send", n }) as const) },
	{ weight: 2, arbitrary: cursor.map((n) => ({ kind: "receive", n }) as const) },
	fc.constant({ kind: "increment" } as const),
	fc.constant({ kind: "reset" } as const),
	fc.constant({ kind: "touch" } as const),
);

type Operation = ReturnType<typeof operation.generate>["value"];

// Use an operation log, not a second upsert: sent and received are writable
// transport checkpoints (reseed/rewind); only ack evidence is cumulative.
function project(history: Operation[]) {
	if (history.every((op) => op.kind === "reset")) return null;
	const last = (kind: "send" | "receive") =>
		history.reduce((n, op) => (op.kind === kind ? op.n : n), 0);
	return {
		last_sent: hlc(last("send")),
		last_received: hlc(last("receive")),
		last_confirmed: hlc(Math.max(0, ...history.flatMap((op) => (op.kind === "ack" ? [op.n] : [])))),
		sync_errors: history
			.slice(history.findLastIndex((op) => op.kind === "reset") + 1)
			.filter((op) => op.kind === "increment").length,
	};
}

it("retains the highest acknowledgement, independently of checkpoints and error updates", () => {
	fc.assert(
		fc.property(
			fc.array(fc.tuple(fc.constantFrom(...peers), operation), { minLength: 3, maxLength: 12 }),
			(trace) => {
				for (const eager of [true, false]) {
					using db = new Database(":memory:");
					applySchema(db);
					const history = new Map<string, Operation[]>();
					const check = () => {
						for (const peer of peers) {
							const expected = project(history.get(peer) ?? []);
							const row = getPeerCursor(db, peer);
							if (expected) expect(row).toMatchObject({ peer_site_id: peer, ...expected });
							else expect(row).toBeNull();
							expect(getConfirmedSyncWatermark(db, peer)).toBe(
								expected?.last_confirmed ?? HLC_ZERO,
							);
						}
					};
					for (const [peer, op] of trace) {
						const log = history.get(peer) ?? [];
						log.push(op);
						history.set(peer, log);
						switch (op.kind) {
							case "ack":
								updatePeerCursor(db, peer, { last_confirmed: hlc(op.n) });
								break;
							case "send":
								updatePeerCursor(db, peer, { last_sent: hlc(op.n) });
								break;
							case "receive":
								updatePeerCursor(db, peer, { last_received: hlc(op.n) });
								break;
							case "touch":
								updatePeerCursor(db, peer, {});
								break;
							case "increment":
								incrementSyncErrors(db, peer);
								break;
							case "reset":
								resetSyncErrors(db, peer);
								break;
						}
						if (eager) check();
					}
					check();
				}
			},
		),
		{ seed: 4837, numRuns: 80 },
	);
});
