import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import fc from "fast-check";
import {
	acknowledgeDurableWork,
	acknowledgeDurableWorkTransfer,
	beginDurableWorkTransfer,
	claimAndConsumeDurableWorkByIds,
	claimDurableWorkByIds,
	type DurableWorkRow,
	deadLetterClaimedDurableWork,
	deadLetterExpiredDurableWork,
	InvalidDurableWorkRowError,
	insertDurableWork,
	releaseDurableWorkClaim,
	resetProcessingDurableWork,
	rollbackUnsentDurableWorkTransfer,
	sweepStaleTransferringDurableWork,
} from "../durable-work";
import { applySchema } from "../schema";

const fixed = "2026-01-01T00:00:00.000Z";
const iso = (ms: number) => new Date(ms).toISOString();
const ids = ["0", "1", "-1", "__proto__", "|:\n"];
const idArb = fc.constantFrom(...ids);
const operation = fc.record({
	kind: fc.constantFrom(
		"insert",
		"insert",
		"claim",
		"begin",
		"ack",
		"fail",
		"release",
		"sent",
		"unsent",
		"reset",
		"sweep",
		"expire",
		"batch",
	),
	id: fc.constantFrom(...ids, ""),
	other: idArb,
	key: fc.constantFrom("0", "1", "-1", "", "__proto__", "|:\n"),
	current: fc.boolean(),
	shortTTL: fc.boolean(),
	workKind: fc.constantFrom("result", "stream_chunk"),
});

type Operation = fc.ArbitraryValue<typeof operation>;
const step = (kind: Operation["kind"], params: Partial<Operation> = {}): Operation => ({
	kind,
	id: "0",
	other: "0",
	key: "0",
	current: true,
	shortTTL: false,
	workKind: "result",
	...params,
});
const examples = [
	[
		step("insert"),
		step("claim"),
		step("release"),
		step("claim"),
		step("ack", { current: false }),
		step("ack"),
		step("insert"),
		step("insert", { id: "1" }),
	],
	[
		step("insert"),
		step("begin"),
		step("sweep", { current: false }),
		step("sweep"),
		step("begin"),
		step("sent", { current: false }),
		step("sweep"),
	],
	[
		step("insert"),
		step("claim"),
		step("batch", { other: "1" }),
		step("insert", { id: "1", key: "1" }),
		step("batch", { other: "1", current: false }),
		step("batch", { other: "1" }),
	],
	[step("insert"), step("claim"), step("batch")],
	[step("insert", { shortTTL: true }), step("begin"), step("sweep"), step("expire"), step("sent")],
];

type Item = {
	state: DurableWorkRow["claim_state"];
	kind: string;
	key: string;
	expires: string | null;
	attempts: number;
	lease: { token: string; at: string } | null;
};

for (const eager of [true, false]) {
	test(`durable-work lifecycle refines a token-fenced spool (${eager ? "eager" : "delayed"})`, () => {
		fc.assert(
			fc.property(fc.array(operation, { minLength: 3, maxLength: 12 }), (ops) => {
				using db = new Database(":memory:");
				applySchema(db);
				const entries = new Map<string, Item>();
				const tokens = new Map<string, string[]>();
				const loss = "transfer retries exhausted (no SPOOL_TRANSFER_ACK)";
				const retainUntil = (now: string) => iso(Date.parse(now) + 7 * 86400000);
				const terminal = (item: Item, now: string) => {
					item.state = "dead_letter";
					item.lease = null;
					item.expires = retainUntil(now);
				};
				const observe = () => {
					const rows = db.query<DurableWorkRow, []>("SELECT * FROM durable_work").all();
					expect(
						new Map(
							rows.map((r) => [
								r.id,
								{
									state: r.claim_state,
									attempts: r.attempt_count,
									key: r.idempotency_key,
									kind: r.kind,
									expires: r.expires_at,
									lease: r.claim_token === null ? null : { token: r.claim_token, at: r.claimed_at },
								},
							]),
						),
					).toEqual(entries);
					for (const r of rows) {
						expect(r.claimed_at !== null).toBe(r.claim_token !== null);
						expect(r.consumed_at !== null).toBe(r.claim_state === "consumed");
						expect(r.dead_lettered_at !== null).toBe(r.claim_state === "dead_letter");
						expect(r.target_site_id).toBe("peer");
					}
				};
				const acquire = (
					item: Item,
					id: string,
					token: string,
					at: string,
					state: "processing" | "transferring",
				) => {
					const history = tokens.get(id) ?? [];
					expect(token).toBeTruthy();
					expect(history).not.toContain(token);
					tokens.set(id, [...history, token]);
					item.state = state;
					item.lease = { token, at };
					if (state === "processing") item.attempts++;
				};
				for (const step of ops) {
					const { id, other, key, current, shortTTL, workKind } = step;
					const item = entries.get(id);
					const history = tokens.get(id) ?? [];
					const token = (current ? history.at(-1) : history.at(-2)) ?? "invalid-token";
					const owns = item?.lease?.token === token;
					switch (step.kind) {
						case "insert": {
							const expires = shortTTL ? fixed : null;
							const insert = () =>
								insertDurableWork(db, {
									id,
									kind: workKind,
									idempotency_key: key,
									target_site_id: "peer",
									payload: '["|\\n"]',
									expires_at: expires,
								});
							if (!id || !key) expect(insert).toThrow(InvalidDurableWorkRowError);
							else {
								const fresh =
									!item && ![...entries.values()].some((v) => v.kind === workKind && v.key === key);
								expect(insert()).toBe(fresh);
								if (fresh)
									entries.set(id, {
										state: "pending",
										key,
										kind: workKind,
										expires,
										attempts: 0,
										lease: null,
									});
							}
							break;
						}
						case "claim": {
							const [claim, ...extras] = claimDurableWorkByIds(db, [id, id], "peer");
							expect(extras).toEqual([]);
							if (item?.state === "pending") {
								if (!claim?.claim_token || !claim.claimed_at) throw new Error("Expected claim");
								acquire(item, id, claim.claim_token, claim.claimed_at, "processing");
								expect(claim.attempt_count).toBe(item.attempts);
							} else expect(claim).toBeUndefined();
							break;
						}
						case "begin": {
							const transfer = beginDurableWorkTransfer(db, id);
							if (item?.state === "pending") {
								if (!transfer) throw new Error("Expected transfer token");
								// Anchor the lease clock to the opaque timestamp minted by the API.
								const at = db
									.query<{ claimed_at: string }, [string]>(
										"SELECT claimed_at FROM durable_work WHERE id = ?",
									)
									.get(id)?.claimed_at;
								if (!at) throw new Error("Expected transfer timestamp");
								acquire(item, id, transfer, at, "transferring");
							} else expect(transfer).toBeNull();
							break;
						}
						case "ack":
						case "release":
						case "fail": {
							const allowed = item?.state === "processing" && owns;
							const action =
								step.kind === "ack"
									? acknowledgeDurableWork(db, id, token)
									: step.kind === "release"
										? releaseDurableWorkClaim(db, id, token)
										: deadLetterClaimedDurableWork(db, id, token, "failure", fixed);
							expect(action).toBe(allowed);
							if (allowed) {
								item.lease = null;
								if (step.kind === "fail") terminal(item, fixed);
								else if (step.kind === "ack") item.state = "consumed";
								else {
									item.state = "pending";
									item.attempts--;
								}
							}
							break;
						}
						case "sent":
						case "unsent": {
							const allowed = item?.state === "transferring" && owns;
							const action =
								step.kind === "sent"
									? acknowledgeDurableWorkTransfer
									: rollbackUnsentDurableWorkTransfer;
							expect(action(db, id, token)).toBe(allowed);
							if (allowed) {
								if (step.kind === "sent") entries.delete(id);
								else {
									item.state = "pending";
									item.lease = null;
								}
							}
							break;
						}
						case "reset": {
							const processing = [...entries.values()].filter(
								({ state }) => state === "processing",
							);
							expect(resetProcessingDurableWork(db, "peer")).toBe(processing.length);
							for (const row of processing) {
								row.state = "pending";
								row.lease = null;
							}
							break;
						}
						case "sweep": {
							const base = Date.parse(item?.lease?.at ?? fixed);
							const now = iso(base + (current ? 30000 : 29999));
							const candidates = [...entries.values()].filter(
								(r) =>
									r.state === "transferring" &&
									r.lease &&
									Date.parse(now) - Date.parse(r.lease.at) >= 30000 &&
									(!r.expires || r.expires > now),
							);
							expect(sweepStaleTransferringDurableWork(db, 1, now)).toBe(candidates.length);
							for (const r of candidates) {
								if (r.attempts >= 1) terminal(r, now);
								else {
									r.state = "pending";
									r.lease = null;
									r.attempts++;
								}
							}
							for (const r of candidates.filter((r) => r.state === "dead_letter")) {
								const row = db
									.query<DurableWorkRow, [string]>("SELECT * FROM durable_work WHERE kind = ?")
									.all(r.kind)
									.find((row) => row.idempotency_key === r.key);
								expect(row?.last_error).toBe(loss);
							}
							break;
						}
						case "expire": {
							const expired = [...entries.values()].filter(
								(r) =>
									r.state !== "dead_letter" &&
									r.state !== "consumed" &&
									r.expires !== null &&
									r.expires <= fixed,
							);
							expect(deadLetterExpiredDurableWork(db, fixed)).toBe(expired.length);
							for (const r of expired) terminal(r, fixed);
							break;
						}
						case "batch": {
							const sibling = entries.get(other);
							const batch = [id, other];
							const allowed =
								item?.state === "processing" &&
								owns &&
								(id === other || sibling?.state === "pending");
							expect(
								claimAndConsumeDurableWorkByIds(db, batch, "peer", new Map([[id, token]])),
							).toBe(allowed);
							if (allowed) {
								item.state = "consumed";
								item.lease = null;
								if (id !== other && sibling) {
									sibling.state = "consumed";
									sibling.attempts++;
								}
							}
							break;
						}
					}
					if (eager) observe();
				}
				observe();
			}),
			{ numRuns: 50, examples: examples.map((trace): [Operation[]] => [trace]) },
		);
	});
}
