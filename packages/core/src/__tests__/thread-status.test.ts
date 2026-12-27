import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { TypedEventEmitter } from "@bound/shared";
import { startThreadRun } from "../thread-status";

describe("startThreadRun (#981)", () => {
	let db: Database;
	let bus: TypedEventEmitter;
	let seen: string[];

	beforeEach(() => {
		db = new Database(":memory:");
		bus = new TypedEventEmitter();
		seen = [];
		bus.on("status:forward", ({ thread_id, status }) => {
			seen.push(`${thread_id}:${status}`);
		});
	});
	afterEach(() => db.close());

	it("only the last live run reports idle, in either order", () => {
		for (const firstToEnd of [0, 1]) {
			seen.length = 0;
			const runs = [startThreadRun(db, bus, "t"), startThreadRun(db, bus, "t")];
			for (const run of runs) run.thinking();
			runs[firstToEnd]?.end();
			expect(seen).toEqual(["t:thinking", "t:thinking"]);
			runs[1 - firstToEnd]?.end();
			expect(seen).toEqual(["t:thinking", "t:thinking", "t:idle"]);
		}
	});

	it("ending a run twice does not end another, and an ended run reports nothing", () => {
		const first = startThreadRun(db, bus, "t");
		const second = startThreadRun(db, bus, "t");
		first.end();
		first.end();
		first.thinking();
		expect(seen).toEqual([]);
		second.end();
		second.end();
		expect(seen).toEqual(["t:idle"]);
	});

	it("an ended run does not disturb a later run on the thread", () => {
		const old = startThreadRun(db, bus, "t");
		old.end();
		const next = startThreadRun(db, bus, "t");
		old.end();
		next.thinking();
		next.end();
		expect(seen).toEqual(["t:idle", "t:thinking", "t:idle"]);
	});

	it("keeps threads and databases apart", () => {
		const otherDb = new Database(":memory:");
		startThreadRun(db, bus, "a");
		startThreadRun(otherDb, bus, "b");
		startThreadRun(db, bus, "b").end();
		expect(seen).toEqual(["b:idle"]);
		otherDb.close();
	});
});
