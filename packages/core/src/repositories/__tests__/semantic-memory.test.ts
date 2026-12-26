import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { SemanticMemory } from "@bound/shared";
import { createCoreTestDb } from "../../__tests__/test-database";
import { insertRow, softDelete } from "../../index";
import {
	countActiveMemory,
	countMemoryByKeyPrefix,
	countPinnedMemoryInNamespace,
	findActiveMemoryEntryByKey,
	findMemoryEntryByKeyIncludingDeleted,
	findMemoryValueByKey,
	findMemoryWriteTarget,
	listActiveMemoryByKeyPrefixInNamespace,
	listActiveMemoryIdsByKeyPrefix,
	listDetailMemoryAccessOrder,
	listMemoryDeltaKeysSince,
	listMemoryEntries,
	listMemoryValues,
} from "../semantic-memory";

const SITE_ID = "site-test";
const T0 = "2026-01-01T00:00:00.000Z";

function makeMemory(
	overrides: Partial<SemanticMemory> & Pick<SemanticMemory, "id" | "key" | "value">,
): SemanticMemory {
	return {
		source: null,
		created_at: T0,
		modified_at: T0,
		last_accessed_at: null,
		tier: "default",
		deleted: 0,
		...overrides,
	};
}

describe("semantic-memory repository finders", () => {
	let db: Database;

	beforeEach(() => {
		db = createCoreTestDb({ metrics: true });
	});

	afterEach(() => {
		db.close();
	});

	describe("findMemoryValueByKey (value projection, deleted=0)", () => {
		it("returns the value for a live key", () => {
			insertRow(
				db,
				"semantic_memory",
				makeMemory({ id: "m1", key: "k", value: "the-value" }),
				SITE_ID,
			);
			expect(findMemoryValueByKey(db, "k")).toEqual({ value: "the-value" });
		});

		it("returns null for a soft-deleted key", () => {
			insertRow(db, "semantic_memory", makeMemory({ id: "m1", key: "k", value: "v" }), SITE_ID);
			softDelete(db, "semantic_memory", "m1", SITE_ID);
			expect(findMemoryValueByKey(db, "k")).toBeNull();
		});

		it("returns null for an absent key", () => {
			expect(findMemoryValueByKey(db, "nope")).toBeNull();
		});
	});

	describe("findMemoryWriteTarget", () => {
		it("prefers a live row, then a forgotten one, then reports the key redacted", () => {
			const add = (id: string, value: string, deleted: number, agent_id: string | null = null) =>
				insertRow(
					db,
					"semantic_memory",
					makeMemory({ id, key: "k", value, deleted, agent_id }),
					SITE_ID,
				);
			const found = () => {
				const target = findMemoryWriteTarget(db, "k", null);
				return target.redacted ? "redacted" : target.row?.id;
			};
			add("a", "theirs", 0, "aux-1");
			expect(found()).toBeUndefined();
			add("b", "[redacted]", 1);
			expect(found()).toBe("redacted");
			add("c", "forgotten", 1);
			expect(found()).toBe("c");
			add("d", "live", 0);
			expect(found()).toBe("d");
			expect(findMemoryValueByKey(db, "k")).toEqual({ value: "live" });
			expect(findMemoryValueByKey(db, "k", "aux-1")).toEqual({ value: "theirs" });
		});

		it("returns the id for a live key", () => {
			insertRow(db, "semantic_memory", makeMemory({ id: "m1", key: "live", value: "v" }), SITE_ID);
			expect(findMemoryWriteTarget(db, "live", null)).toMatchObject({ row: { id: "m1" } });
		});

		it("returns null for an absent key", () => {
			expect(findMemoryWriteTarget(db, "nope", null)).toEqual({ redacted: false, row: null });
		});
	});

	describe("listMemoryValues (deleted=0)", () => {
		it("returns the values of all live entries and omits tombstones", () => {
			insertRow(db, "semantic_memory", makeMemory({ id: "m1", key: "a", value: "one" }), SITE_ID);
			insertRow(db, "semantic_memory", makeMemory({ id: "m2", key: "b", value: "two" }), SITE_ID);
			insertRow(db, "semantic_memory", makeMemory({ id: "m3", key: "c", value: "dead" }), SITE_ID);
			softDelete(db, "semantic_memory", "m3", SITE_ID);

			const values = listMemoryValues(db)
				.map((r) => r.value)
				.sort();
			expect(values).toEqual(["one", "two"]);
		});

		it("returns an empty array on an empty table", () => {
			expect(listMemoryValues(db)).toEqual([]);
		});
	});

	describe("countMemoryByKeyPrefix (COUNT aggregate, LIKE, deleted=0)", () => {
		it("counts only live entries matching the pattern", () => {
			insertRow(db, "semantic_memory", makeMemory({ id: "m1", key: "p.a", value: "v" }), SITE_ID);
			insertRow(db, "semantic_memory", makeMemory({ id: "m2", key: "p.b", value: "v" }), SITE_ID);
			insertRow(db, "semantic_memory", makeMemory({ id: "m3", key: "q.c", value: "v" }), SITE_ID);
			insertRow(
				db,
				"semantic_memory",
				makeMemory({ id: "m4", key: "p.dead", value: "v" }),
				SITE_ID,
			);
			softDelete(db, "semantic_memory", "m4", SITE_ID);

			expect(countMemoryByKeyPrefix(db, "p.%")).toBe(2);
		});

		it("returns 0 when nothing matches (zero-row aggregate)", () => {
			expect(countMemoryByKeyPrefix(db, "nothing%")).toBe(0);
		});
	});

	describe("countActiveMemory (COUNT aggregate, deleted=0)", () => {
		it("counts only live entries", () => {
			insertRow(db, "semantic_memory", makeMemory({ id: "m1", key: "a", value: "v" }), SITE_ID);
			insertRow(db, "semantic_memory", makeMemory({ id: "m2", key: "b", value: "v" }), SITE_ID);
			insertRow(db, "semantic_memory", makeMemory({ id: "m3", key: "c", value: "v" }), SITE_ID);
			softDelete(db, "semantic_memory", "m3", SITE_ID);

			expect(countActiveMemory(db)).toBe(2);
		});

		it("returns 0 on an empty table (zero-row aggregate)", () => {
			expect(countActiveMemory(db)).toBe(0);
		});
	});

	describe("listMemoryDeltaKeysSince (DISTINCT keys, modified_at > baseline, deleted=0, internal-excluded)", () => {
		it("returns keys strictly newer than the baseline, excluding _internal.% and tombstones", () => {
			// Older than baseline — excluded.
			insertRow(
				db,
				"semantic_memory",
				makeMemory({ id: "m1", key: "old", value: "v", modified_at: "2026-01-01T00:00:00.000Z" }),
				SITE_ID,
			);
			// Equal to baseline — excluded (strict >).
			insertRow(
				db,
				"semantic_memory",
				makeMemory({ id: "m2", key: "eq", value: "v", modified_at: "2026-03-01T00:00:00.000Z" }),
				SITE_ID,
			);
			// Newer — included.
			insertRow(
				db,
				"semantic_memory",
				makeMemory({ id: "m3", key: "new-a", value: "v", modified_at: "2026-04-01T00:00:00.000Z" }),
				SITE_ID,
			);
			// Newer but internal — excluded.
			insertRow(
				db,
				"semantic_memory",
				makeMemory({
					id: "m4",
					key: "_internal.x",
					value: "v",
					modified_at: "2026-04-01T00:00:00.000Z",
				}),
				SITE_ID,
			);
			// Newer but soft-deleted — excluded.
			insertRow(
				db,
				"semantic_memory",
				makeMemory({
					id: "m5",
					key: "new-dead",
					value: "v",
					modified_at: "2026-04-01T00:00:00.000Z",
				}),
				SITE_ID,
			);
			softDelete(db, "semantic_memory", "m5", SITE_ID);

			const keys = listMemoryDeltaKeysSince(db, "2026-03-01T00:00:00.000Z").map((r) => r.key);
			expect(keys).toEqual(["new-a"]);
		});

		it("returns an empty array when nothing is newer than the baseline", () => {
			insertRow(
				db,
				"semantic_memory",
				makeMemory({ id: "m1", key: "k", value: "v", modified_at: "2026-01-01T00:00:00.000Z" }),
				SITE_ID,
			);
			expect(listMemoryDeltaKeysSince(db, "2026-12-31T00:00:00.000Z")).toEqual([]);
		});
	});

	describe("listDetailMemoryAccessOrder (tier=detail, deleted=0, ORDER BY last_accessed_at DESC)", () => {
		it("orders detail entries by last_accessed_at DESC and omits non-detail/tombstones", () => {
			insertRow(
				db,
				"semantic_memory",
				makeMemory({
					id: "d-old",
					key: "old",
					value: "v",
					tier: "detail",
					last_accessed_at: "2026-01-01T00:00:00.000Z",
				}),
				SITE_ID,
			);
			insertRow(
				db,
				"semantic_memory",
				makeMemory({
					id: "d-new",
					key: "new",
					value: "v",
					tier: "detail",
					last_accessed_at: "2026-05-01T00:00:00.000Z",
				}),
				SITE_ID,
			);
			insertRow(
				db,
				"semantic_memory",
				makeMemory({
					id: "d-mid",
					key: "mid",
					value: "v",
					tier: "detail",
					last_accessed_at: "2026-03-01T00:00:00.000Z",
				}),
				SITE_ID,
			);
			// Non-detail tier — excluded.
			insertRow(
				db,
				"semantic_memory",
				makeMemory({
					id: "sum",
					key: "sum",
					value: "v",
					tier: "summary",
					last_accessed_at: "2026-06-01T00:00:00.000Z",
				}),
				SITE_ID,
			);
			// Detail but tombstoned — excluded.
			insertRow(
				db,
				"semantic_memory",
				makeMemory({
					id: "dead",
					key: "dead",
					value: "v",
					tier: "detail",
					last_accessed_at: "2026-07-01T00:00:00.000Z",
				}),
				SITE_ID,
			);
			softDelete(db, "semantic_memory", "dead", SITE_ID);

			const rows = listDetailMemoryAccessOrder(db);
			expect(rows.map((r) => r.id)).toEqual(["d-new", "d-mid", "d-old"]);
			expect(rows.map((r) => r.last_accessed_at)).toEqual([
				"2026-05-01T00:00:00.000Z",
				"2026-03-01T00:00:00.000Z",
				"2026-01-01T00:00:00.000Z",
			]);
		});

		it("returns an empty array when there are no live detail entries", () => {
			insertRow(
				db,
				"semantic_memory",
				makeMemory({ id: "s", key: "s", value: "v", tier: "summary" }),
				SITE_ID,
			);
			expect(listDetailMemoryAccessOrder(db)).toEqual([]);
		});
	});

	describe("listActiveMemoryIdsByKeyPrefix", () => {
		it("returns live entries matching a literal prefix up to limit", () => {
			insertRow(db, "semantic_memory", makeMemory({ id: "m1", key: "ns:a", value: "1" }), SITE_ID);
			insertRow(db, "semantic_memory", makeMemory({ id: "m2", key: "ns:b", value: "2" }), SITE_ID);
			insertRow(db, "semantic_memory", makeMemory({ id: "m3", key: "ns_x", value: "3" }), SITE_ID);
			insertRow(
				db,
				"semantic_memory",
				makeMemory({ id: "m4", key: "ns:dead", value: "4" }),
				SITE_ID,
			);
			softDelete(db, "semantic_memory", "m4", SITE_ID);

			expect(listActiveMemoryIdsByKeyPrefix(db, "", 10)).toEqual([]);
			const rows = listActiveMemoryIdsByKeyPrefix(db, "ns:", 10);
			expect(rows.map((r) => r.key).sort()).toEqual(["ns:a", "ns:b"]);
			expect(listActiveMemoryIdsByKeyPrefix(db, "ns:", 1)).toHaveLength(1);
		});
	});

	describe("operator curation finders (#469)", () => {
		it("lists, filters, and paginates memory entries by namespace, tier, prefix, and query", () => {
			insertRow(
				db,
				"semantic_memory",
				makeMemory({
					id: "m1",
					key: "app:alpha",
					value: "Needle in alpha",
					tier: "pinned",
					modified_at: "2026-02-01T00:00:00.000Z",
				}),
				SITE_ID,
			);
			insertRow(
				db,
				"semantic_memory",
				makeMemory({
					id: "m2",
					key: "app:beta",
					value: "Other body",
					tier: "summary",
					modified_at: "2026-03-01T00:00:00.000Z",
				}),
				SITE_ID,
			);
			insertRow(
				db,
				"semantic_memory",
				makeMemory({
					id: "m3",
					key: "app:aux",
					value: "Needle in aux",
					tier: "pinned",
					agent_id: "aux-1",
					modified_at: "2026-04-01T00:00:00.000Z",
				}),
				SITE_ID,
			);

			const mainAll = listMemoryEntries(db, { agentId: null, limit: 10, offset: 0 });
			expect(mainAll.total).toBe(2);
			expect(mainAll.rows.map((r) => r.key)).toEqual(["app:beta", "app:alpha"]);

			const filtered = listMemoryEntries(db, {
				agentId: null,
				tier: "pinned",
				prefix: "app:",
				query: "needle",
				limit: 10,
				offset: 0,
			});
			expect(filtered.total).toBe(1);
			expect(filtered.rows[0]?.key).toBe("app:alpha");

			const auxOnly = listMemoryEntries(db, { agentId: "aux-1", limit: 10, offset: 0 });
			expect(auxOnly.total).toBe(1);
			expect(auxOnly.rows[0]?.key).toBe("app:aux");
		});

		it("finds active and tombstoned entries by key and namespace", () => {
			insertRow(
				db,
				"semantic_memory",
				makeMemory({ id: "m1", key: "k", value: "live", agent_id: null }),
				SITE_ID,
			);
			insertRow(
				db,
				"semantic_memory",
				makeMemory({ id: "m2", key: "k", value: "aux", agent_id: "aux-1" }),
				SITE_ID,
			);
			softDelete(db, "semantic_memory", "m1", SITE_ID);

			expect(findActiveMemoryEntryByKey(db, "k", null)).toBeNull();
			expect(findMemoryEntryByKeyIncludingDeleted(db, "k", null)?.id).toBe("m1");
			expect(findActiveMemoryEntryByKey(db, "k", "aux-1")?.id).toBe("m2");
		});

		it("counts pinned entries in a namespace with optional excludeKeys", () => {
			insertRow(
				db,
				"semantic_memory",
				makeMemory({ id: "p1", key: "sys:pin", value: "v", tier: "pinned" }),
				SITE_ID,
			);
			insertRow(
				db,
				"semantic_memory",
				makeMemory({ id: "p2", key: "user:pin", value: "v", tier: "pinned" }),
				SITE_ID,
			);
			insertRow(
				db,
				"semantic_memory",
				makeMemory({ id: "p3", key: "aux:pin", value: "v", tier: "pinned", agent_id: "aux-1" }),
				SITE_ID,
			);

			expect(countPinnedMemoryInNamespace(db, null)).toBe(2);
			expect(countPinnedMemoryInNamespace(db, null, ["sys:pin"])).toBe(1);
			expect(countPinnedMemoryInNamespace(db, "aux-1")).toBe(1);
		});

		it("lists active memory by literal prefix within a namespace", () => {
			insertRow(
				db,
				"semantic_memory",
				makeMemory({ id: "m1", key: "pref:1", value: "v", tier: "detail" }),
				SITE_ID,
			);
			insertRow(
				db,
				"semantic_memory",
				makeMemory({ id: "m2", key: "pref:2", value: "v", tier: "default", agent_id: "aux-1" }),
				SITE_ID,
			);

			expect(listActiveMemoryByKeyPrefixInNamespace(db, "", null)).toEqual([]);
			expect(listActiveMemoryByKeyPrefixInNamespace(db, "pref:", null).map((r) => r.key)).toEqual([
				"pref:1",
			]);
			expect(
				listActiveMemoryByKeyPrefixInNamespace(db, "pref:", "aux-1").map((r) => r.key),
			).toEqual(["pref:2"]);
		});
	});
});
