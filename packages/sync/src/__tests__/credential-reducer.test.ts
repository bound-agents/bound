/**
 * R-CS27: the credentials reducer orders on (generation, modified_at, updated_by)
 * across change_log replay, snapshot apply, and consistency backfill decisions.
 */
import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema, getBackfillableEntriesSorted, mergeDiffEntries } from "@bound/core";
import type { ChangeLogEntry } from "@bound/shared";
import { applySnapshotRows, clearColumnCache, replayEvents } from "../reducers.js";

let db: Database;
beforeEach(() => {
	clearColumnCache();
	db = new Database(":memory:");
	applySchema(db);
});

function row(
	generation: number,
	modified_at: string,
	updated_by = "site-a",
	extra: Record<string, unknown> = {},
) {
	return {
		id: "mcp:x:oauth",
		kind: "oauth_bundle",
		scope_type: "mcp",
		scope_id: "x",
		ciphertext: `ct-${generation}-${updated_by}`,
		nonce: "n",
		key_id: `vk_${"a".repeat(32)}`,
		generation,
		updated_by,
		refresh_owner: "site-a",
		expires_at: null,
		status: "active",
		last_refreshed_at: null,
		last_error: null,
		created_at: "2026-12-01T00:00:00.000Z",
		modified_at,
		deleted: 0,
		...extra,
	};
}

let hlcSeq = 0;
function event(data: Record<string, unknown>): ChangeLogEntry {
	hlcSeq++;
	return {
		hlc: `2026-12-07T00:00:00.000Z_${String(hlcSeq).padStart(4, "0")}_remote`,
		table_name: "credentials",
		row_id: String(data.id),
		site_id: "remote",
		timestamp: "2026-12-07T00:00:00.000Z",
		row_data: JSON.stringify(data),
	} as ChangeLogEntry;
}

function local() {
	return db
		.query("SELECT generation, ciphertext, updated_by FROM credentials WHERE id = 'mcp:x:oauth'")
		.get() as {
		generation: number;
		ciphertext: string;
		updated_by: string;
	};
}

describe("credential-generation reducer — change_log replay", () => {
	it("higher generation wins even with an older modified_at", () => {
		replayEvents(db, [event(row(2, "2026-12-05T00:00:00.000Z"))]);
		const r = replayEvents(db, [event(row(3, "2020-01-01T00:00:00.000Z"))]);
		expect(r.applied).toBe(1);
		expect(local().generation).toBe(3);
	});

	it("lower generation is discarded even with a newer modified_at", () => {
		replayEvents(db, [event(row(3, "2026-12-05T00:00:00.000Z"))]);
		const r = replayEvents(db, [event(row(2, "2099-01-01T00:00:00.000Z"))]);
		expect(r.applied).toBe(0);
		expect(local().generation).toBe(3);
	});

	it("equal generation ties break on modified_at then updated_by; identical is a no-op", () => {
		replayEvents(db, [event(row(2, "2026-12-05T00:00:00.000Z", "site-b"))]);
		expect(replayEvents(db, [event(row(2, "2026-12-05T00:00:00.000Z", "site-a"))]).applied).toBe(0);
		expect(replayEvents(db, [event(row(2, "2026-12-05T00:00:00.000Z", "site-c"))]).applied).toBe(1);
		expect(local().updated_by).toBe("site-c");
		expect(replayEvents(db, [event(row(2, "2026-12-05T00:00:00.000Z", "site-c"))]).applied).toBe(0);
		expect(replayEvents(db, [event(row(2, "2026-12-06T00:00:00.000Z", "site-a"))]).applied).toBe(1);
	});

	it("a tombstone at generation + 1 supersedes, and the re-created row at + 2 wins", () => {
		replayEvents(db, [event(row(1, "2026-12-01T00:00:00.000Z"))]);
		replayEvents(db, [
			event(
				row(2, "2026-12-01T00:00:00.000Z", "site-a", {
					deleted: 1,
					ciphertext: "",
					nonce: "",
					key_id: "",
				}),
			),
		]);
		expect(replayEvents(db, [event(row(1, "2026-12-09T00:00:00.000Z"))]).applied).toBe(0);
		expect(replayEvents(db, [event(row(3, "2026-12-01T00:00:00.000Z"))]).applied).toBe(1);
		expect(local().generation).toBe(3);
	});

	it("rejects rows missing ordering columns", () => {
		const bad = row(1, "2026-12-01T00:00:00.000Z") as Record<string, unknown>;
		delete bad.generation;
		expect(replayEvents(db, [event(bad)]).applied).toBe(0);
	});
});

describe("credential-generation reducer — snapshot / row-pull apply", () => {
	it("applies newer generations and never regresses to older ones", () => {
		expect(applySnapshotRows(db, "credentials", [row(4, "2026-12-01T00:00:00.000Z")])).toBe(1);
		expect(applySnapshotRows(db, "credentials", [row(3, "2099-01-01T00:00:00.000Z")])).toBe(0);
		expect(applySnapshotRows(db, "credentials", [row(4, "2026-12-01T00:00:00.000Z")])).toBe(0);
		expect(local().generation).toBe(4);
		expect(applySnapshotRows(db, "credentials", [row(5, "2000-01-01T00:00:00.000Z")])).toBe(1);
		expect(local().generation).toBe(5);
	});
});

describe("credential-generation consistency ordering (backfill)", () => {
	it("advertises a generation-first ordering key so the diff pushes the higher generation", () => {
		const remoteDb = new Database(":memory:");
		applySchema(remoteDb);
		// Local holds gen 5 with an OLDER modified_at; remote holds gen 4 newer.
		applySnapshotRows(db, "credentials", [row(5, "2026-12-01T00:00:00.000Z")]);
		applySnapshotRows(remoteDb, "credentials", [row(4, "2026-12-09T00:00:00.000Z")]);
		const localEntries = getBackfillableEntriesSorted(db, "credentials");
		const remoteEntries = getBackfillableEntriesSorted(remoteDb, "credentials");
		expect(localEntries[0].modified_at?.startsWith("00000000000000000005|")).toBe(true);
		const diff = mergeDiffEntries(localEntries, remoteEntries);
		expect(diff.localNewerMismatch).toEqual(["mcp:x:oauth"]);
		const reverse = mergeDiffEntries(remoteEntries, localEntries);
		expect(reverse.remoteNewerMismatch).toEqual(["mcp:x:oauth"]);
		remoteDb.close();
	});
});
