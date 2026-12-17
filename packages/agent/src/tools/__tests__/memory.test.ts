import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import type { TypedEventEmitter } from "@bound/shared";
import { BOUND_NAMESPACE, deterministicUUID } from "@bound/shared";
import type { ToolContext } from "../../types";
import { createMemoryTool } from "../memory";

function createTestDb(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	return db;
}

function getExecute(tool: ReturnType<typeof createMemoryTool>) {
	const execute = tool.execute;
	if (!execute) throw new Error("Tool execute is required");
	return execute;
}

describe("memory tool", () => {
	let db: Database;
	let ctx: ToolContext;
	const siteId = deterministicUUID(BOUND_NAMESPACE, "test-site");
	const testLogger = {
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
	};
	const testEventBus = new (require("@bound/shared").TypedEventEmitter)() as TypedEventEmitter;

	beforeEach(() => {
		db = createTestDb();
		ctx = {
			db,
			siteId,
			eventBus: testEventBus,
			logger: testLogger,
			threadId: "test-thread",
			taskId: "test-task",
		};
	});

	afterEach(() => {
		try {
			db.close();
		} catch {
			// ignore
		}
	});

	it("advertises the bundled memory skill and explains what pinning changes", () => {
		const description = createMemoryTool(ctx).toolDefinition.function.description ?? "";
		expect(description).toContain("Activate `bound-memory`");
		expect(description).toContain("prompt space on every turn");
		expect(description).toContain("not authority");
	});

	describe("store action", () => {
		it("should persist a memory entry with key and value", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "store",
				key: "test_key",
				value: "test_value",
			});

			expect(result).toContain("Memory saved");

			// Verify in database
			const row = db
				.prepare("SELECT key, value, tier, deleted FROM semantic_memory WHERE key = ?")
				.get("test_key") as { key: string; value: string; tier: string; deleted: number } | null;

			expect(row).not.toBeNull();
			expect(row?.key).toBe("test_key");
			expect(row?.value).toBe("test_value");
			expect(row?.tier).toBe("default");
			expect(row?.deleted).toBe(0);
		});

		it("should honor explicit tier='pinned' on store", async () => {
			const tool = createMemoryTool(ctx);
			await getExecute(tool)({
				action: "store",
				key: "important_rule",
				value: "critical info",
				tier: "pinned",
			});

			const row = db
				.prepare("SELECT tier FROM semantic_memory WHERE key = ?")
				.get("important_rule") as { tier: string } | null;

			expect(row?.tier).toBe("pinned");
		});

		it("should NOT auto-pin a key just because it starts with a legacy prefix", async () => {
			const tool = createMemoryTool(ctx);
			await getExecute(tool)({
				action: "store",
				key: "_standing:legacy_name",
				value: "legacy-named entry without explicit tier",
			});

			const row = db
				.prepare("SELECT tier FROM semantic_memory WHERE key = ?")
				.get("_standing:legacy_name") as { tier: string } | null;

			// Tier-from-prefix inference was removed: the prefix is just a name now.
			expect(row?.tier).toBe("default");
		});

		it("should allow explicit tier override", async () => {
			const tool = createMemoryTool(ctx);
			await getExecute(tool)({
				action: "store",
				key: "detail_mem",
				value: "detailed info",
				tier: "detail",
			});

			const row = db
				.prepare("SELECT tier FROM semantic_memory WHERE key = ?")
				.get("detail_mem") as { tier: string } | null;

			expect(row?.tier).toBe("detail");
		});

		it("should error when key is missing", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "store",
				value: "test_value",
			});

			expect(result).toContain("Error");
			expect(result).toContain("key");
		});

		it("should error when value is missing", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "store",
				key: "test_key",
			});

			expect(result).toContain("Error");
		});
	});

	describe("search action", () => {
		beforeEach(async () => {
			const tool = createMemoryTool(ctx);
			await getExecute(tool)({
				action: "store",
				key: "search_test",
				value: "this is searchable content",
			});
			await getExecute(tool)({
				action: "store",
				key: "another_key",
				value: "different content here",
			});
		});

		it("should find memory by keyword search", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "search",
				key: "searchable",
			});

			expect(result).toContain("Found");
			expect(result).toContain("search_test");
		});

		it("should return no results for missing keywords", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "search",
				key: "nonexistent_keyword",
			});

			expect(result).toContain("No memories matched");
		});

		it("should report a malformed FTS5 query as an error, not as no matches", async () => {
			const tool = createMemoryTool(ctx);
			// An explicit-operator query passes through unquoted; a dangling
			// operator is an FTS5 syntax error.
			const result = await getExecute(tool)({ action: "search", key: "python AND" });

			expect(result).toStartWith("Error:");
			expect(result).toContain("memory search failed");
			expect(result).not.toContain("No memories matched");
		});

		it("should report a DB failure during search as an error", async () => {
			const tool = createMemoryTool(ctx);
			const original = ctx.db.prepare.bind(ctx.db);
			const db = ctx.db as unknown as { prepare: (sql: string) => unknown };
			db.prepare = (sql: string) => {
				if (sql.includes("semantic_memory_fts MATCH"))
					throw new Error("database disk image is malformed");
				return original(sql);
			};
			try {
				const result = await getExecute(tool)({ action: "search", key: "python" });
				expect(result).toStartWith("Error:");
				expect(result).toContain("database disk image is malformed");
				expect(result).not.toContain("No memories matched");
			} finally {
				db.prepare = original;
			}
		});

		it("should stamp each result with its modification date", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "search",
				key: "searchable",
			});

			expect(result).toContain("search_test");
			expect(result).toMatch(/\d{4}-\d{2}-\d{2}/);
		});

		it("should error when query is missing", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "search",
			});

			expect(result).toContain("Error");
		});
	});

	describe("connect action", () => {
		beforeEach(async () => {
			const tool = createMemoryTool(ctx);
			await getExecute(tool)({
				action: "store",
				key: "source_mem",
				value: "source content",
			});
			await getExecute(tool)({
				action: "store",
				key: "target_mem",
				value: "target content",
			});
		});

		it("should create an edge between two memories", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "connect",
				source_key: "source_mem",
				target_key: "target_mem",
				relation: "related_to",
			});

			expect(result).toContain("Edge created");

			const edge = db
				.prepare(
					"SELECT source_key, target_key, relation, deleted FROM memory_edges WHERE source_key = ? AND target_key = ? AND deleted = 0",
				)
				.get("source_mem", "target_mem") as {
				source_key: string;
				target_key: string;
				relation: string;
				deleted: number;
			} | null;

			expect(edge).not.toBeNull();
			expect(edge?.relation).toBe("related_to");
		});

		it("should error when source or target missing", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "connect",
				source_key: "source_mem",
				relation: "related_to",
			});

			expect(result).toContain("Error");
		});

		it("should error when source memory does not exist", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "connect",
				source_key: "nonexistent_source",
				target_key: "target_mem",
				relation: "related_to",
			});

			expect(result).toContain("Error");
			expect(result).toContain("source memory not found");
		});

		it("should error when target memory does not exist", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "connect",
				source_key: "source_mem",
				target_key: "nonexistent_target",
				relation: "related_to",
			});

			expect(result).toContain("Error");
			expect(result).toContain("target memory not found");
		});
	});

	describe("disconnect action", () => {
		beforeEach(async () => {
			const tool = createMemoryTool(ctx);
			await getExecute(tool)({
				action: "store",
				key: "mem1",
				value: "content1",
			});
			await getExecute(tool)({
				action: "store",
				key: "mem2",
				value: "content2",
			});
			await getExecute(tool)({
				action: "connect",
				source_key: "mem1",
				target_key: "mem2",
				relation: "related_to",
			});
		});

		it("should remove edge between two memories", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "disconnect",
				source_key: "mem1",
				target_key: "mem2",
			});

			expect(result).toContain("Removed");

			const edge = db
				.prepare("SELECT deleted FROM memory_edges WHERE source_key = ? AND target_key = ?")
				.get("mem1", "mem2") as { deleted: number } | null;

			expect(edge?.deleted).toBe(1);
		});

		it("should error when no edge exists", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "disconnect",
				source_key: "mem1",
				target_key: "nonexistent",
			});

			expect(result).toContain("Error");
			expect(result).toContain("no edges found");
		});
	});

	describe("forget action", () => {
		beforeEach(async () => {
			const tool = createMemoryTool(ctx);
			await getExecute(tool)({
				action: "store",
				key: "forget_test",
				value: "content to forget",
			});
			await getExecute(tool)({
				action: "store",
				key: "keep_this",
				value: "keep it",
			});
		});

		it("should soft-delete a memory by exact key", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "forget",
				key: "forget_test",
			});

			expect(result).toContain("Memory deleted");

			const row = db
				.prepare("SELECT deleted FROM semantic_memory WHERE key = ?")
				.get("forget_test") as { deleted: number } | null;

			expect(row?.deleted).toBe(1);
		});

		it("should error when key does not exist", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "forget",
				key: "nonexistent",
			});

			expect(result).toContain("Error");
			expect(result).toContain("Memory not found");
		});

		it("should cascade delete edges when forgetting a memory", async () => {
			const tool = createMemoryTool(ctx);
			await getExecute(tool)({
				action: "store",
				key: "mem_with_edges",
				value: "has edges",
			});
			await getExecute(tool)({
				action: "connect",
				source_key: "mem_with_edges",
				target_key: "keep_this",
				relation: "related_to",
			});

			const result = await getExecute(tool)({
				action: "forget",
				key: "mem_with_edges",
			});

			expect(result).toContain("edge(s) also removed");

			const edges = db
				.prepare("SELECT COUNT(*) as cnt FROM memory_edges WHERE deleted = 0 AND source_key = ?")
				.get("mem_with_edges") as { cnt: number };

			expect(edges.cnt).toBe(0);
		});
	});

	describe("traverse action", () => {
		beforeEach(async () => {
			const tool = createMemoryTool(ctx);
			await getExecute(tool)({
				action: "store",
				key: "start",
				value: "starting point",
			});
			await getExecute(tool)({
				action: "store",
				key: "level1",
				value: "level 1 content",
			});
			await getExecute(tool)({
				action: "store",
				key: "level2",
				value: "level 2 content",
			});
			await getExecute(tool)({
				action: "connect",
				source_key: "start",
				target_key: "level1",
				relation: "related_to",
			});
			await getExecute(tool)({
				action: "connect",
				source_key: "level1",
				target_key: "level2",
				relation: "related_to",
			});
		});

		it("should traverse graph from starting memory", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "traverse",
				key: "start",
				depth: 2,
			});

			expect(result).toContain("Graph traversal");
			expect(result).toContain("start");
		});

		it("should stamp each traversed entry with its modification date", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "traverse",
				key: "start",
				depth: 2,
			});

			expect(result).toContain("level1");
			expect(result).toMatch(/\d{4}-\d{2}-\d{2}/);
		});

		it("should error when key is missing", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "traverse",
			});

			expect(result).toContain("Error");
		});
	});

	describe("neighbors action", () => {
		beforeEach(async () => {
			const tool = createMemoryTool(ctx);
			await getExecute(tool)({
				action: "store",
				key: "center",
				value: "central node",
			});
			await getExecute(tool)({
				action: "store",
				key: "neighbor1",
				value: "neighbor 1",
			});
			await getExecute(tool)({
				action: "store",
				key: "neighbor2",
				value: "neighbor 2",
			});
			await getExecute(tool)({
				action: "connect",
				source_key: "center",
				target_key: "neighbor1",
				relation: "related_to",
			});
			await getExecute(tool)({
				action: "connect",
				source_key: "neighbor2",
				target_key: "center",
				relation: "related_to",
			});
		});

		it("should list neighbors of a memory", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "neighbors",
				key: "center",
			});

			expect(result).toContain("Neighbors of");
			expect(result).toContain("center");
		});

		it("should stamp each neighbor with its modification date", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "neighbors",
				key: "center",
			});

			expect(result).toContain("neighbor1");
			expect(result).toMatch(/\d{4}-\d{2}-\d{2}/);
		});

		it("should error when key is missing", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "neighbors",
			});

			expect(result).toContain("Error");
		});
	});

	describe("invalid action", () => {
		it("should error on invalid action", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "invalid_action",
			});

			expect(result).toContain("Error");
			expect(result).toContain("Invalid option");
			expect(result).toContain("store");
			expect(result).toContain("forget");
			expect(result).toContain("search");
			expect(result).toContain("connect");
			expect(result).toContain("disconnect");
			expect(result).toContain("traverse");
			expect(result).toContain("neighbors");
		});

		it("should error when action is missing", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({});

			expect(result).toContain("Error");
		});
	});

	describe("edge tier promotion", () => {
		it("should promote target from default to detail tier when creating summarizes edge", async () => {
			const tool = createMemoryTool(ctx);

			// Store summary and default-tier entry
			await getExecute(tool)({
				action: "store",
				key: "summary_mem",
				value: "summary content",
				tier: "summary",
			});
			await getExecute(tool)({
				action: "store",
				key: "default_detail",
				value: "detail to summarize",
				tier: "default",
			});

			// Verify target starts as default
			let row = db
				.prepare("SELECT tier FROM semantic_memory WHERE key = ?")
				.get("default_detail") as { tier: string } | null;
			expect(row?.tier).toBe("default");

			// Create summarizes edge
			const result = await getExecute(tool)({
				action: "connect",
				source_key: "summary_mem",
				target_key: "default_detail",
				relation: "summarizes",
			});

			expect(result).toContain("Edge created");

			// Verify target promoted to detail
			row = db.prepare("SELECT tier FROM semantic_memory WHERE key = ?").get("default_detail") as {
				tier: string;
			} | null;
			expect(row?.tier).toBe("detail");
		});

		it("should not demote pinned target when creating summarizes edge", async () => {
			const tool = createMemoryTool(ctx);

			await getExecute(tool)({
				action: "store",
				key: "important_rule",
				value: "pinned content",
				tier: "pinned",
			});
			await getExecute(tool)({
				action: "store",
				key: "summary_source",
				value: "summary",
				tier: "summary",
			});

			// Verify target is pinned
			let row = db
				.prepare("SELECT tier FROM semantic_memory WHERE key = ?")
				.get("important_rule") as { tier: string } | null;
			expect(row?.tier).toBe("pinned");

			// Create summarizes edge
			await getExecute(tool)({
				action: "connect",
				source_key: "summary_source",
				target_key: "important_rule",
				relation: "summarizes",
			});

			// Verify target remains pinned
			row = db.prepare("SELECT tier FROM semantic_memory WHERE key = ?").get("important_rule") as {
				tier: string;
			} | null;
			expect(row?.tier).toBe("pinned");
		});
	});

	describe("forget cascade with tier promotion", () => {
		it("should promote detail children back to default when forgetting summary parent", async () => {
			const tool = createMemoryTool(ctx);

			// Store summary and detail entries
			await getExecute(tool)({
				action: "store",
				key: "summary_node",
				value: "summary",
				tier: "summary",
			});
			await getExecute(tool)({
				action: "store",
				key: "detail_node1",
				value: "detail 1",
				tier: "default",
			});
			await getExecute(tool)({
				action: "store",
				key: "detail_node2",
				value: "detail 2",
				tier: "default",
			});

			// Create summarizes edges to promote them to detail
			await getExecute(tool)({
				action: "connect",
				source_key: "summary_node",
				target_key: "detail_node1",
				relation: "summarizes",
			});
			await getExecute(tool)({
				action: "connect",
				source_key: "summary_node",
				target_key: "detail_node2",
				relation: "summarizes",
			});

			// Verify both are now detail tier
			let row1 = db
				.prepare("SELECT tier FROM semantic_memory WHERE key = ?")
				.get("detail_node1") as { tier: string } | null;
			let row2 = db
				.prepare("SELECT tier FROM semantic_memory WHERE key = ?")
				.get("detail_node2") as { tier: string } | null;
			expect(row1?.tier).toBe("detail");
			expect(row2?.tier).toBe("detail");

			// Forget the summary parent
			const result = await getExecute(tool)({
				action: "forget",
				key: "summary_node",
			});

			expect(result).toContain("Memory deleted");

			// Verify children are promoted back to default
			row1 = db
				.prepare("SELECT tier FROM semantic_memory WHERE key = ? AND deleted = 0")
				.get("detail_node1") as { tier: string } | null;
			row2 = db
				.prepare("SELECT tier FROM semantic_memory WHERE key = ? AND deleted = 0")
				.get("detail_node2") as { tier: string } | null;
			expect(row1?.tier).toBe("default");
			expect(row2?.tier).toBe("default");
		});

		it("should not demote non-detail children when forgetting summary", async () => {
			const tool = createMemoryTool(ctx);

			// Store summary and a pinned child
			await getExecute(tool)({
				action: "store",
				key: "summary_with_pinned",
				value: "summary",
				tier: "summary",
			});
			await getExecute(tool)({
				action: "store",
				key: "policy_rule",
				value: "policy",
				tier: "pinned",
			});

			// Create summarizes edge
			await getExecute(tool)({
				action: "connect",
				source_key: "summary_with_pinned",
				target_key: "policy_rule",
				relation: "summarizes",
			});

			// Verify child remains pinned
			let row = db.prepare("SELECT tier FROM semantic_memory WHERE key = ?").get("policy_rule") as {
				tier: string;
			} | null;
			expect(row?.tier).toBe("pinned");

			// Forget summary
			await getExecute(tool)({
				action: "forget",
				key: "summary_with_pinned",
			});

			// Verify pinned child remains pinned
			row = db
				.prepare("SELECT tier FROM semantic_memory WHERE key = ? AND deleted = 0")
				.get("policy_rule") as { tier: string } | null;
			expect(row?.tier).toBe("pinned");
		});
	});

	describe("disconnect orphan promotion", () => {
		it("should demote target from detail to default when removing last summarizes edge", async () => {
			const tool = createMemoryTool(ctx);

			// Store summary and detail entry
			await getExecute(tool)({
				action: "store",
				key: "only_summary",
				value: "summary",
				tier: "summary",
			});
			await getExecute(tool)({
				action: "store",
				key: "orphan_detail",
				value: "will be orphaned",
				tier: "default",
			});

			// Create summarizes edge (promotes to detail)
			await getExecute(tool)({
				action: "connect",
				source_key: "only_summary",
				target_key: "orphan_detail",
				relation: "summarizes",
			});

			// Verify target is detail
			let row = db
				.prepare("SELECT tier FROM semantic_memory WHERE key = ?")
				.get("orphan_detail") as { tier: string } | null;
			expect(row?.tier).toBe("detail");

			// Disconnect the edge
			const result = await getExecute(tool)({
				action: "disconnect",
				source_key: "only_summary",
				target_key: "orphan_detail",
				relation: "summarizes",
			});

			expect(result).toContain("Removed");

			// Verify target demoted back to default
			row = db.prepare("SELECT tier FROM semantic_memory WHERE key = ?").get("orphan_detail") as {
				tier: string;
			} | null;
			expect(row?.tier).toBe("default");
		});

		it("should keep target as detail when other summarizes edges remain", async () => {
			const tool = createMemoryTool(ctx);

			// Store two summaries and one detail entry
			await getExecute(tool)({
				action: "store",
				key: "summary1",
				value: "first summary",
				tier: "summary",
			});
			await getExecute(tool)({
				action: "store",
				key: "summary2",
				value: "second summary",
				tier: "summary",
			});
			await getExecute(tool)({
				action: "store",
				key: "shared_detail",
				value: "shared detail",
				tier: "default",
			});

			// Create two summarizes edges to same target
			await getExecute(tool)({
				action: "connect",
				source_key: "summary1",
				target_key: "shared_detail",
				relation: "summarizes",
			});
			await getExecute(tool)({
				action: "connect",
				source_key: "summary2",
				target_key: "shared_detail",
				relation: "summarizes",
			});

			// Verify target is detail
			let row = db
				.prepare("SELECT tier FROM semantic_memory WHERE key = ?")
				.get("shared_detail") as { tier: string } | null;
			expect(row?.tier).toBe("detail");

			// Disconnect first edge
			await getExecute(tool)({
				action: "disconnect",
				source_key: "summary1",
				target_key: "shared_detail",
				relation: "summarizes",
			});

			// Verify target still detail (second edge remains)
			row = db.prepare("SELECT tier FROM semantic_memory WHERE key = ?").get("shared_detail") as {
				tier: string;
			} | null;
			expect(row?.tier).toBe("detail");
		});
	});

	describe("FTS5-based search", () => {
		beforeEach(async () => {
			const tool = createMemoryTool(ctx);
			await getExecute(tool)({
				action: "store",
				key: "both_keywords",
				value: "python javascript programming languages",
			});
			await getExecute(tool)({
				action: "store",
				key: "one_keyword",
				value: "only python is here",
			});
			await getExecute(tool)({
				action: "store",
				key: "neither",
				value: "completely different content about cats",
			});
			await getExecute(tool)({
				action: "store",
				key: "javascript_focus",
				value: "javascript is the best web language",
			});
		});

		it("should match entries containing query keywords", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "search",
				key: "python javascript",
			});

			expect(result).toContain("Found");
			expect(result).toContain("both_keywords");
			expect(result).toContain("one_keyword");
			expect(result).toContain("javascript_focus");
		});

		it("should handle stop-word-only queries gracefully (no crash)", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "search",
				key: "is the a",
			});

			// FTS5 does NOT have a built-in stop word list — it indexes all tokens.
			// Unlike the old LIKE approach which refused to search ("No searchable keywords found"),
			// FTS5 actually processes the query and returns matches (or no-match).
			// Either outcome is valid; the important thing is no crash/error.
			expect(typeof result).toBe("string");
			expect(result).not.toContain("Error");
		});

		it("should apply case-insensitive matching", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "search",
				key: "PYTHON JAVASCRIPT",
			});

			expect(result).toContain("Found");
			expect(result).toContain("both_keywords");
			expect(result).toContain("one_keyword");
			expect(result).toContain("javascript_focus");
		});

		it("should match keywords in both key and value", async () => {
			const tool = createMemoryTool(ctx);
			const result = await getExecute(tool)({
				action: "search",
				key: "python",
			});

			expect(result).toContain("Found");
			expect(result).toContain("both_keywords");
			expect(result).toContain("one_keyword");
		});

		it("should find an entry searched by its exact key (colons + hyphens)", async () => {
			const tool = createMemoryTool(ctx);
			// Keys in the real namespace are punctuation-dense:
			// `_outcome:connector-event-fanout-fix:2026-07-09`. The colon is
			// FTS5 column-filter syntax and the hyphen is the NOT operator, so
			// an unquoted single-token MATCH either errors (no such column) or
			// silently zeroes out — both swallowed into "No memories matched".
			// A search by exact key must find the entry.
			await getExecute(tool)({
				action: "store",
				key: "_outcome:connector-event-fanout-fix:2026-07-09",
				value: "single delivery vehicle plus params-match routing fix",
			});

			const result = await getExecute(tool)({
				action: "search",
				key: "_outcome:connector-event-fanout-fix:2026-07-09",
			});

			expect(result).toContain("Found");
			expect(result).toContain("_outcome:connector-event-fanout-fix:2026-07-09");
		});

		it("should not crash on a query with a leading hyphen or bare colon", async () => {
			const tool = createMemoryTool(ctx);
			// FTS5 operator characters appearing standalone must not throw.
			for (const q of ["-python", "python:", ":python", "python -", "a:b:c"]) {
				const result = await getExecute(tool)({ action: "search", key: q });
				expect(typeof result).toBe("string");
				expect(result).not.toContain("Error");
			}
		});

		it("should filter results excluding _internal prefix", async () => {
			const tool = createMemoryTool(ctx);

			await getExecute(tool)({
				action: "store",
				key: "_internal.python_cache",
				value: "python content",
			});

			const result = await getExecute(tool)({
				action: "search",
				key: "python",
			});

			expect(result).not.toContain("_internal.python_cache");
			expect(result).toContain("both_keywords");
			expect(result).toContain("one_keyword");
		});

		it("should respect soft-delete when searching", async () => {
			const tool = createMemoryTool(ctx);

			await getExecute(tool)({
				action: "forget",
				key: "both_keywords",
			});

			const result = await getExecute(tool)({
				action: "search",
				key: "python javascript",
			});

			expect(result).not.toContain("both_keywords");
			expect(result).toContain("one_keyword");
			expect(result).toContain("javascript_focus");
		});

		it("should support porter stemming (scheduling matches scheduler)", async () => {
			const tool = createMemoryTool(ctx);

			await getExecute(tool)({
				action: "store",
				key: "task_scheduler",
				value: "the scheduler processes cron jobs for scheduling",
			});

			const result = await getExecute(tool)({
				action: "search",
				key: "scheduled",
			});

			expect(result).toContain("Found");
			expect(result).toContain("task_scheduler");
		});

		it("should support short keywords like AI", async () => {
			const tool = createMemoryTool(ctx);

			await getExecute(tool)({
				action: "store",
				key: "ai_routing",
				value: "AI model routing supports multiple backends",
			});

			const result = await getExecute(tool)({
				action: "search",
				key: "AI",
			});

			expect(result).toContain("Found");
			expect(result).toContain("ai_routing");
		});

		it("should rank results by BM25 relevance", async () => {
			const tool = createMemoryTool(ctx);

			// Store an entry with many mentions of "python"
			await getExecute(tool)({
				action: "store",
				key: "python_deep_dive",
				value: "python python python — comprehensive guide to python programming in python",
			});

			const result = await getExecute(tool)({
				action: "search",
				key: "python",
			});

			expect(result).toContain("Found");
			// The highly-relevant entry should appear first in the output
			const lines = (result as string).split("\n");
			const firstResultLine = lines.find((l: string) => l.startsWith("- "));
			expect(firstResultLine).toContain("python_deep_dive");
		});

		it("should handle FTS5 syntax errors gracefully", async () => {
			const tool = createMemoryTool(ctx);
			// Unbalanced quotes are invalid FTS5 syntax
			const result = await getExecute(tool)({
				action: "search",
				key: '"unclosed quote',
			});

			// Should not crash — return error or no-match message
			expect(typeof result).toBe("string");
			expect(result).not.toContain("undefined");
		});
	});

	describe("idempotency annotations", () => {
		it("classifies search/traverse/neighbors as read-only", () => {
			const tool = createMemoryTool(ctx);
			expect(tool.resolveAnnotations).toBeDefined();
			for (const action of ["search", "traverse", "neighbors"]) {
				expect(tool.resolveAnnotations?.({ action })).toEqual({
					idempotent: true,
					readOnly: true,
				});
			}
		});

		it("classifies store/forget/connect/disconnect as idempotent (mutating)", () => {
			const tool = createMemoryTool(ctx);
			for (const action of ["store", "forget", "connect", "disconnect"]) {
				expect(tool.resolveAnnotations?.({ action })).toEqual({
					idempotent: true,
					readOnly: false,
				});
			}
		});

		it("returns empty annotations for unknown actions", () => {
			const tool = createMemoryTool(ctx);
			expect(tool.resolveAnnotations?.({ action: "what_is_this" })).toEqual({});
		});
	});
});

describe("memory tool — pinned caps (issue #101)", () => {
	let db: Database;
	const siteId = deterministicUUID(BOUND_NAMESPACE, "test-site-caps");
	const testLogger = {
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
	};
	const testEventBus = new (require("@bound/shared").TypedEventEmitter)() as TypedEventEmitter;

	function makeCtx(limits?: { pinnedCountCap: number; pinnedSizeCap: number }): ToolContext {
		return {
			db,
			siteId,
			eventBus: testEventBus,
			logger: testLogger,
			threadId: "test-thread",
			taskId: "test-task",
			memoryLimits: limits,
		};
	}

	async function store(
		ctx: ToolContext,
		key: string,
		value: string,
		tier?: "pinned" | "default" | "summary" | "detail",
	): Promise<string> {
		const tool = createMemoryTool(ctx);
		return (await getExecute(tool)({ action: "store", key, value, tier })) as string;
	}

	function tierOf(key: string): string | null {
		const row = db
			.prepare("SELECT tier FROM semantic_memory WHERE key = ? AND deleted = 0")
			.get(key) as { tier: string } | null;
		return row?.tier ?? null;
	}

	beforeEach(() => {
		db = createTestDb();
	});

	afterEach(() => {
		try {
			db.close();
		} catch {
			// ignore
		}
	});

	it("allows a new pinned entry under the count cap", async () => {
		const ctx = makeCtx({ pinnedCountCap: 2, pinnedSizeCap: 100 });
		expect(await store(ctx, "p1", "x", "pinned")).toContain("Memory saved");
		expect(tierOf("p1")).toBe("pinned");
	});

	it("blocks a new pinned entry once the count cap is reached", async () => {
		const ctx = makeCtx({ pinnedCountCap: 2, pinnedSizeCap: 100 });
		await store(ctx, "p1", "x", "pinned");
		await store(ctx, "p2", "x", "pinned");
		const result = await store(ctx, "p3", "x", "pinned");
		expect(result).toContain("count cap reached (2/2)");
		expect(result).toContain("Demoting");
		expect(tierOf("p3")).toBeNull();
	});

	it("blocks promoting a non-pinned entry to pinned when at the count cap", async () => {
		const ctx = makeCtx({ pinnedCountCap: 1, pinnedSizeCap: 100 });
		await store(ctx, "p1", "x", "pinned");
		await store(ctx, "d1", "x"); // default tier, not capped
		const result = await store(ctx, "d1", "x", "pinned"); // promotion attempt
		expect(result).toContain("count cap reached (1/1)");
		expect(tierOf("d1")).toBe("default"); // unchanged
	});

	it("allows updating an already-pinned entry in place even at the count cap", async () => {
		const ctx = makeCtx({ pinnedCountCap: 1, pinnedSizeCap: 100 });
		await store(ctx, "p1", "original", "pinned");
		// at cap (1/1), but this is an in-place update of an existing pinned row
		const result = await store(ctx, "p1", "updated body", "pinned");
		expect(result).toContain("Memory saved");
		const row = db.prepare("SELECT value FROM semantic_memory WHERE key = ?").get("p1") as {
			value: string;
		};
		expect(row.value).toBe("updated body");
	});

	it("always allows demoting a pinned entry, even when over the count cap", async () => {
		const ctx = makeCtx({ pinnedCountCap: 2, pinnedSizeCap: 100 });
		await store(ctx, "p1", "x", "pinned");
		await store(ctx, "p2", "x", "pinned");
		// demote p1 to default — must be allowed despite being at cap
		const result = await store(ctx, "p1", "x", "default");
		expect(result).toContain("Memory saved");
		expect(tierOf("p1")).toBe("default");
	});

	it("blocks a pinned entry whose value exceeds the size cap", async () => {
		const ctx = makeCtx({ pinnedCountCap: 10, pinnedSizeCap: 10 });
		const result = await store(ctx, "p1", "12345678901", "pinned"); // 11 chars
		expect(result).toContain("over the");
		expect(result).toContain("per-entry cap of 10");
		expect(tierOf("p1")).toBeNull();
	});

	it("does not size-cap non-pinned entries", async () => {
		const ctx = makeCtx({ pinnedCountCap: 10, pinnedSizeCap: 10 });
		const result = await store(ctx, "d1", "a very long default value well over cap");
		expect(result).toContain("Memory saved");
		expect(tierOf("d1")).toBe("default");
	});

	it("exempts system keys from the count cap but still enforces the size cap", async () => {
		const ctx = makeCtx({ pinnedCountCap: 1, pinnedSizeCap: 20 });
		await store(ctx, "p1", "x", "pinned"); // fills the budget (1/1)
		// system key is exempt from count cap
		const ok = await store(ctx, "_heartbeat_instructions", "short", "pinned");
		expect(ok).toContain("Memory saved");
		expect(tierOf("_heartbeat_instructions")).toBe("pinned");
		// but still subject to the size cap
		const tooBig = await store(
			ctx,
			"_heartbeat_instructions",
			"this is definitely longer than twenty chars",
			"pinned",
		);
		expect(tooBig).toContain("per-entry cap of 20");
	});

	it("does not count system-key pinned entries against the count cap denominator", async () => {
		const ctx = makeCtx({ pinnedCountCap: 1, pinnedSizeCap: 100 });
		await store(ctx, "_heartbeat_instructions", "short", "pinned");
		// system pinned entry should not consume the budget; a fresh pinned still fits
		const result = await store(ctx, "p1", "x", "pinned");
		expect(result).toContain("Memory saved");
		expect(tierOf("p1")).toBe("pinned");
	});

	it("applies default caps (10/2000) when memoryLimits is unset", async () => {
		const ctx = makeCtx(undefined);
		// size: 2001 chars over the 2000 default
		const tooBig = await store(ctx, "big", "a".repeat(2001), "pinned");
		expect(tooBig).toContain("per-entry cap of 2000");
		// count: 10 default — fill it, 11th blocked
		for (let i = 0; i < 10; i++) {
			expect(await store(ctx, `dp${i}`, "x", "pinned")).toContain("Memory saved");
		}
		const eleventh = await store(ctx, "dp10", "x", "pinned");
		expect(eleventh).toContain("count cap reached (10/10)");
	});

	it("size-caps system keys at default tier (not just pinned)", async () => {
		const ctx = makeCtx({ pinnedCountCap: 10, pinnedSizeCap: 20 });
		const tooBig = await store(ctx, "_heartbeat_instructions", "a".repeat(21));
		expect(tooBig).toContain("over the per-entry cap of 20");
		expect(tierOf("_heartbeat_instructions")).toBeNull();
	});

	it("allows system key under the size cap at default tier", async () => {
		const ctx = makeCtx({ pinnedCountCap: 10, pinnedSizeCap: 20 });
		const ok = await store(ctx, "_heartbeat_instructions", "short enough");
		expect(ok).toContain("Memory saved");
		expect(tierOf("_heartbeat_instructions")).toBe("default");
	});

	it("allows shrinking a system key under a tighter cap", async () => {
		const ctx = makeCtx({ pinnedCountCap: 10, pinnedSizeCap: 100 });
		// Store a large entry first (under cap)
		await store(ctx, "_heartbeat_instructions", "a".repeat(90));
		// Now shrink it under a tighter cap — should succeed
		const ctx2 = makeCtx({ pinnedCountCap: 10, pinnedSizeCap: 20 });
		const result = await store(ctx2, "_heartbeat_instructions", "short");
		expect(result).toContain("Memory saved");
	});
});
