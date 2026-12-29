import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	createFreelistReclaimer,
	type FreelistReclaimerOptions,
	nextPassPages,
	RECLAIM_INITIAL_PASS_PAGES,
	RECLAIM_MAX_PASS_PAGES,
	RECLAIM_MIN_PASS_PAGES,
	startPruningLoop,
} from "../pruning.js";

const openDbs: Database[] = [];
const paths: string[] = [];

afterEach(() => {
	for (const db of openDbs.splice(0)) db.close();
	for (const path of paths.splice(0)) cleanupTmpDirSync(path);
});

function freelist(db: Database): number {
	return (db.query("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count;
}

function walBytes(path: string): number {
	return existsSync(`${path}-wal`) ? statSync(`${path}-wal`).size : 0;
}

/**
 * A file-backed WAL database with a real freelist of about `freePages` pages
 * sitting below a live table of the same size, so reclaiming them moves pages
 * (and writes WAL frames) instead of only truncating the file tail.
 */
function openFixture(freePages: number, incremental = true): { db: Database; path: string } {
	const path = join(tmpdir(), `freelist-reclaimer-${randomUUID()}.db`);
	paths.push(path);
	const db = new Database(path);
	openDbs.push(db);
	if (incremental) db.run("PRAGMA auto_vacuum = INCREMENTAL");
	db.run("PRAGMA journal_mode = WAL");
	db.run("CREATE TABLE filler (id INTEGER PRIMARY KEY, payload BLOB)");
	db.run("CREATE TABLE keeper (id INTEGER PRIMARY KEY, payload BLOB)");
	// One 3000-byte row per 4 KiB page; one statement each keeps setup to one commit.
	const fill = (table: string) =>
		db.run(
			`INSERT INTO ${table} (payload) SELECT randomblob(3000) FROM (WITH RECURSIVE seq(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM seq WHERE n < ?) SELECT n FROM seq)`,
			[freePages],
		);
	fill("filler");
	fill("keeper");
	db.run("DELETE FROM filler");
	db.run("PRAGMA wal_checkpoint(TRUNCATE)");
	return { db, path };
}

/**
 * Deterministic harness: timers queue instead of firing, and the clock advances
 * by `msPerPage` for every page the database actually reclaimed plus the delay
 * of each timer the test fires. No real waits.
 */
function harness(db: Database, msPerPage: number) {
	const queue: Array<{ id: number; fn: () => void; ms: number }> = [];
	let nextId = 1;
	let waited = 0;
	const start = freelist(db);
	const infos: string[] = [];
	const warns: string[] = [];
	const logger = {
		info: (msg: string) => infos.push(msg),
		warn: (msg: string) => warns.push(msg),
		debug: () => {},
		error: () => {},
	} as unknown as Logger;
	const options: FreelistReclaimerOptions = {
		logger,
		now: () => waited + (start - freelist(db)) * msPerPage,
		setTimer: (fn, ms) => {
			const id = nextId++;
			queue.push({ id, fn, ms });
			return id;
		},
		clearTimer: (id) => {
			const index = queue.findIndex((t) => t.id === id);
			if (index >= 0) queue.splice(index, 1);
		},
	};
	/** Fire timers until none remain; returns per-pass {pages, elapsedMs, gapMs}. */
	const drain = (maxPasses = 100_000) => {
		const passes: Array<{ pages: number; elapsedMs: number; gapMs: number }> = [];
		while (queue.length > 0 && passes.length < maxPasses) {
			const timer = queue.shift();
			if (!timer) break;
			waited += timer.ms;
			const before = freelist(db);
			timer.fn();
			const pages = before - freelist(db);
			passes.push({ pages, elapsedMs: pages * msPerPage, gapMs: queue[0]?.ms ?? 0 });
		}
		return passes;
	};
	return { queue, options, infos, warns, drain };
}

describe("nextPassPages", () => {
	it("shrinks a slow pass in proportion to the budget overrun", () => {
		expect(nextPassPages(64, 128, 50)).toBe(25);
	});

	it("grows a fast pass by at most double", () => {
		expect(nextPassPages(64, 1, 50)).toBe(128);
		expect(nextPassPages(64, 0, 50)).toBe(128);
	});

	it("clamps to the minimum and maximum pass size", () => {
		expect(nextPassPages(64, 100_000, 50)).toBe(RECLAIM_MIN_PASS_PAGES);
		expect(nextPassPages(RECLAIM_MAX_PASS_PAGES, 0, 50)).toBe(RECLAIM_MAX_PASS_PAGES);
	});
});

describe("createFreelistReclaimer", () => {
	it("returns before reclaiming anything, then later passes drain the backlog and stop scheduling", () => {
		const { db } = openFixture(1500);
		const before = freelist(db);
		expect(before).toBeGreaterThanOrEqual(1000);
		const h = harness(db, 1);
		const reclaimer = createFreelistReclaimer(db, h.options);

		reclaimer.kick();
		expect(freelist(db)).toBe(before);
		expect(h.queue).toHaveLength(1);

		const first = h.drain(1);
		expect(first[0]?.pages).toBe(RECLAIM_INITIAL_PASS_PAGES);
		expect(freelist(db)).toBe(before - RECLAIM_INITIAL_PASS_PAGES);

		h.drain();
		expect(freelist(db)).toBe(0);
		expect(h.queue).toHaveLength(0);
		expect(reclaimer.running).toBe(false);
	});

	it("sizes passes to the time budget on a slow disk and yields at least four pass-lengths between them", () => {
		const { db } = openFixture(1200);
		const h = harness(db, 2);
		const reclaimer = createFreelistReclaimer(db, { ...h.options, passBudgetMs: 50 });
		reclaimer.kick();
		const passes = h.drain();
		expect(freelist(db)).toBe(0);

		// The first pass is the small fixed probe; every later pass fits the budget.
		expect(passes[0]?.elapsedMs).toBe(RECLAIM_INITIAL_PASS_PAGES * 2);
		for (const pass of passes.slice(1)) expect(pass.elapsedMs).toBeLessThanOrEqual(50);
		for (const pass of passes.slice(0, -1)) {
			expect(pass.gapMs).toBeGreaterThanOrEqual(Math.max(100, pass.elapsedMs * 4));
		}
		expect(passes[1]?.pages).toBe(25);
	});

	it("grows passes on a fast disk without exceeding double per step", () => {
		const { db } = openFixture(1500);
		const h = harness(db, 0.01);
		createFreelistReclaimer(db, { ...h.options, passBudgetMs: 50 }).kick();
		const passes = h.drain();
		expect(freelist(db)).toBe(0);
		for (let i = 1; i < passes.length - 1; i++) {
			expect(passes[i]?.pages ?? 0).toBeLessThanOrEqual((passes[i - 1]?.pages ?? 0) * 2);
		}
		expect(passes.length).toBeLessThan(10);
	});

	it("never overlaps: a kick while a pass is pending schedules nothing new", () => {
		const { db } = openFixture(1100);
		const h = harness(db, 1);
		const reclaimer = createFreelistReclaimer(db, h.options);
		reclaimer.kick();
		reclaimer.kick(0);
		expect(h.queue).toHaveLength(1);
		h.drain(1);
		reclaimer.kick(0);
		expect(h.queue).toHaveLength(1);
	});

	it("stop cancels the pending pass and later kicks are ignored", () => {
		const { db } = openFixture(1100);
		const before = freelist(db);
		const h = harness(db, 1);
		const reclaimer = createFreelistReclaimer(db, h.options);
		reclaimer.kick();
		reclaimer.stop();
		expect(h.queue).toHaveLength(0);
		reclaimer.kick();
		expect(h.queue).toHaveLength(0);
		expect(freelist(db)).toBe(before);
	});

	it("logs start, sparse progress, and completion instead of a line per pass", () => {
		const { db } = openFixture(1500);
		const h = harness(db, 2);
		createFreelistReclaimer(db, { ...h.options, progressLogMs: 3_000 }).kick();
		const passes = h.drain();
		expect(passes.length).toBeGreaterThan(40);
		expect(h.infos[0]).toContain("[vacuum] Reclaiming");
		expect(h.infos.at(-1)).toContain("[vacuum] Reclaimed");
		const progress = h.infos.filter((m) => m.includes("[vacuum] Reclaim progress"));
		expect(progress.length).toBeGreaterThan(0);
		expect(h.infos.length).toBeLessThan(passes.length / 4);
	});

	it("reclaims a small freelist silently", () => {
		const { db } = openFixture(200);
		const h = harness(db, 1);
		createFreelistReclaimer(db, h.options).kick();
		h.drain();
		expect(freelist(db)).toBe(0);
		expect(h.infos).toEqual([]);
	});

	it("leaves a database without incremental auto-vacuum alone", () => {
		const { db } = openFixture(1100, false);
		const before = freelist(db);
		expect(before).toBeGreaterThanOrEqual(1000);
		const h = harness(db, 1);
		createFreelistReclaimer(db, h.options).kick();
		expect(h.queue).toHaveLength(0);
		expect(freelist(db)).toBe(before);
		expect(h.infos).toEqual([]);
	});

	it("keeps WAL growth bounded while a one-shot drain of the same backlog does not", () => {
		const frameBytes = 4096 + 24;
		const bound = 1_500 * frameBytes;

		const oneShot = openFixture(2500);
		oneShot.db.run(`PRAGMA incremental_vacuum(${freelist(oneShot.db)})`);
		expect(walBytes(oneShot.path)).toBeGreaterThan(bound);

		const { db, path } = openFixture(2500);
		const h = harness(db, 1);
		createFreelistReclaimer(db, h.options).kick();
		let maxWal = 0;
		while (h.queue.length > 0) {
			h.drain(1);
			maxWal = Math.max(maxWal, walBytes(path));
		}
		expect(freelist(db)).toBe(0);
		expect(maxWal).toBeLessThanOrEqual(bound);
	});

	it("a failing pass logs one warning and leaves no timer behind", () => {
		const { db } = openFixture(1100);
		const h = harness(db, 1);
		const reclaimer = createFreelistReclaimer(db, h.options);
		reclaimer.kick();
		openDbs.splice(openDbs.indexOf(db), 1);
		db.close();
		h.queue.shift()?.fn();
		expect(h.warns).toHaveLength(1);
		expect(h.queue).toHaveLength(0);
		expect(reclaimer.running).toBe(false);
	});
});

describe("startPruningLoop freelist reclamation", () => {
	it("defers reclamation to a timer and stop clears it", () => {
		const { db } = openFixture(1100);
		const before = freelist(db);
		const h = harness(db, 1);
		const handle = startPruningLoop(db, 60_000, undefined, h.options);
		try {
			expect(freelist(db)).toBe(before);
			expect(h.queue).toHaveLength(1);
		} finally {
			handle.stop();
		}
		expect(h.queue).toHaveLength(0);
	});
});
