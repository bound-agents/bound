import { expect, it, spyOn } from "bun:test";
import fc from "fast-check";
import {
	clearSwrCache,
	fetchCached,
	invalidateCache,
	isCacheFresh,
	peekCache,
	setCache,
} from "../swr-cache";

const keys = ["0", "1", "-1", "", "__proto__", "x:", "x:0", "x:1"] as const;
const key = fc.constantFrom(...keys);
const ttl = fc.constantFrom(0, 1, 2, 14_999, 15_000, 15_001);
const operations = fc.oneof(
	fc.record({ kind: fc.constant("set" as const), key }),
	fc.record({ kind: fc.constant("invalidate" as const), key: fc.option(key, { nil: undefined }) }),
	fc.record({ kind: fc.constant("advance" as const), ms: ttl }),
	fc.record({ kind: fc.constant("fetch" as const), key, ttl, force: fc.boolean() }),
	fc.record({ kind: fc.constant("settle" as const), index: fc.nat(11), fail: fc.boolean() }),
);

// Abstract history: each key's latest writer owns a ticket; only that ticket may
// publish. Cache visibility and outstanding callers are separate projections.
async function exercise(ops: fc.ArbitraryValue<typeof operations>[], eager: boolean) {
	let now = 0;
	const clock = spyOn(Date, "now").mockImplementation(() => now);
	clearSwrCache();
	const model = keys.map((key) => ({
		key,
		sample: undefined as { value: number; at: number } | undefined,
		ticket: undefined as number | undefined,
	}));
	function modelEntry(key: string) {
		const entry = model.find((e) => e.key === key);
		if (!entry) throw new Error(`Unknown model key: ${key}`);
		return entry;
	}
	const requests: {
		ticket: number;
		key: string;
		finish: (fail: boolean) => void;
		callers: Promise<unknown>[];
	}[] = [];
	function observe() {
		for (const { key, sample } of model) {
			expect(peekCache(key)).toBe(sample?.value);
			for (const age of [0, 1, 2, 15_000]) {
				expect(isCacheFresh(key, age)).toBe(sample !== undefined && now < sample.at + age);
			}
		}
	}
	async function settle(index: number, fail: boolean) {
		if (!requests.length) return;
		const [request] = requests.splice(index % requests.length, 1);
		const entry = modelEntry(request.key);
		if (entry.ticket === request.ticket) {
			entry.ticket = undefined;
			if (!fail) entry.sample = { value: request.ticket, at: now };
		}
		request.finish(fail);
		for (const caller of request.callers) {
			expect(await caller).toEqual(fail ? { error: request.ticket } : { value: request.ticket });
		}
	}
	try {
		for (const [ticket, op] of ops.entries()) {
			switch (op.kind) {
				case "advance":
					now += op.ms;
					break;
				case "invalidate":
					invalidateCache(op.key);
					for (const entry of model) {
						if (
							op.key === undefined ||
							entry.key === op.key ||
							(op.key.endsWith(":") && entry.key.startsWith(op.key))
						) {
							entry.sample = undefined;
							entry.ticket = undefined;
						}
					}
					break;
				case "settle":
					await settle(op.index, op.fail);
					break;
				case "set": {
					const entry = modelEntry(op.key);
					entry.sample = { value: ticket, at: now };
					entry.ticket = undefined;
					expect(setCache(op.key, ticket)).toBe(ticket);
					break;
				}
				case "fetch": {
					const entry = modelEntry(op.key);
					const fresh = !op.force && entry.sample !== undefined && now < entry.sample.at + op.ttl;
					const share =
						!op.force && !fresh ? requests.find((r) => r.ticket === entry.ticket) : undefined;
					const { promise, resolve, reject } = Promise.withResolvers<number>();
					let calls = 0;
					const caller = fetchCached(
						op.key,
						() => {
							calls++;
							return promise;
						},
						{ staleTimeMs: op.ttl, force: op.force },
					).then(
						(value) => ({ value }),
						(error: number) => ({ error }),
					);
					if (calls) {
						requests.push({
							ticket,
							key: op.key,
							callers: [caller],
							finish: (fail) => (fail ? reject(ticket) : resolve(ticket)),
						});
					}
					expect(calls).toBe(fresh || share ? 0 : 1);
					if (fresh) expect(await caller).toEqual({ value: entry.sample?.value });
					else if (share) share.callers.push(caller);
					else entry.ticket = ticket;
					break;
				}
			}
			if (eager) observe();
		}
		// Settle without a read between writes: older requests can finish last.
		while (requests.length) await settle(requests.length - 1, false);
		observe();
	} finally {
		for (const request of requests) request.finish(true);
		await Promise.all(requests.flatMap((r) => r.callers));
		clearSwrCache();
		clock.mockRestore();
	}
}

const examples: [fc.ArbitraryValue<typeof operations>[]][] = [
	[
		[
			{ kind: "fetch", key: "x:0", ttl: 0, force: false },
			{ kind: "invalidate", key: "x:" },
			{ kind: "fetch", key: "x:0", ttl: 0, force: false },
		],
	],
	[
		[
			{ kind: "set", key: "0" },
			{ kind: "advance", ms: 15_000 },
			{ kind: "fetch", key: "0", ttl: 15_000, force: false },
			{ kind: "settle", index: 0, fail: true },
			{ kind: "fetch", key: "0", ttl: 15_000, force: false },
		],
	],
	[
		[
			{ kind: "set", key: "" },
			{ kind: "set", key: "0" },
			{ kind: "invalidate", key: "" },
		],
	],
];

for (const eager of [true, false]) {
	it(`refines SWR history with ${eager ? "eager" : "delayed"} observations`, async () => {
		await fc.assert(
			fc.asyncProperty(fc.array(operations, { minLength: 3, maxLength: 12 }), (ops) =>
				exercise(ops, eager),
			),
			{ numRuns: 300, examples },
		);
	});
}
