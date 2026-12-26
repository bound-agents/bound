import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema, insertRow } from "@bound/core";
import { assembleContext, frozenClock } from "../context-assembly";
import { StableSubsectionCache } from "../stable-prefix/cache";
import { runStablePrefixDriftValidation } from "../validation/run-stable-prefix-drift-validation";

const SITE_ID = "cross-thread-placement-test";
const USER_ID = "cross-thread-placement-user";
const NOW = "2026-08-09T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);

function seedThread(
	db: Database,
	args: {
		id: string;
		title: string;
		interface?: string;
		summary: string | null;
		summaryThrough: string | null;
		lastMessageAt: string;
	},
): void {
	insertRow(
		db,
		"threads",
		{
			id: args.id,
			user_id: USER_ID,
			interface: args.interface ?? "web",
			host_origin: SITE_ID,
			color: 0,
			title: args.title,
			summary: args.summary,
			summary_through: args.summaryThrough,
			created_at: NOW,
			last_message_at: args.lastMessageAt,
			modified_at: NOW,
			deleted: 0,
		},
		SITE_ID,
	);
}

function seedMessage(db: Database, id: string, threadId: string): void {
	insertRow(
		db,
		"messages",
		{
			id,
			thread_id: threadId,
			role: "user",
			content: "seed message",
			host_origin: SITE_ID,
			created_at: NOW,
			deleted: 0,
		},
		SITE_ID,
	);
}

function seedBoundlessAttachment(db: Database, threadId: string): void {
	const hostSiteId = "boundless-host-site";
	insertRow(
		db,
		"hosts",
		{
			site_id: hostSiteId,
			host_name: "boundless-host",
			// Keep this session live regardless of the wall clock when the test runs.
			online_at: "2099-01-01T00:00:00.000Z",
			modified_at: "2099-01-01T00:00:00.000Z",
			deleted: 0,
		},
		SITE_ID,
	);
	insertRow(
		db,
		"client_sessions",
		{
			id: `session-${threadId}`,
			connection_id: `connection-${threadId}`,
			thread_id: threadId,
			site_id: hostSiteId,
			created_at: NOW,
			modified_at: NOW,
			deleted: 0,
		},
		SITE_ID,
	);
}

function developerTail(result: ReturnType<typeof assembleContext>): string {
	return result.messages
		.filter((message) => message.role === "developer")
		.map((message) => (typeof message.content === "string" ? message.content : ""))
		.join("\n");
}

describe("cross-thread summary context placement", () => {
	let db: Database;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		insertRow(
			db,
			"users",
			{
				id: USER_ID,
				display_name: "Cross-thread Placement User",
				first_seen_at: NOW,
				modified_at: NOW,
				deleted: 0,
			},
			SITE_ID,
		);
	});

	afterEach(() => {
		db.close();
	});

	it("places a new thread's seeded sibling summaries in the stable system channel", () => {
		const currentThreadId = "new-thread";
		const siblingSummary = "Scenario A sibling summary body";
		seedThread(db, {
			id: currentThreadId,
			title: "New Thread",
			summary: null,
			summaryThrough: null,
			lastMessageAt: "2026-08-09T11:59:00.000Z",
		});
		seedThread(db, {
			id: "sibling-thread-a",
			title: "Sibling A",
			interface: "boundless",
			summary: siblingSummary,
			summaryThrough: "2026-08-09T11:58:00.000Z",
			lastMessageAt: "2026-08-09T11:58:00.000Z",
		});
		seedMessage(db, "sibling-message-a", "sibling-thread-a");
		seedBoundlessAttachment(db, "sibling-thread-a");

		const result = assembleContext({
			db,
			threadId: currentThreadId,
			userId: USER_ID,
			clock: frozenClock(NOW_MS),
			// The production loop supplies this cache; Scenario A must not lose
			// its stable seed behind the thread-agnostic cache seam.
			stableSubsectionCache: new StableSubsectionCache(),
		});

		expect(result.systemPrompt).toContain(
			"## Cross-thread context — recent activity from other threads",
		);
		expect(result.systemPrompt).toContain('<thread-summary agent="you" title="Sibling A">');
		expect(result.systemPrompt).toContain(siblingSummary);
		expect(developerTail(result)).not.toContain(siblingSummary);
		// The sibling summary is stable, but its live boundless attachment remains
		// live-state metadata in the varying developer tail.
		expect(developerTail(result)).toContain('<session host="boundless-host" live="true"/>');
	});

	it("places idle-thread sibling-summary deltas in the varying developer tail", () => {
		const currentThreadId = "idle-thread";
		const siblingSummary = "Scenario B sibling summary body";
		seedThread(db, {
			id: currentThreadId,
			title: "Idle Thread",
			summary: "Existing compacted summary",
			summaryThrough: "2026-08-09T09:00:00.000Z",
			lastMessageAt: "2026-08-09T10:00:00.000Z",
		});
		seedThread(db, {
			id: "sibling-thread-b",
			title: "Sibling B",
			summary: siblingSummary,
			summaryThrough: "2026-08-09T11:00:00.000Z",
			lastMessageAt: "2026-08-09T11:00:00.000Z",
		});
		seedMessage(db, "sibling-message-b", "sibling-thread-b");

		const result = assembleContext({
			db,
			threadId: currentThreadId,
			userId: USER_ID,
			clock: frozenClock(NOW_MS),
		});

		expect(result.systemPrompt).not.toContain(siblingSummary);
		expect(developerTail(result)).toContain(
			"## Cross-thread context — recent activity from other threads",
		);
		expect(developerTail(result)).toContain('<thread-summary agent="you" title="Sibling B">');
		expect(developerTail(result)).toContain(siblingSummary);
	});
});

describe("Scenario A seed rides the per-thread stable cache", () => {
	const MIN = 60 * 1000;
	const iso = (ms: number) => new Date(ms).toISOString();
	const currentThreadId = "aux-like-thread";
	const siblingId = "sibling-parent";
	let db: Database;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		insertRow(
			db,
			"users",
			{
				id: USER_ID,
				display_name: "Cross-thread Placement User",
				first_seen_at: NOW,
				modified_at: NOW,
				deleted: 0,
			},
			SITE_ID,
		);
		// Never compacted (summary_through null) with an active sibling inside
		// 24h: the shape every cold-rebuilt aux thread has on every turn.
		seedThread(db, {
			id: currentThreadId,
			title: "aux: implementer",
			summary: null,
			summaryThrough: null,
			lastMessageAt: "2026-08-09T11:59:00.000Z",
		});
		seedThread(db, {
			id: siblingId,
			title: "Parent Thread",
			summary: "parent summary v1",
			summaryThrough: "2026-08-09T11:58:00.000Z",
			lastMessageAt: "2026-08-09T11:58:00.000Z",
		});
		seedMessage(db, "parent-message", siblingId);
	});

	afterEach(() => {
		db.close();
	});

	function assemble(atMs: number, cache?: StableSubsectionCache) {
		return assembleContext({
			db,
			threadId: currentThreadId,
			userId: USER_ID,
			clock: frozenClock(atMs),
			...(cache ? { stableSubsectionCache: cache } : {}),
		});
	}

	/** A sibling summary regenerates and a memory write lands mid-window. */
	function mutateStableSources(atMs: number): string {
		db.run("UPDATE threads SET summary = ?, summary_through = ?, modified_at = ? WHERE id = ?", [
			"parent summary v2",
			iso(atMs),
			iso(atMs),
			siblingId,
		]);
		const memId = "mid-window-pin";
		db.run(
			"INSERT INTO semantic_memory (id, key, value, tier, source, created_at, modified_at, last_accessed_at, deleted) VALUES (?, 'mid-window-pin', 'mid-window body', 'pinned', 'test', ?, ?, ?, 0)",
			[memId, iso(atMs), iso(atMs), iso(atMs)],
		);
		return memId;
	}

	it("a cache miss renders the same seeded bytes and fingerprint as an uncached assembly", () => {
		const uncached = assemble(NOW_MS);
		const cached = assemble(NOW_MS, new StableSubsectionCache());

		expect(uncached.systemPrompt).toContain("parent summary v1");
		expect(cached.systemPrompt).toBe(uncached.systemPrompt);
		expect(cached.debug.stableSubsectionHash).toBe(uncached.debug.stableSubsectionHash);
		expect(cached.debug.stablePrefixInputFingerprint).toBe(
			uncached.debug.stablePrefixInputFingerprint,
		);
		expect(cached.debug.stablePrefixRenderedAt).toBe(NOW);
	});

	it("turn 2+ hits the cache and stays byte-identical while memory and sibling summaries mutate", () => {
		const cache = new StableSubsectionCache();
		const turn1 = assemble(NOW_MS, cache);
		mutateStableSources(NOW_MS + 5 * MIN);

		// Without the cache the mutation would re-render the stable prefix.
		const uncached = assemble(NOW_MS + 10 * MIN);
		expect(uncached.systemPrompt).toContain("parent summary v2");
		expect(uncached.debug.stableSubsectionHash).not.toBe(turn1.debug.stableSubsectionHash);

		for (const atMs of [NOW_MS + 10 * MIN, NOW_MS + 30 * MIN, NOW_MS + 59 * MIN]) {
			const turn = assemble(atMs, cache);
			expect(turn.systemPrompt).toBe(turn1.systemPrompt);
			expect(turn.systemPrompt).toContain("parent summary v1");
			expect(turn.systemPrompt).not.toContain("parent summary v2");
			expect(turn.systemPrompt).not.toContain("mid-window body");
			expect(turn.debug.stableSubsectionHash).toBe(turn1.debug.stableSubsectionHash);
			expect(turn.debug.stablePrefixInputFingerprint).toBe(
				turn1.debug.stablePrefixInputFingerprint,
			);
			expect(turn.debug.stablePrefixRenderedAt).toBe(NOW);
			// The frozen seed is not duplicated into the varying tail.
			expect(developerTail(turn)).not.toContain("parent summary");
		}

		// Past the 1h TTL the prefix re-renders from current state.
		const afterTtl = assemble(NOW_MS + 61 * MIN, cache);
		expect(afterTtl.systemPrompt).toContain("parent summary v2");
		expect(afterTtl.systemPrompt).toContain("mid-window body");
		expect(afterTtl.debug.stablePrefixRenderedAt).toBe(iso(NOW_MS + 61 * MIN));
		expect(afterTtl.debug.stablePrefixInputFingerprint).toBe(
			assemble(NOW_MS + 61 * MIN).debug.stablePrefixInputFingerprint,
		);
	});

	it("first compaction (Scenario A -> B) drops the frozen seed instead of serving it", () => {
		const cache = new StableSubsectionCache();
		const turn1 = assemble(NOW_MS, cache);
		expect(turn1.systemPrompt).toContain("parent summary v1");

		db.run("UPDATE threads SET summary = ?, summary_through = ? WHERE id = ?", [
			"own compacted summary",
			iso(NOW_MS + 5 * MIN),
			currentThreadId,
		]);
		const compacted = assemble(NOW_MS + 10 * MIN, cache);

		expect(compacted.systemPrompt).not.toContain("parent summary v1");
		expect(compacted.debug.stablePrefixRenderedAt).toBe(iso(NOW_MS + 10 * MIN));
		expect(compacted.debug.stablePrefixInputFingerprint).toBe(
			assemble(NOW_MS + 10 * MIN).debug.stablePrefixInputFingerprint,
		);
	});

	it("the drift detector sees an honest hit sequence: no leak, one covered post-TTL shift", () => {
		const cache = new StableSubsectionCache();
		const logChange = (table: string, atMs: number, rowId: string) =>
			db.run(
				"INSERT INTO change_log (hlc, table_name, row_id, site_id, timestamp, row_data) VALUES (?, ?, ?, 'h', ?, '{}')",
				[`${iso(atMs)}-${table}-${rowId}`, table, rowId, iso(atMs)],
			);
		// Retained history before the window: nothing inside it was pruned.
		logChange("messages", NOW_MS - MIN, "seed-history");

		const turnTimes = [NOW_MS, NOW_MS + 10 * MIN, NOW_MS + 30 * MIN, NOW_MS + 75 * MIN];
		const debugs: ReturnType<typeof assemble>["debug"][] = [];
		for (const [i, atMs] of turnTimes.entries()) {
			if (i === 1) {
				const memId = mutateStableSources(NOW_MS + 5 * MIN);
				logChange("semantic_memory", NOW_MS + 5 * MIN, memId);
			}
			debugs.push(assemble(atMs, cache).debug);
		}
		expect(new Set(debugs.slice(0, 3).map((d) => d.stablePrefixInputFingerprint)).size).toBe(1);
		expect(debugs[3]?.stablePrefixInputFingerprint).not.toBe(
			debugs[0]?.stablePrefixInputFingerprint,
		);

		const turnThread = "drift-scenario-a";
		for (const [i, debug] of debugs.entries()) {
			const atIso = iso(turnTimes[i] ?? NOW_MS);
			db.run(
				"INSERT INTO turns (id, thread_id, model_id, tokens_in, tokens_out, created_at, modified_at, host_origin, deleted, context_debug) VALUES (?, ?, 'm', 0, 0, ?, ?, 'h', 0, ?)",
				[
					`${turnThread}-${i}`,
					turnThread,
					atIso,
					atIso,
					JSON.stringify({ ...debug, cachePath: "cold" }),
				],
			);
		}
		const report = runStablePrefixDriftValidation(db, "h", NOW_MS + 80 * MIN);
		expect(report.leaks.filter((l) => l.thread_id === turnThread)).toEqual([]);
		expect(report.unknownCount).toBe(0);
	});
});
