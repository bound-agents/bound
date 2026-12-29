import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	type AppContext,
	applySchema,
	type DeferredIndexBuildResult,
	getDeferredIndexSkips,
	setDeferredIndexSkips,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { startDeferredIndexBuild } from "../deferred-indexes";

interface LogEntry {
	level: string;
	message: string;
	meta?: Record<string, unknown>;
}

const SITE = "site-this-host";

function makeLogger(entries: LogEntry[]): AppContext["logger"] {
	const log = (level: string) => (message: string, meta?: Record<string, unknown>) => {
		entries.push({ level, message, meta });
	};
	return {
		debug: log("debug"),
		info: log("info"),
		warn: log("warn"),
		error: log("error"),
	} as unknown as AppContext["logger"];
}

function liveAdvisories(db: Database) {
	return db
		.query<{ status: string; created_by: string; evidence: string }, []>(
			"SELECT status, created_by, evidence FROM advisories WHERE deleted = 0",
		)
		.all();
}

/** A build stand-in whose `done` the test settles. */
function fakeBuild() {
	let resolve: (result: DeferredIndexBuildResult) => void = () => {};
	let reject: (error: Error) => void = () => {};
	const calls: Array<{ path: string; names: string[] }> = [];
	let cancelled = false;
	const build = (path: string, options: { indexes?: ReadonlyArray<{ name: string }> } = {}) => {
		calls.push({ path, names: (options.indexes ?? []).map(({ name }) => name) });
		const done = new Promise<DeferredIndexBuildResult>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		return {
			done,
			cancel() {
				cancelled = true;
				reject(new Error("deferred index build cancelled"));
			},
		};
	};
	return {
		build,
		calls,
		resolve: (result: DeferredIndexBuildResult) => resolve(result),
		reject: (error: Error) => reject(error),
		isCancelled: () => cancelled,
	};
}

describe("startDeferredIndexBuild (#991)", () => {
	let db: Database;
	let logs: LogEntry[];
	let deferred: Array<() => void>;
	const stack = { defer: (fn: () => void) => void deferred.push(fn) };

	function context(pending: string[], dbPath = "/data/bound.db") {
		return {
			db,
			siteId: SITE,
			hostName: "host-a",
			eventBus: new TypedEventEmitter(),
			logger: makeLogger(logs),
			pendingDeferredIndexes: pending,
			dbPath,
		};
	}

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		logs = [];
		deferred = [];
	});
	afterEach(() => db.close());

	it("raises the advisory for what the worker skipped, and logs each skip", async () => {
		const fake = fakeBuild();
		const finished = startDeferredIndexBuild(context(["idx_messages_parks"]), stack, fake.build);
		expect(fake.calls).toEqual([{ path: "/data/bound.db", names: ["idx_messages_parks"] }]);
		fake.resolve({
			built: [],
			skipped: [{ name: "idx_messages_parks", reason: "too slow", readMs: 3000 }],
		});
		await finished;
		expect(liveAdvisories(db)).toEqual([
			{ status: "proposed", created_by: SITE, evidence: "idx_messages_parks" },
		]);
		expect(logs.filter((entry) => entry.level === "warn").map((entry) => entry.meta)).toEqual([
			{ index: "idx_messages_parks", reason: "too slow" },
		]);
	});

	it("resolves the advisory on the same boot when the worker skips nothing", async () => {
		const first = fakeBuild();
		const raised = startDeferredIndexBuild(context(["idx_messages_parks"]), stack, first.build);
		first.resolve({ built: [], skipped: [{ name: "idx_messages_parks", reason: "x", readMs: 1 }] });
		await raised;
		const second = fakeBuild();
		// Memory changed, so the remembered skip is measured again (#1050).
		const resolved = startDeferredIndexBuild(
			context(["idx_messages_parks"]),
			stack,
			second.build,
			() => ({
				databaseBytes: 0,
				usableMemoryBytes: 1,
			}),
		);
		second.resolve({ built: ["idx_messages_parks"], skipped: [] });
		await resolved;
		expect(liveAdvisories(db).map((row) => row.status)).toEqual(["applied"]);
	});

	it("resolves the advisory without a build when nothing is pending", async () => {
		const first = fakeBuild();
		const raised = startDeferredIndexBuild(context(["idx_messages_parks"]), stack, first.build);
		first.resolve({ built: [], skipped: [{ name: "idx_messages_parks", reason: "x", readMs: 1 }] });
		await raised;
		const idle = fakeBuild();
		await startDeferredIndexBuild(context([]), stack, idle.build);
		expect(idle.calls).toEqual([]);
		expect(liveAdvisories(db).map((row) => row.status)).toEqual(["applied"]);
	});

	it("cancels the build at shutdown and then changes no advisory", async () => {
		const fake = fakeBuild();
		const finished = startDeferredIndexBuild(context(["idx_messages_parks"]), stack, fake.build);
		for (const fn of deferred) fn();
		expect(fake.isCancelled()).toBe(true);
		await finished;
		expect(liveAdvisories(db)).toEqual([]);
		expect(logs.filter((entry) => entry.level === "warn")).toEqual([]);
	});

	it("logs a failed build and leaves the advisory alone", async () => {
		const fake = fakeBuild();
		const finished = startDeferredIndexBuild(context(["idx_messages_parks"]), stack, fake.build);
		fake.reject(new Error("worker crashed"));
		await finished;
		expect(liveAdvisories(db)).toEqual([]);
		expect(logs.find((entry) => entry.level === "warn")?.meta).toEqual({ error: "worker crashed" });
	});

	it("does not build an in-memory database", async () => {
		const fake = fakeBuild();
		await startDeferredIndexBuild(context(["idx_messages_parks"], ":memory:"), stack, fake.build);
		expect(fake.calls).toEqual([]);
	});

	describe("remembering a skip (#1050)", () => {
		const skippedParks = {
			built: [],
			skipped: [{ name: "idx_messages_parks", reason: "predicted write lock", readMs: 3000 }],
		};
		const at =
			(databaseBytes: number, usableMemoryBytes = 8e9) =>
			() => ({
				databaseBytes,
				usableMemoryBytes,
			});
		async function boot(
			pending: string[],
			conditions: () => { databaseBytes: number; usableMemoryBytes: number },
			result?: DeferredIndexBuildResult,
		) {
			const fake = fakeBuild();
			const finished = startDeferredIndexBuild(context(pending), stack, fake.build, conditions);
			if (result) fake.resolve(result);
			await finished;
			return fake.calls;
		}

		it("does not read a table again on the next boot, and keeps the advisory", async () => {
			expect(await boot(["idx_messages_parks"], at(1e9), skippedParks)).toHaveLength(1);
			expect(await boot(["idx_messages_parks"], at(1.05e9))).toEqual([]);
			expect(liveAdvisories(db)).toEqual([
				{ status: "proposed", created_by: SITE, evidence: "idx_messages_parks" },
			]);
		});

		it("builds the other pending indexes and keeps the remembered one in the advisory", async () => {
			await boot(["idx_messages_parks"], at(1e9), skippedParks);
			const calls = await boot(["idx_messages_parks", "idx_change_log_timestamp"], at(1e9), {
				built: ["idx_change_log_timestamp"],
				skipped: [],
			});
			expect(calls.map(({ names }) => names)).toEqual([["idx_change_log_timestamp"]]);
			expect(liveAdvisories(db).map((row) => [row.status, row.evidence])).toEqual([
				["proposed", "idx_messages_parks"],
			]);
		});

		it("checks again once the database shrinks or memory changes", async () => {
			await boot(["idx_messages_parks"], at(1e9), skippedParks);
			expect(await boot(["idx_messages_parks"], at(0.5e9), skippedParks)).toHaveLength(1);
			expect(await boot(["idx_messages_parks"], at(0.5e9, 16e9), skippedParks)).toHaveLength(1);
			expect(await boot(["idx_messages_parks"], at(0.5e9, 16e9))).toEqual([]);
		});

		it("measures again after a release that changes the estimate", async () => {
			await boot(["idx_messages_parks"], at(1e9), skippedParks);
			const [skip] = getDeferredIndexSkips(db);
			if (!skip) throw new Error("no remembered skip");
			setDeferredIndexSkips(db, [{ ...skip, estimateVersion: skip.estimateVersion - 1 }]);
			expect(await boot(["idx_messages_parks"], at(1e9), skippedParks)).toHaveLength(1);
		});

		it("forgets the skip once the index is built offline", async () => {
			await boot(["idx_messages_parks"], at(1e9), skippedParks);
			await boot([], at(1e9));
			expect(liveAdvisories(db).map((row) => row.status)).toEqual(["applied"]);
			// Lost again later: measured afresh, not taken from the old skip.
			expect(await boot(["idx_messages_parks"], at(1e9), skippedParks)).toHaveLength(1);
		});

		it("does not remember a skip that read nothing or whose read failed", async () => {
			await boot(["idx_messages_parks"], at(1e9), {
				built: [],
				skipped: [{ name: "idx_messages_parks", reason: "the timed read failed: x", readMs: null }],
			});
			expect(await boot(["idx_messages_parks"], at(1e9), skippedParks)).toHaveLength(1);
		});
	});
});
