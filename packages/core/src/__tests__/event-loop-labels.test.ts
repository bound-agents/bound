import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { attachEventLoopLabel, eventLoopOperations, withEventLoopLabel } from "@bound/shared";
import { insertMessage, withTx } from "../change-log";
import { getAll, getAllUncached, getOne } from "../query-builder";
import { applySchema } from "../schema";

it("labels actual SQLite writes and inline reads, restoring the enclosing label after success or error", () => {
	using db = new Database(":memory:");
	applySchema(db);
	const label = new BigInt64Array(new SharedArrayBuffer(8));
	const detach = attachEventLoopLabel(label);
	const operation = () => Number(Atomics.load(label, 0) >> 33n);
	const write = eventLoopOperations["sqlite.write"];
	const query = eventLoopOperations.query;
	try {
		withEventLoopLabel("query", () => {
			withTx(db, () => {
				expect(operation()).toBe(write);
				insertMessage(
					db,
					{
						threadId: "abcdef01-0000-4000-8000-000000000000",
						role: "user",
						content: "hello",
						hostOrigin: "test",
					},
					"test",
				);
				expect(operation()).toBe(write);
			});
			expect(operation()).toBe(query);
			expect(() =>
				withTx(db, () => {
					throw new Error("rollback");
				}),
			).toThrow("rollback");
			expect(operation()).toBe(query);
		});
		const statement = (prefix: bigint) => ({
			compile() {
				expect(operation()).toBe(query);
				expect(Atomics.load(label, 0) & 0x1ffffffffn).toBe(prefix);
				return {
					sql: "SELECT 1 AS value",
					parameters: [],
					query: { kind: "SelectQueryNode" as const },
				};
			},
		});
		expect(getOne(db, statement(1n), "00000000-0000-4000-8000-000000000000")).toEqual({ value: 1 });
		expect(getAll(db, statement(0xabcdef02n), "abcdef01")).toEqual([{ value: 1 }]);
		expect(getAllUncached(db, statement(0n))).toEqual([{ value: 1 }]);
		expect(Atomics.load(label, 0)).toBe(0n);
	} finally {
		detach();
	}
});

it("publishes a message write's thread prefix during the SQLite insert", () => {
	using db = new Database(":memory:");
	applySchema(db);
	const label = new BigInt64Array(new SharedArrayBuffer(8));
	const detach = attachEventLoopLabel(label);
	const run = db.run.bind(db);
	const labels: bigint[] = [];
	db.run = (...args: Parameters<Database["run"]>) => {
		labels.push(Atomics.load(label, 0));
		return run(...args);
	};
	try {
		insertMessage(
			db,
			{
				threadId: "ffffffff-0000-4000-8000-000000000000",
				role: "user",
				content: "hello",
				hostOrigin: "test",
			},
			"test",
		);
		expect(labels[0]).toBe((BigInt(eventLoopOperations["sqlite.write"]) << 33n) | 0x100000000n);
		expect(Atomics.load(label, 0)).toBe(0n);
	} finally {
		detach();
	}
});
