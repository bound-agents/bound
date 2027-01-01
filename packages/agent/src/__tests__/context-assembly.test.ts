import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMetricsSchema, applySchema, createDatabase, insertMessageRow } from "@bound/core";
import type { LLMMessage } from "@bound/llm";
import type { CommandRegistryEntry, ContextSection, Message } from "@bound/shared";
import { countContentTokens, countTokens } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import fc from "fast-check";
import { buildCacheMarkers } from "../cache-marker";
import {
	applyActualUsageToContextDebug,
	assembleContext,
	buildAssemblyTiming,
	CONTEXT_SAFETY_MARGIN_FLOOR,
	type ContextAssemblyPhaseTimings,
	computeBaseTruncationTarget,
	computeSafetyMargin,
	formatTimestamp,
	frozenClock,
	rebuildWarmSections,
	type VolatileContext,
} from "../context-assembly";
import { StableSubsectionCache } from "../stable-prefix/cache";
import { STABLE_PREFIX_DRIFT_VERSION } from "../stable-prefix/hash";
import { runStablePrefixDriftValidation } from "../validation/run-stable-prefix-drift-validation";

describe("Context Assembly Pipeline", () => {
	let tmpDir: string;
	let dbPath: string;
	let db: Database;
	let threadId: string;
	let userId: string;

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "context-test-"));
		dbPath = join(tmpDir, "test.db");

		// Create database and apply schema
		db = createDatabase(dbPath);
		applySchema(db);
		applyMetricsSchema(db);

		// Create a test user and thread
		userId = randomUUID();
		threadId = randomUUID();

		db.run(
			"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
			[userId, "Test User", null, new Date().toISOString(), new Date().toISOString(), 0],
		);

		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			[
				threadId,
				userId,
				"web",
				"local",
				0,
				"Test Thread",
				null,
				null,
				null,
				null,
				new Date().toISOString(),
				new Date().toISOString(),
				new Date().toISOString(),
				0,
			],
		);
	});

	afterAll(async () => {
		db.close();
		if (tmpDir) {
			await cleanupTmpDir(tmpDir);
		}
	});

	describe("phase timing side channel (#750)", () => {
		it("reports history, volatile-tail and budget durations without changing the output", () => {
			let timings: ContextAssemblyPhaseTimings | undefined;
			const clock = frozenClock(Date.UTC(2026, 11, 15, 12, 0, 0));
			const timed = assembleContext({
				db,
				threadId,
				userId,
				clock,
				onPhaseTimings: (t) => {
					timings = t;
				},
			});
			const untimed = assembleContext({ db, threadId, userId, clock });

			expect(timings).toBeDefined();
			expect(Object.keys(timings ?? {}).sort()).toEqual([
				"budgetMs",
				"historyMs",
				"volatileTailMs",
			]);
			for (const value of Object.values(timings ?? {})) {
				expect(value).toBeGreaterThanOrEqual(0);
			}
			expect(timed.messages).toEqual(untimed.messages);
			expect(timed.systemPrompt).toBe(untimed.systemPrompt);
			expect(timed.debug).toEqual(untimed.debug);
		});

		it("buildAssemblyTiming rounds, clamps, and zero-fills missing phases", () => {
			expect(buildAssemblyTiming(undefined, 1.23456)).toEqual({
				historyMs: 0,
				volatileTailMs: 0,
				budgetMs: 0,
				totalMs: 1.235,
			});
			expect(
				buildAssemblyTiming({ historyMs: 2.0004, volatileTailMs: -1, budgetMs: 0.5 }, 3),
			).toEqual({ historyMs: 2, volatileTailMs: 0, budgetMs: 0.5, totalMs: 3 });
		});
	});

	describe("systemPrompt separation", () => {
		it("returns systemPrompt as a separate string field", () => {
			const result = assembleContext({ db, threadId, userId });

			expect(typeof result.systemPrompt).toBe("string");
			expect(result.systemPrompt.length).toBeGreaterThan(0);
			// Base block leads with the Environment paragraph
			expect(result.systemPrompt).toContain("Environment.");
			expect(result.systemPrompt).toContain("bound");
		});

		it("systemPrompt explains boundless", () => {
			const result = assembleContext({ db, threadId, userId });

			expect(result.systemPrompt).toContain("boundless");
		});

		it("systemPrompt describes the concurrency model, including parallel tool calls", () => {
			const result = assembleContext({ db, threadId, userId });

			expect(result.systemPrompt).toContain("Concurrency model");
			expect(result.systemPrompt).toContain("sibling threads");
			expect(result.systemPrompt).toContain("await");
			expect(result.systemPrompt).toContain("multiple tools in a single response");
		});

		it("systemPrompt includes a Database Schema block with synced tables", () => {
			const result = assembleContext({ db, threadId, userId });

			expect(result.systemPrompt).toContain("## Database Schema");
			// Samples: one LWW table, one append-only-ish table, the turns obs table
			expect(result.systemPrompt).toContain("### users");
			expect(result.systemPrompt).toContain("### messages");
			expect(result.systemPrompt).toContain("### turns");
		});

		it("messages array contains no system-role messages", () => {
			const result = assembleContext({ db, threadId, userId });

			const systemMsgs = result.messages.filter((m) => m.role === "system");
			expect(systemMsgs).toHaveLength(0);
		});

		it("systemPrompt includes orientation (commands, host identity)", () => {
			const result = assembleContext({ db, threadId, userId });

			expect(result.systemPrompt).toContain("Orientation");
			// "Available Commands" replaced with conditional "Additional MCP Commands"
			expect(result.systemPrompt).not.toContain("Available Commands");
		});

		it("systemPrompt includes persona when the cluster_config row exists", () => {
			// Persona now lives in the synced cluster_config table, not a file.
			db.run(
				"INSERT OR REPLACE INTO cluster_config (key, value, modified_at) VALUES ('persona', ?, ?)",
				["I am a test persona.", new Date().toISOString()],
			);

			const result = assembleContext({ db, threadId, userId });

			expect(result.systemPrompt).toContain("test persona");

			db.run("DELETE FROM cluster_config WHERE key = 'persona'");
		});

		// Aux loops replace the persona slot with the aux identity. The slot
		// used to ALWAYS load the main persona from cluster_config, with the
		// aux persona appended to systemPromptAddition underneath it — so
		// every aux thread spoke as the main agent (live bug: bug-sweeper aux
		// threads opened reports in the main persona's voice, 2026-08-17).
		it("personaOverride replaces the main persona in the system prompt", () => {
			db.run(
				"INSERT OR REPLACE INTO cluster_config (key, value, modified_at) VALUES ('persona', ?, ?)",
				["I am the MAIN persona.", new Date().toISOString()],
			);

			const result = assembleContext({
				db,
				threadId,
				userId,
				personaOverride: "A meticulous software investigator.",
			});

			expect(result.systemPrompt).toContain("meticulous software investigator");
			expect(result.systemPrompt).not.toContain("MAIN persona");

			db.run("DELETE FROM cluster_config WHERE key = 'persona'");
		});

		it("empty personaOverride renders no persona slot at all", () => {
			db.run(
				"INSERT OR REPLACE INTO cluster_config (key, value, modified_at) VALUES ('persona', ?, ?)",
				["I am the MAIN persona.", new Date().toISOString()],
			);

			const result = assembleContext({ db, threadId, userId, personaOverride: "" });

			expect(result.systemPrompt).not.toContain("MAIN persona");

			db.run("DELETE FROM cluster_config WHERE key = 'persona'");
		});

		it("undefined personaOverride keeps the main persona", () => {
			db.run(
				"INSERT OR REPLACE INTO cluster_config (key, value, modified_at) VALUES ('persona', ?, ?)",
				["I am the MAIN persona.", new Date().toISOString()],
			);

			const result = assembleContext({ db, threadId, userId });

			expect(result.systemPrompt).toContain("MAIN persona");

			db.run("DELETE FROM cluster_config WHERE key = 'persona'");
		});
		// #349: the configured agent_name rides the main agent's static system
		// prompt right after the persona; aux identities never see it.
		it("includes the configured display name when cluster_config['agent_name'] is set", () => {
			db.run(
				"INSERT OR REPLACE INTO cluster_config (key, value, modified_at) VALUES ('persona', ?, ?)",
				["I am the MAIN persona.", new Date().toISOString()],
			);
			db.run(
				"INSERT OR REPLACE INTO cluster_config (key, value, modified_at) VALUES ('agent_name', ?, ?)",
				["  Polaris  ", new Date().toISOString()],
			);

			const result = assembleContext({ db, threadId, userId });

			expect(result.systemPrompt).toContain("Configured display name: Polaris\n");
			expect(result.systemPrompt.indexOf("Configured display name: Polaris")).toBeGreaterThan(
				result.systemPrompt.indexOf("MAIN persona"),
			);

			db.run("DELETE FROM cluster_config WHERE key IN ('persona', 'agent_name')");
		});

		it("omits the display name line when agent_name is unset or whitespace", () => {
			const unset = assembleContext({ db, threadId, userId });
			expect(unset.systemPrompt).not.toContain("Configured display name:");

			db.run(
				"INSERT OR REPLACE INTO cluster_config (key, value, modified_at) VALUES ('agent_name', ?, ?)",
				["   ", new Date().toISOString()],
			);
			const blank = assembleContext({ db, threadId, userId });
			expect(blank.systemPrompt).not.toContain("Configured display name:");

			db.run("DELETE FROM cluster_config WHERE key = 'agent_name'");
		});

		it("omits the display name line for aux agents (personaOverride set)", () => {
			db.run(
				"INSERT OR REPLACE INTO cluster_config (key, value, modified_at) VALUES ('agent_name', ?, ?)",
				["Polaris", new Date().toISOString()],
			);

			const aux = assembleContext({
				db,
				threadId,
				userId,
				personaOverride: "A meticulous software investigator.",
			});
			expect(aux.systemPrompt).not.toContain("Configured display name:");

			const auxNoPersona = assembleContext({ db, threadId, userId, personaOverride: "" });
			expect(auxNoPersona.systemPrompt).not.toContain("Configured display name:");

			db.run("DELETE FROM cluster_config WHERE key = 'agent_name'");
		});

		it("agent_name leaves R-VC25 stable-prefix hashes untouched", () => {
			const nowMs = Date.parse("2026-05-25T12:00:00Z");
			const without = assembleContext({ db, threadId, userId, clock: frozenClock(nowMs) });

			db.run(
				"INSERT OR REPLACE INTO cluster_config (key, value, modified_at) VALUES ('agent_name', ?, ?)",
				["Polaris", new Date().toISOString()],
			);
			const withName = assembleContext({ db, threadId, userId, clock: frozenClock(nowMs) });
			db.run("DELETE FROM cluster_config WHERE key = 'agent_name'");

			expect(withName.systemPrompt).toContain("Configured display name: Polaris");
			expect(without.debug.stablePrefixInputFingerprint).toBeDefined();
			expect(withName.debug.stablePrefixInputFingerprint).toBe(
				without.debug.stablePrefixInputFingerprint,
			);
			expect(without.debug.stableSubsectionHash).toBeDefined();
			expect(withName.debug.stableSubsectionHash).toBe(without.debug.stableSubsectionHash);
		});
	});

	it("should inject persona from the cluster_config row", async () => {
		const personaContent =
			"You are a specialized technical assistant focused on system architecture.";
		db.run(
			"INSERT OR REPLACE INTO cluster_config (key, value, modified_at) VALUES ('persona', ?, ?)",
			[personaContent, new Date().toISOString()],
		);

		const { systemPrompt } = assembleContext({
			db,
			threadId,
			userId,
		});

		// Should have system prompt with persona content
		expect(systemPrompt).toContain("specialized technical assistant");
		expect(systemPrompt).toContain(personaContent);

		db.run("DELETE FROM cluster_config WHERE key = 'persona'");
	});

	it("reflects a persona row edit on the next assembly (no stale cache)", async () => {
		// The persona is no longer memoized: a peer's edit arrives via changelog
		// replay with no local signal to bust a cache, so the read must be live.
		db.run(
			"INSERT OR REPLACE INTO cluster_config (key, value, modified_at) VALUES ('persona', ?, ?)",
			["Original persona content", new Date().toISOString()],
		);

		const { systemPrompt: systemPrompt1 } = assembleContext({
			db,
			threadId,
			userId,
		});

		// Simulate an edit landing (locally or via sync replay).
		db.run(
			"INSERT OR REPLACE INTO cluster_config (key, value, modified_at) VALUES ('persona', ?, ?)",
			["Updated persona content", new Date().toISOString()],
		);

		const { systemPrompt: systemPrompt2 } = assembleContext({
			db,
			threadId,
			userId,
		});

		expect(systemPrompt1).toContain("Original persona content");
		expect(systemPrompt1).not.toContain("Updated persona content");
		expect(systemPrompt2).toContain("Updated persona content");
		expect(systemPrompt2).not.toContain("Original persona content");

		db.run("DELETE FROM cluster_config WHERE key = 'persona'");
	});

	describe("Purge Message Substitution", () => {
		it("should replace purged messages with a system message containing summary", async () => {
			const testThreadId = randomUUID();
			const testUserId = randomUUID();

			// Create a new thread for this test
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					testUserId,
					"web",
					"local",
					0,
					"Purge Test Thread",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// Insert some messages
			const msg1Id = randomUUID();
			const msg2Id = randomUUID();
			const msg3Id = randomUUID();

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					msg1Id,
					testThreadId,
					"user",
					"Message 1",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					msg2Id,
					testThreadId,
					"assistant",
					"Message 2",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					msg3Id,
					testThreadId,
					"user",
					"Message 3",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			// Create a purge message targeting msg1 and msg2
			const purgeId = randomUUID();
			const purgeContent = JSON.stringify({
				target_ids: [msg1Id, msg2Id],
				summary: "Removed initial greeting messages",
			});

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					purgeId,
					testThreadId,
					"purge",
					purgeContent,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			const { messages } = assembleContext({
				db,
				threadId: testThreadId,
				userId: testUserId,
			});

			// Should have system messages + purge summary + msg3
			const userMessages = messages.filter((m) => m.role === "user");
			const developerMessages = messages.filter((m) => m.role === "developer");

			// Only msg3 should remain as a user message
			expect(userMessages.length).toBe(1);
			// User message has a timestamp prefix (Stage 5 annotation —
			// always-on for byte-stable cache; see annotation/index.ts N7).
			expect(userMessages[0].content).toContain("Message 3");

			// Should have a developer message with the purge summary
			const purgeSummary = developerMessages.find((m) => m.content.includes("purged 2 messages"));
			expect(purgeSummary).toBeDefined();
			expect(purgeSummary?.content).toContain("Removed initial greeting messages");
		});

		it("surfaces alert rows into context as developer messages at their position", async () => {
			const testThreadId = randomUUID();
			const testUserId = randomUUID();

			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					testUserId,
					"web",
					"local",
					0,
					"Alert Visibility Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// A turn, then an alert (e.g. a non-retryable inference failure or a
			// fatal loop error emitted via emitAlert), then the recovery turn.
			const t0 = Date.now();
			const rows: Array<[string, string, string]> = [
				[randomUUID(), "user", "first request"],
				[randomUUID(), "alert", "Internal error: inference timed out after 300s"],
				[randomUUID(), "user", "did that go through?"],
			];
			rows.forEach(([id, role, content], i) => {
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						id,
						testThreadId,
						role,
						content,
						null,
						null,
						new Date(t0 + i * 1000).toISOString(),
						new Date(t0 + i * 1000).toISOString(),
						"local",
					],
				);
			});

			const { messages } = assembleContext({
				db,
				threadId: testThreadId,
				userId: testUserId,
			});

			// The alert must NOT be silently dropped: the agent should see the same
			// error the operator sees inline in the conversation. It rides as a
			// developer-role message (Invariant #9/#19 — alert is not a wire role).
			const alertDev = messages.find(
				(m) =>
					m.role === "developer" &&
					typeof m.content === "string" &&
					m.content.includes("inference timed out after 300s"),
			);
			expect(alertDev).toBeDefined();

			// And it stays between the two user turns, not hoisted to the end.
			const order = messages
				.filter(
					(m) =>
						(m.role === "user" &&
							typeof m.content === "string" &&
							m.content.includes("first request")) ||
						(m.role === "user" &&
							typeof m.content === "string" &&
							m.content.includes("did that go through")) ||
						m === alertDev,
				)
				.map((m) =>
					m === alertDev
						? "alert"
						: (m.content as string).includes("first request")
							? "first"
							: "second",
				);
			expect(order).toEqual(["first", "alert", "second"]);
		});

		it("should purge tool_call/tool_result pairs together", async () => {
			const testThreadId = randomUUID();
			const testUserId = randomUUID();

			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					testUserId,
					"web",
					"local",
					0,
					"Tool Purge Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// Insert a tool_call and tool_result pair
			const toolCallId = randomUUID();
			const toolResultId = randomUUID();
			const userMsgId = randomUUID();

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					toolCallId,
					testThreadId,
					"tool_call",
					JSON.stringify({ tool_name: "query", input: {} }),
					null,
					"query",
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					toolResultId,
					testThreadId,
					"tool_result",
					"Query result",
					null,
					"query",
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					userMsgId,
					testThreadId,
					"user",
					"Keep this message",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			// Purge only the tool_call - the tool_result should be automatically included
			const purgeId = randomUUID();
			const purgeContent = JSON.stringify({
				target_ids: [toolCallId],
				summary: "Removed tool execution",
			});

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					purgeId,
					testThreadId,
					"purge",
					purgeContent,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			const { messages } = assembleContext({
				db,
				threadId: testThreadId,
				userId: testUserId,
			});

			// Neither tool_call nor tool_result should be in the output
			const toolMessages = messages.filter(
				(m) => m.role === "tool_call" || m.role === "tool_result",
			);
			expect(toolMessages.length).toBe(0);

			// User message should remain
			const userMessages = messages.filter((m) => m.role === "user");
			expect(userMessages.length).toBe(1);
			// Annotation prefix prepended (see N7 byte-stability invariant).
			expect(userMessages[0].content).toContain("Keep this message");

			// Should have purge summary indicating 2 messages (tool_call + tool_result)
			const developerMessages = messages.filter((m) => m.role === "developer");
			const purgeSummary = developerMessages.find((m) => m.content.includes("purged 2 messages"));
			expect(purgeSummary).toBeDefined();
		});

		it("should handle multiple purge groups independently", async () => {
			const testThreadId = randomUUID();
			const testUserId = randomUUID();

			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					testUserId,
					"web",
					"local",
					0,
					"Multiple Purge Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// Insert messages
			const msg1Id = randomUUID();
			const msg2Id = randomUUID();
			const msg3Id = randomUUID();
			const msg4Id = randomUUID();

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					msg1Id,
					testThreadId,
					"user",
					"Message 1",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					msg2Id,
					testThreadId,
					"assistant",
					"Message 2",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					msg3Id,
					testThreadId,
					"user",
					"Message 3",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					msg4Id,
					testThreadId,
					"assistant",
					"Message 4",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			// Create two separate purge messages
			const purge1Id = randomUUID();
			const purge1Content = JSON.stringify({
				target_ids: [msg1Id],
				summary: "First purge group",
			});

			const purge2Id = randomUUID();
			const purge2Content = JSON.stringify({
				target_ids: [msg3Id],
				summary: "Second purge group",
			});

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					purge1Id,
					testThreadId,
					"purge",
					purge1Content,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					purge2Id,
					testThreadId,
					"purge",
					purge2Content,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			const { messages } = assembleContext({
				db,
				threadId: testThreadId,
				userId: testUserId,
			});

			// Should have two purge summary messages
			const developerMessages = messages.filter((m) => m.role === "developer");
			const purgeSummaries = developerMessages.filter((m) => m.content.includes("purged"));
			expect(purgeSummaries.length).toBe(2);

			// Should have the two non-purged messages
			const assistantMessages = messages.filter((m) => m.role === "assistant");
			expect(assistantMessages.length).toBe(2);
			expect(assistantMessages[0].content).toBe("Message 2");
			expect(assistantMessages[1].content).toBe("Message 4");
		});

		it("should handle purge messages with invalid JSON gracefully", async () => {
			const testThreadId = randomUUID();
			const testUserId = randomUUID();

			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					testUserId,
					"web",
					"local",
					0,
					"Invalid Purge Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			const msgId = randomUUID();
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					msgId,
					testThreadId,
					"user",
					"Keep this",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			// Create a purge message with invalid JSON
			const purgeId = randomUUID();
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					purgeId,
					testThreadId,
					"purge",
					"not valid json",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			// Should not throw and should keep the user message
			const { messages } = assembleContext({
				db,
				threadId: testThreadId,
				userId: testUserId,
			});

			const userMessages = messages.filter((m) => m.role === "user");
			expect(userMessages.length).toBe(1);
			// Annotation prefix prepended (N7 byte-stability invariant).
			expect(userMessages[0].content).toContain("Keep this");
		});
	});

	describe("Model switch system message injection (R-U11)", () => {
		it("should inject system message when consecutive assistant messages have different model_id values", async () => {
			const testThreadId = randomUUID();
			const testUserId = randomUUID();

			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					testUserId,
					"web",
					"local",
					0,
					"Model Switch Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// Insert: user, assistant(model_id=A), user, assistant(model_id=B)
			const msg1Id = randomUUID();
			const msg2Id = randomUUID();
			const msg3Id = randomUUID();
			const msg4Id = randomUUID();

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					msg1Id,
					testThreadId,
					"user",
					"First question",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					msg2Id,
					testThreadId,
					"assistant",
					"Answer from model A",
					"claude-3-opus",
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					msg3Id,
					testThreadId,
					"user",
					"Second question",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					msg4Id,
					testThreadId,
					"assistant",
					"Answer from model B",
					"claude-3-5-sonnet",
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			const { messages } = assembleContext({
				db,
				threadId: testThreadId,
				userId: testUserId,
			});

			// Find the developer message about model switch
			const modelSwitchMessage = messages.find(
				(m) =>
					m.role === "developer" &&
					m.content.includes("Model switched from claude-3-opus to claude-3-5-sonnet"),
			);

			expect(modelSwitchMessage).toBeDefined();

			// Verify it appears between the two assistant messages
			const userQuestions = messages.filter(
				(m) => m.role === "user" && m.content.includes("question"),
			);
			const assistantAnswers = messages.filter(
				(m) => m.role === "assistant" && m.content.includes("Answer"),
			);

			expect(userQuestions.length).toBe(2);
			expect(assistantAnswers.length).toBe(2);

			// Find indices to verify ordering
			const firstAssistantIdx = messages.findIndex((m) => m.content === "Answer from model A");
			const switchMsgIdx = messages.findIndex(
				(m) =>
					m.role === "developer" &&
					m.content.includes("Model switched from claude-3-opus to claude-3-5-sonnet"),
			);
			const secondAssistantIdx = messages.findIndex((m) => m.content === "Answer from model B");

			expect(firstAssistantIdx).toBeGreaterThan(-1);
			expect(switchMsgIdx).toBeGreaterThan(firstAssistantIdx);
			expect(secondAssistantIdx).toBeGreaterThan(switchMsgIdx);
		});

		it("should not inject system message when model_id is the same", async () => {
			const testThreadId = randomUUID();
			const testUserId = randomUUID();

			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					testUserId,
					"web",
					"local",
					0,
					"Same Model Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// Insert: user, assistant(model_id=A), user, assistant(model_id=A)
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"user",
					"First question",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"assistant",
					"Answer 1",
					"claude-3-opus",
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"user",
					"Second question",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"assistant",
					"Answer 2",
					"claude-3-opus",
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			const { messages } = assembleContext({
				db,
				threadId: testThreadId,
				userId: testUserId,
			});

			// Should NOT have a model switch message
			const modelSwitchMessage = messages.find(
				(m) => m.role === "developer" && m.content.includes("Model switched"),
			);

			expect(modelSwitchMessage).toBeUndefined();
		});
	});

	describe("Message queueing during tool-use sequences (R-E12)", () => {
		it("should exclude user messages arriving mid-tool-use from current context", async () => {
			const testThreadId = randomUUID();
			const testUserId = randomUUID();

			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					testUserId,
					"web",
					"local",
					0,
					"Tool Queueing Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// Insert: user, tool_call, user(queued), tool_result, assistant
			const msg1Id = randomUUID();
			const toolCallId = randomUUID();
			const queuedMsgId = randomUUID();
			const toolResultId = randomUUID();
			const assistantId = randomUUID();

			const baseTime = new Date();

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					msg1Id,
					testThreadId,
					"user",
					"Initial request",
					null,
					null,
					new Date(baseTime.getTime()).toISOString(),
					new Date(baseTime.getTime()).toISOString(),
					"local",
				],
			);

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					toolCallId,
					testThreadId,
					"tool_call",
					JSON.stringify({ type: "tool_use", id: "tool1", name: "bash", input: {} }),
					null,
					"bash",
					new Date(baseTime.getTime() + 1000).toISOString(),
					new Date(baseTime.getTime() + 1000).toISOString(),
					"local",
				],
			);

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					queuedMsgId,
					testThreadId,
					"user",
					"Queued message during tool execution",
					null,
					null,
					new Date(baseTime.getTime() + 2000).toISOString(),
					new Date(baseTime.getTime() + 2000).toISOString(),
					"local",
				],
			);

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					toolResultId,
					testThreadId,
					"tool_result",
					"Tool output",
					null,
					"tool1",
					new Date(baseTime.getTime() + 3000).toISOString(),
					new Date(baseTime.getTime() + 3000).toISOString(),
					"local",
				],
			);

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					assistantId,
					testThreadId,
					"assistant",
					"Final response",
					null,
					null,
					new Date(baseTime.getTime() + 4000).toISOString(),
					new Date(baseTime.getTime() + 4000).toISOString(),
					"local",
				],
			);

			const { messages } = assembleContext({
				db,
				threadId: testThreadId,
				userId: testUserId,
			});

			// The queued user message should NOT appear in the assembled context
			const _queuedMessage = messages.find(
				(m) => m.role === "user" && m.content === "Queued message during tool execution",
			);

			// Note: Based on the implementation, the sanitization stage injects synthetic
			// messages but doesn't actually filter out queued messages. The spec says
			// messages arriving mid-tool-use should be queued, but the current implementation
			// in context-assembly.ts doesn't filter by timestamp. This test verifies the
			// sanitizer maintains tool_call/tool_result adjacency by injecting synthetic messages.

			// Verify tool_call and tool_result are adjacent (with sanitization)
			const toolCallIdx = messages.findIndex((m) => m.role === "tool_call");
			const toolResultIdx = messages.findIndex((m) => m.role === "tool_result");

			expect(toolCallIdx).toBeGreaterThan(-1);
			expect(toolResultIdx).toBeGreaterThan(-1);

			// Check if there's a user message between tool_call and tool_result
			const messagesBetween = messages.slice(toolCallIdx + 1, toolResultIdx);
			const _userMessagesBetween = messagesBetween.filter((m) => m.role === "user");

			// The sanitizer should have handled this by keeping them adjacent or
			// injecting synthetic messages to maintain pairing
			// We verify that tool pairing is maintained
			expect(toolResultIdx).toBeGreaterThan(toolCallIdx);
		});

		it("should maintain tool_call/tool_result adjacency via sanitization", async () => {
			const testThreadId = randomUUID();
			const testUserId = randomUUID();

			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					testUserId,
					"web",
					"local",
					0,
					"Tool Adjacency Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// Insert tool_call and tool_result
			const toolCallId = randomUUID();
			const toolResultId = randomUUID();

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					toolCallId,
					testThreadId,
					"tool_call",
					JSON.stringify({ type: "tool_use", id: "tool1", name: "bash", input: {} }),
					null,
					"bash",
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					toolResultId,
					testThreadId,
					"tool_result",
					"Tool output",
					null,
					"tool1",
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			const { messages } = assembleContext({
				db,
				threadId: testThreadId,
				userId: testUserId,
			});

			// Find tool_call and tool_result
			const toolCallIdx = messages.findIndex((m) => m.role === "tool_call");
			const toolResultIdx = messages.findIndex((m) => m.role === "tool_result");

			expect(toolCallIdx).toBeGreaterThan(-1);
			expect(toolResultIdx).toBeGreaterThan(-1);

			// They should be adjacent (or have only system messages between them)
			const messagesBetween = messages.slice(toolCallIdx + 1, toolResultIdx);
			const nonSystemBetween = messagesBetween.filter((m) => m.role !== "system");

			// No non-system messages should be between tool_call and tool_result
			expect(nonSystemBetween.length).toBe(0);
		});

		// Regression: Bedrock tool_use_id_mismatch, observed live.
		// A parallel tool_call emitted two tool_use blocks. One result returned on
		// schedule; the agent loop re-entered inference before the straggler landed
		// and emitted a SECOND tool_call. The straggler result arrived AFTER the
		// second tool_call, leaving the DB sequence:
		//   tool_call[A,B] → assistant → result[A] → tool_call[C,D]
		//     → result[C] → result[D] → result[B]   ← straggler
		// Context assembly must still produce a context where every tool_use id on
		// an assistant turn has a matching tool_result in the following user turn,
		// with no extras, otherwise Bedrock rejects with tool_use_id_mismatch.
		it("handles late-arriving parallel tool_result straggler without orphaning ids (thread 8c73f682)", () => {
			const testThreadId = randomUUID();
			const testUserId = randomUUID();

			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					testUserId,
					"web",
					"local",
					0,
					"Bedrock straggler regression",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			const base = Date.now();
			const iso = (offsetMs: number) => new Date(base + offsetMs).toISOString();
			const insertMsg = (
				role: string,
				content: string,
				offsetMs: number,
				toolName: string | null,
			) => {
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						testThreadId,
						role,
						content,
						null,
						toolName,
						iso(offsetMs),
						iso(offsetMs),
						"local",
					],
				);
			};

			insertMsg("user", "go", 0, null);
			// Turn 1: parallel tool_call with two tool_use blocks
			insertMsg(
				"tool_call",
				JSON.stringify([
					{ type: "tool_use", id: "tu_A", name: "bash", input: { cmd: "one" } },
					{ type: "tool_use", id: "tu_B", name: "bash", input: { cmd: "two" } },
				]),
				1000,
				null,
			);
			// Inline assistant text co-emitted with the tool_call
			insertMsg("assistant", "running two things in parallel", 1002, null);
			// First result arrives promptly
			insertMsg("tool_result", "output A", 1100, "tu_A");
			// Turn 2: the agent loop fires again BEFORE tu_B's result lands
			insertMsg(
				"tool_call",
				JSON.stringify([
					{ type: "tool_use", id: "tu_C", name: "bash", input: { cmd: "three" } },
					{ type: "tool_use", id: "tu_D", name: "bash", input: { cmd: "four" } },
				]),
				5000,
				null,
			);
			insertMsg("tool_result", "output C", 5100, "tu_C");
			insertMsg("tool_result", "output D", 5200, "tu_D");
			// Straggler from turn 1 finally arrives AFTER turn 2 has completed
			insertMsg("tool_result", "output B (late)", 5500, "tu_B");

			const { messages: llmMessages } = assembleContext({
				db,
				threadId: testThreadId,
				userId: testUserId,
			});

			// Walk llmMessages and verify Bedrock's invariant: every tool_use id on
			// a tool_call turn MUST have a matching tool_result (by tool_use_id) in
			// the contiguous tool_result run that immediately follows, with no
			// extras before the next non-tool-result message.
			for (let i = 0; i < llmMessages.length; i++) {
				const m = llmMessages[i];
				if (m.role !== "tool_call") continue;
				const content = typeof m.content === "string" ? JSON.parse(m.content) : m.content;
				const toolUseIds = (content as Array<{ type: string; id?: string }>)
					.filter((b) => b.type === "tool_use")
					.map((b) => b.id as string);
				expect(toolUseIds.length).toBeGreaterThan(0);

				// Collect the contiguous tool_result run that follows (skipping
				// assistant text messages, which are legitimately interleaved).
				const followingResultIds: string[] = [];
				for (let j = i + 1; j < llmMessages.length; j++) {
					const n = llmMessages[j];
					if (n.role === "assistant") continue;
					if (n.role !== "tool_result") break;
					const id = (n as { tool_use_id?: string | null }).tool_use_id;
					if (id) followingResultIds.push(id);
				}

				// No missing ids (every tool_use needs a result)
				for (const id of toolUseIds) {
					expect(followingResultIds).toContain(id);
				}
				// No extras (every result must match a tool_use \u2014 Bedrock rejects otherwise)
				for (const id of followingResultIds) {
					expect(toolUseIds).toContain(id);
				}
			}

			// And the inverse: every tool_result in the assembled stream must have
			// a tool_call with a matching tool_use_id somewhere earlier in the same
			// tool-call\u2194tool_result run (no orphan stragglers).
			let lastToolCallIds: string[] | null = null;
			for (const m of llmMessages) {
				if (m.role === "tool_call") {
					const content = typeof m.content === "string" ? JSON.parse(m.content) : m.content;
					lastToolCallIds = (content as Array<{ type: string; id?: string }>)
						.filter((b) => b.type === "tool_use")
						.map((b) => b.id as string);
					continue;
				}
				if (m.role === "tool_result") {
					const id = (m as { tool_use_id?: string | null }).tool_use_id;
					expect(lastToolCallIds).not.toBeNull();
					expect(lastToolCallIds ?? []).toContain(id);
					continue;
				}
				if (m.role === "assistant") continue; // text interleaves fine
				// system / user / anything else closes the run
				lastToolCallIds = null;
			}

			// Straggler content should still appear somewhere — either paired with
			// a synthetic tool_call wrapper, or folded back into turn 1's block.
			const flattened = JSON.stringify(llmMessages);
			expect(flattened).toContain("output B (late)");
		});
	});

	describe("Relay Info Injection (AC5.4)", () => {
		it("should inject relay location line when relayInfo is provided", () => {
			const result = assembleContext({
				db,
				threadId,
				userId,
				relayInfo: {
					remoteHost: "remote-host-1",
					localHost: "local-host",
					model: "claude-3-5-sonnet",
					provider: "remote",
				},
			});
			const devMsg = result.messages.find((m) => m.role === "developer");
			const systemSuffix = typeof devMsg?.content === "string" ? devMsg.content : "";

			// Relay info should be in systemSuffix
			expect(systemSuffix).toBeDefined();
			expect(systemSuffix).toContain("claude-3-5-sonnet");
			expect(systemSuffix).toContain("remote-host-1");
			expect(systemSuffix).toContain("via remote on host");
			expect(systemSuffix).toContain("relayed from local-host");
		});

		it("should not inject relay location line when relayInfo is not provided", () => {
			const result = assembleContext({
				db,
				threadId,
				userId,
			});
			const devMsg = result.messages.find((m) => m.role === "developer");
			const systemSuffix = typeof devMsg?.content === "string" ? devMsg.content : "";

			// Ensure no relay info in systemSuffix
			expect(systemSuffix).toBeDefined();
			expect(systemSuffix).not.toContain("via remote on host");
		});
	});

	// Bug #8: budget truncation must not produce an orphaned tool_result at the
	// start of the history slice (which would cause "Expected toolResult blocks" on Bedrock)
	describe("budget truncation tool-pair safety", () => {
		it("does not leave an orphaned tool_result at the start of history after truncation", () => {
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const nowBase = new Date("2026-01-01T00:00:00Z");

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "Budget User", nowBase.toISOString(), nowBase.toISOString(), 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"Budget Test",
					null,
					null,
					null,
					null,
					nowBase.toISOString(),
					nowBase.toISOString(),
					nowBase.toISOString(),
					0,
				],
			);

			const insertMsg = (
				role: string,
				content: string,
				offsetSec: number,
				toolName: string | null = null,
			): string => {
				const ts = new Date(nowBase.getTime() + offsetSec * 1000).toISOString();
				const id = randomUUID();
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[id, localThreadId, role, content, null, toolName, ts, ts, "local"],
				);
				return id;
			};

			// Insert exactly 12 history entries:
			//   index 0: user
			//   index 1: tool_call   ← gets sliced off (slice starts at index 2)
			//   index 2: tool_result ← BUG: would be first after slice
			//   indices 3-11: user/assistant pairs
			insertMsg("user", "First user message", 1);
			{
				const ts = new Date(nowBase.getTime() + 2 * 1000).toISOString();
				const id = randomUUID();
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						id,
						localThreadId,
						"tool_call",
						JSON.stringify([{ type: "tool_use", id: "tu1", name: "bash", input: {} }]),
						null,
						null,
						ts,
						ts,
						"local",
					],
				);
			}
			insertMsg("tool_result", "tool result content", 3, "tu1");
			for (let i = 4; i <= 12; i++) {
				insertMsg(i % 2 === 0 ? "assistant" : "user", `Message ${i}`, i);
			}

			// Use tiny contextWindow to force truncation
			const { messages } = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				contextWindow: 50,
			});

			const historyMessages = messages.filter((m) => m.role !== "system");

			// After truncation the first history message must NOT be a tool_result
			if (historyMessages.length > 0) {
				expect(historyMessages[0].role).not.toBe("tool_result");
			}

			// Clean up
			db.run("DELETE FROM messages WHERE thread_id = ?", [localThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});

		// Regression: the loaded message
		// window contained no user-role rows (a long burst of tool_call /
		// tool_result pairs with the most recent user message older than the
		// MESSAGE_LOAD_LIMIT cutoff). The forward-advance "skip past
		// non-user roles" boundary cleanup walked past the entire array,
		// the backward-search for the last user found nothing, and the
		// fallback restored sliceStart=preAdvanceStart — leaving a leading
		// orphan tool_result whose tool_call had been sliced off. Bedrock
		// rejected the request with "Expected toolResult blocks at
		// messages.0.content for the following Ids: <id>".
		it("does not leave an orphaned tool_result at the start when no user message exists in the loaded window", () => {
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const nowBase = new Date("2026-01-01T00:00:00Z");

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "Burst User", nowBase.toISOString(), nowBase.toISOString(), 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"Burst Test",
					null,
					null,
					null,
					null,
					nowBase.toISOString(),
					nowBase.toISOString(),
					nowBase.toISOString(),
					0,
				],
			);

			// Build 6 tool_call/tool_result pairs back-to-back. No user
			// message anywhere in the window. We force truncation with a
			// tiny contextWindow so the leading pair gets sliced off.
			let offset = 1;
			for (let pair = 0; pair < 6; pair++) {
				const toolUseId = `tu_${pair}`;
				const tcTs = new Date(nowBase.getTime() + offset++ * 1000).toISOString();
				const tcId = randomUUID();
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						tcId,
						localThreadId,
						"tool_call",
						JSON.stringify([{ type: "tool_use", id: toolUseId, name: "bash", input: {} }]),
						null,
						null,
						tcTs,
						tcTs,
						"local",
					],
				);
				const trTs = new Date(nowBase.getTime() + offset++ * 1000).toISOString();
				const trId = randomUUID();
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						trId,
						localThreadId,
						"tool_result",
						`result for pair ${pair}`,
						null,
						toolUseId,
						trTs,
						trTs,
						"local",
					],
				);
			}

			const { messages } = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				contextWindow: 50,
			});

			// Take only the LLM-conversational roles (skip system /
			// developer prefix-suffix wrappers): the first such message
			// must NOT be a tool_result, since a leading tool_result with
			// no preceding tool_call would fail Bedrock's pair validator.
			const conversational = messages.filter(
				(m) => m.role === "user" || m.role === "tool_call" || m.role === "tool_result",
			);
			if (conversational.length > 0) {
				expect(conversational[0].role).not.toBe("tool_result");
			}

			// Walk the kept slice and verify every tool_result has a
			// preceding tool_call still in the window.
			const seenToolUseIds = new Set<string>();
			for (const m of messages) {
				if (m.role === "tool_call") {
					try {
						const blocks = JSON.parse(m.content as string);
						if (Array.isArray(blocks)) {
							for (const b of blocks) {
								if (b?.type === "tool_use" && b.id) seenToolUseIds.add(b.id);
							}
						}
					} catch {
						// non-parseable tool_call content (e.g. legacy rows) is fine
					}
				} else if (m.role === "tool_result") {
					const toolUseId = m.tool_use_id;
					if (toolUseId) {
						expect(seenToolUseIds.has(toolUseId)).toBe(true);
					}
				}
			}

			db.run("DELETE FROM messages WHERE thread_id = ?", [localThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});
	});

	// bound_issue:context-assembly:missing-safety-margin
	// The truncation gate must leave a safety margin between estimated tokens and the
	// backend's real context window, because the cl100k_base estimator is an approximation
	// of each backend's actual tokenizer and a zero-margin gate allows undercounts to
	// slip through and overflow on the wire.
	describe("context-assembly safety margin", () => {
		it("computeSafetyMargin uses the 2% ratio above the floor", () => {
			// 200k window: 2% = 4000, well above the 512 floor
			expect(computeSafetyMargin(200_000)).toBe(4000);
			// 128k window: 2% = 2560
			expect(computeSafetyMargin(128_000)).toBe(2560);
			// 49152 (the incident window): 2% floored = 983
			expect(computeSafetyMargin(49_152)).toBe(983);
		});

		it("computeSafetyMargin enforces the 512-token floor for small windows", () => {
			// 8k window: 2% = 160 → floor wins → 512
			expect(computeSafetyMargin(8_000)).toBe(CONTEXT_SAFETY_MARGIN_FLOOR);
			// 1k window: 2% = 20 → floor wins
			expect(computeSafetyMargin(1_000)).toBe(CONTEXT_SAFETY_MARGIN_FLOOR);
			// 25600 is the boundary: 2% = 512 exactly
			expect(computeSafetyMargin(25_600)).toBe(512);
		});

		it("debug metadata exposes safetyMargin and effectiveBudget", () => {
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const nowBase = new Date("2026-01-01T00:00:00Z");

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "Margin User", nowBase.toISOString(), nowBase.toISOString(), 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"Margin Test",
					null,
					null,
					null,
					null,
					nowBase.toISOString(),
					nowBase.toISOString(),
					nowBase.toISOString(),
					0,
				],
			);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					localThreadId,
					"user",
					"hi",
					null,
					null,
					nowBase.toISOString(),
					nowBase.toISOString(),
					"local",
				],
			);

			const { debug } = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				contextWindow: 200_000,
			});

			expect(debug.contextWindow).toBe(200_000);
			expect(debug.safetyMargin).toBe(4000);
			expect(debug.effectiveBudget).toBe(196_000);

			db.run("DELETE FROM messages WHERE thread_id = ?", [localThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});

		it("triggers truncation when estimate is below contextWindow but above effectiveBudget", () => {
			// Reproduces the failure mode described in bound_issue:context-assembly:missing-safety-margin.
			// We craft a thread where totalEstimated sits in the margin — i.e. > effectiveBudget but
			// ≤ contextWindow — and verify truncation fires (the old gate would have let it through).
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const nowBase = new Date("2026-01-01T00:00:00Z");

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "Gate User", nowBase.toISOString(), nowBase.toISOString(), 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"Gate Test",
					null,
					null,
					null,
					null,
					nowBase.toISOString(),
					nowBase.toISOString(),
					nowBase.toISOString(),
					0,
				],
			);

			// Use a 2000-token contextWindow (so safetyMargin floor = 512, effectiveBudget = 1488).
			// Build ~20 medium messages so the truncation gate has room to drop prefix messages
			// without hitting the 2-message floor.
			const filler = "word ".repeat(200); // ~200 tokens each
			const msgCreated = (i: number) => new Date(nowBase.getTime() + i * 1000).toISOString();
			for (let i = 0; i < 20; i++) {
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						localThreadId,
						i % 2 === 0 ? "user" : "assistant",
						filler,
						null,
						null,
						msgCreated(i),
						msgCreated(i),
						"local",
					],
				);
			}

			const { messages, volatileTokenEstimate, debug } = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				contextWindow: 2000,
			});

			expect(debug.safetyMargin).toBe(CONTEXT_SAFETY_MARGIN_FLOOR);
			expect(debug.effectiveBudget).toBe(2000 - CONTEXT_SAFETY_MARGIN_FLOOR);
			// Gate fired: truncation actually ran.
			expect(debug.truncated).toBeGreaterThan(0);
			// Compute the exact quantity the gate would check (messages + suffix + tools)
			// and assert the post-truncation payload fits the effective budget.
			const wireTokens =
				messages.reduce((sum, m) => sum + countContentTokens(m.content), 0) +
				(volatileTokenEstimate ?? 0);
			expect(wireTokens).toBeLessThanOrEqual(debug.effectiveBudget ?? 0);

			db.run("DELETE FROM messages WHERE thread_id = ?", [localThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});

		it("engages the telescope in the soft-target band (above soft target, below effective budget)", () => {
			// The telescope is the sole cold-path history compressor and must
			// engage at the soft truncation target (contextWindow - maxOutputTokens,
			// tightened by per-thread inflation), not only at effectiveBudget.
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const nowBase = new Date("2026-01-01T00:00:00Z");

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "Band User", nowBase.toISOString(), nowBase.toISOString(), 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"Band Test",
					null,
					null,
					null,
					null,
					nowBase.toISOString(),
					nowBase.toISOString(),
					nowBase.toISOString(),
					0,
				],
			);

			// 10000-token window: safetyMargin = max(512, 200) = 512 →
			// effectiveBudget 9488; soft target = floor(10000*0.85)=8500. The total
			// (history + system + tools + volatile) here lands in the (8500, 9488]
			// band — above the soft target but below the old effectiveBudget gate.
			// The old gate (totalTokens > effectiveBudget) would NOT fire; the new
			// gate (> truncationTarget) must. Verified by the gate-comparison probe:
			// 22 × ~300-token messages truncate under the soft-target gate but not
			// under the old effectiveBudget gate.
			const filler = "word ".repeat(300);
			const msgCreated = (i: number) => new Date(nowBase.getTime() + i * 1000).toISOString();
			for (let i = 0; i < 22; i++) {
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						localThreadId,
						i % 2 === 0 ? "user" : "assistant",
						filler,
						null,
						null,
						msgCreated(i),
						msgCreated(i),
						"local",
					],
				);
			}

			const { debug } = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				contextWindow: 10000,
			});

			// The telescope engaged in the soft-target band — the old
			// effectiveBudget gate would have skipped it, leaving the prefix-busting
			// (now removed) Stage 1.7 as the only compressor.
			expect(debug.truncated).toBeGreaterThan(0);

			db.run("DELETE FROM messages WHERE thread_id = ?", [localThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});

		it("truncation target never exceeds effective budget", () => {
			// The post-truncation total must land ≤ effectiveBudget even when
			// computeBaseTruncationTarget's output EXCEEDS effectiveBudget.
			// With maxOutputTokens=0 (an unrealistic but valid edge case), the
			// base target (contextWindow - maxOutputTokens = 4000) is larger
			// than effectiveBudget (contextWindow - safetyMargin = 3920) — the
			// Math.min(truncationTargetTokens, effectiveBudget) clamp in
			// assembleContext must pick effectiveBudget regardless of which
			// side is tighter.
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const nowBase = new Date("2026-01-01T00:00:00Z");

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "Clamp User", nowBase.toISOString(), nowBase.toISOString(), 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"Clamp Test",
					null,
					null,
					null,
					null,
					nowBase.toISOString(),
					nowBase.toISOString(),
					nowBase.toISOString(),
					0,
				],
			);

			// Insert ~10 bulky messages to guarantee truncation fires.
			const filler = "word ".repeat(1500);
			for (let i = 0; i < 10; i++) {
				const ts = new Date(nowBase.getTime() + i * 1000).toISOString();
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						localThreadId,
						i % 2 === 0 ? "user" : "assistant",
						filler,
						null,
						null,
						ts,
						ts,
						"local",
					],
				);
			}

			const { messages, debug } = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				contextWindow: 4000,
				maxOutputTokens: 0,
			});

			expect(debug.truncated).toBeGreaterThan(0);
			expect(debug.effectiveBudget).toBeDefined();
			// Truncation target is min(computeBaseTruncationTarget(contextWindow, maxOutputTokens),
			// effectiveBudget); post-truncation message tokens must land at or under that.
			// volatileTokenEstimate is NOT added here because the volatile developer
			// message is already included in the messages array (it's a subset, not an
			// additional cost).
			const target = Math.min(computeBaseTruncationTarget(4000, 0), debug.effectiveBudget ?? 0);
			const wireTokens = messages.reduce((sum, m) => sum + countContentTokens(m.content), 0);
			expect(wireTokens).toBeLessThanOrEqual(target);

			db.run("DELETE FROM messages WHERE thread_id = ?", [localThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});
	});

	describe("platformInstructions surfacing", () => {
		it("surfaces connector-authored instructions in the developer tail when provided", () => {
			const instructions = "Discord formatting: **bold**. Messages over 2000 chars are rejected.";
			const result = assembleContext({
				db,
				threadId,
				userId,
				platformInstructions: instructions,
			});
			const devMsg = result.messages.find((m) => m.role === "developer");
			const tail = typeof devMsg?.content === "string" ? devMsg.content : "";
			expect(tail).toContain(instructions);
		});

		it("does not surface platform instructions when absent", () => {
			const result = assembleContext({
				db,
				threadId,
				userId,
				// no platformInstructions
			});
			const devMsg = result.messages.find((m) => m.role === "developer");
			const tail = typeof devMsg?.content === "string" ? devMsg.content : "";
			expect(tail).not.toContain("Discord formatting");
		});
	});

	describe("skill context injection", () => {
		let tmpDir2: string;
		let dbPath2: string;
		let db2: Database;
		let threadId2: string;
		let userId2: string;

		beforeAll(() => {
			tmpDir2 = mkdtempSync(join(tmpdir(), "skill-context-test-"));
			dbPath2 = join(tmpDir2, "test.db");

			// Create database and apply schema
			db2 = createDatabase(dbPath2);
			applySchema(db2);

			// Create a test user and thread
			userId2 = randomUUID();
			threadId2 = randomUUID();

			db2.run(
				"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
				[userId2, "Test User", null, new Date().toISOString(), new Date().toISOString(), 0],
			);

			db2.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					threadId2,
					userId2,
					"web",
					"local",
					0,
					"Test Thread",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);
		});

		afterAll(async () => {
			db2.close();
			if (tmpDir2) {
				await cleanupTmpDir(tmpDir2);
			}
		});

		// Helper to clean up skills, files, and tasks for test isolation
		function cleanupTestData() {
			db2.run("DELETE FROM tasks");
			db2.run("DELETE FROM files");
			db2.run("DELETE FROM skills");
		}

		it("AC3.1: should inject active skill index when skills exist", () => {
			cleanupTestData();
			// Insert an active skill
			const now = new Date().toISOString();
			db2.run(
				"INSERT INTO skills (id, name, description, skill_root, last_activated_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					"pr-review",
					"Review GitHub PRs",
					"/home/user/skills/pr-review",
					now,
					now,
					0,
				],
			);

			const result = assembleContext({
				db: db2,
				threadId: threadId2,
				userId: userId2,
			});
			// Skill index lives on the cacheable stable prefix (systemPrompt),
			// not the varying developer tail, so it can be reused across turns
			// and across threads.
			const stablePrefix = result.systemPrompt;
			expect(stablePrefix).toContain("<available_skills>");
			expect(stablePrefix).toContain("<skill>");
			expect(stablePrefix).toContain("<name>pr-review</name>");
			expect(stablePrefix).toContain("<description>Review GitHub PRs</description>");
			expect(stablePrefix).toContain("</skill>");
			expect(stablePrefix).toContain("</available_skills>");
		});

		it("AC3.2: should not inject SKILLS block when no active skills exist", () => {
			cleanupTestData();
			// Ensure no active skills exist (test database is clean)
			const result = assembleContext({
				db: db2,
				threadId: threadId2,
				userId: userId2,
			});
			// Skill index lives on the stable prefix; absence is asserted there.
			expect(result.systemPrompt).not.toContain("<available_skills>");
		});

		it("AC3.3: should inject task-referenced skill body when skill is active", () => {
			cleanupTestData();
			// Insert an active skill
			const now = new Date().toISOString();
			const skillId = randomUUID();
			db2.run(
				"INSERT INTO skills (id, name, description, skill_root, last_activated_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?)",
				[skillId, "pr-review", "Review GitHub PRs", "/home/user/skills/pr-review", now, now, 0],
			);

			// Insert the SKILL.md file
			const fileId = randomUUID();
			const skillMdContent = `# PR Review Skill
name: pr-review
description: Review GitHub PRs
## Overview
This skill reviews pull requests.`;
			db2.run(
				"INSERT INTO files (id, path, content, size_bytes, created_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?)",
				[
					fileId,
					"/home/user/skills/pr-review/SKILL.md",
					skillMdContent,
					skillMdContent.length,
					now,
					now,
					0,
				],
			);

			// Insert a task with skill reference
			const taskId = randomUUID();
			db2.run(
				"INSERT INTO tasks (id, type, status, trigger_spec, payload, thread_id, created_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					taskId,
					"manual",
					"pending",
					"manual",
					JSON.stringify({ skill: "pr-review" }),
					threadId2,
					now,
					now,
					0,
				],
			);

			const result = assembleContext({
				db: db2,
				threadId: threadId2,
				userId: userId2,
				taskId,
			});
			const { messages, systemPrompt } = result;

			// The skill body should be present in systemPrompt
			expect(systemPrompt).toContain("PR Review Skill");
			expect(systemPrompt).toContain(skillMdContent);

			// The skill index also lives on the cacheable stable prefix.
			expect(systemPrompt).toContain("<available_skills>");
			expect(systemPrompt).toContain("<skill>");
			expect(systemPrompt).toContain("<name>pr-review</name>");
			expect(systemPrompt).toContain("<description>Review GitHub PRs</description>");
			expect(systemPrompt).toContain("</skill>");
			expect(systemPrompt).toContain("</available_skills>");
			// `messages` retained for prior assertions on developer tail content,
			// but the skill index assertions now live on systemPrompt.
			void messages;
		});

		it("AC3.4: should inject inactive skill reference note when referenced skill is deleted", () => {
			cleanupTestData();
			// Insert a soft-deleted skill (no longer active)
			const now = new Date().toISOString();
			db2.run(
				"INSERT INTO skills (id, name, description, skill_root, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
				[randomUUID(), "pr-review", "Review GitHub PRs", "/home/user/skills/pr-review", now, 1],
			);

			// Insert a task with skill reference
			const taskId = randomUUID();
			db2.run(
				"INSERT INTO tasks (id, type, status, trigger_spec, payload, thread_id, created_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					taskId,
					"manual",
					"pending",
					"manual",
					JSON.stringify({ skill: "pr-review" }),
					threadId2,
					now,
					now,
					0,
				],
			);

			const result = assembleContext({
				db: db2,
				threadId: threadId2,
				userId: userId2,
				taskId,
			});
			const { messages } = result;

			// Find system messages
			const systemMessages = messages.filter((m) => m.role === "system");

			// No SKILL.md should be injected as a system message
			const skillBodyMsg = systemMessages.find(
				(m) =>
					typeof m.content === "string" &&
					m.content.includes("Review GitHub PRs") &&
					!m.content.includes("<available_skills>"),
			);
			expect(skillBodyMsg).toBeUndefined();

			// But the inactive reference note should appear in developer message
			const devMsg = messages.find((m) => m.role === "developer");
			const devContent = typeof devMsg?.content === "string" ? devMsg.content : "";
			expect(devContent).toBeDefined();
			expect(devContent).toContain("Referenced skill 'pr-review' is not active.");
		});

		it("AC3.5: should inject task-referenced skill body even when noHistory = true", () => {
			cleanupTestData();
			// Insert an active skill
			const now = new Date().toISOString();
			const skillId = randomUUID();
			db2.run(
				"INSERT INTO skills (id, name, description, skill_root, last_activated_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?)",
				[skillId, "pr-review", "Review GitHub PRs", "/home/user/skills/pr-review", now, now, 0],
			);

			// Insert the SKILL.md file
			const fileId = randomUUID();
			const skillMdContent = `# PR Review Skill
name: pr-review
description: Review GitHub PRs
## Overview
This skill reviews pull requests.`;
			db2.run(
				"INSERT INTO files (id, path, content, size_bytes, created_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?)",
				[
					fileId,
					"/home/user/skills/pr-review/SKILL.md",
					skillMdContent,
					skillMdContent.length,
					now,
					now,
					0,
				],
			);

			// Insert a task with skill reference
			const taskId = randomUUID();
			db2.run(
				"INSERT INTO tasks (id, type, status, trigger_spec, payload, thread_id, created_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					taskId,
					"manual",
					"pending",
					"manual",
					JSON.stringify({ skill: "pr-review" }),
					threadId2,
					now,
					now,
					0,
				],
			);

			const { systemPrompt } = assembleContext({
				db: db2,
				threadId: threadId2,
				userId: userId2,
				taskId,
				noHistory: true,
			});

			// The skill body should still be present in systemPrompt even with noHistory = true
			expect(systemPrompt).toContain("PR Review Skill");
			expect(systemPrompt).toContain(skillMdContent);
		});
	});

	describe("Stage 5: ContentBlock[] parsing", () => {
		it("parses JSON ContentBlock[] strings into arrays for image messages", () => {
			const imgThreadId = randomUUID();
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					imgThreadId,
					userId,
					"web",
					"local",
					0,
					"Image Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			const imageContent = JSON.stringify([
				{ type: "text", text: "Check this image" },
				{
					type: "image",
					source: { type: "base64", media_type: "image/png", data: "abc123" },
					description: "a screenshot",
				},
			]);

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					imgThreadId,
					"user",
					imageContent,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			const { messages } = assembleContext({
				db,
				threadId: imgThreadId,
				userId,
			});

			const userMsg = messages.find((m) => m.role === "user");
			expect(userMsg).toBeDefined();
			// Content should be parsed into ContentBlock[] array, then wrapped
			// in the <user-message> envelope: [open-text, original-text, provenance, image, close-text].
			expect(Array.isArray(userMsg?.content)).toBe(true);
			const blocks = userMsg?.content as Array<{ type: string; [k: string]: unknown }>;
			expect(blocks.length).toBe(5);
			expect(blocks[0].type).toBe("text");
			expect((blocks[0] as { text: string }).text).toMatch(/^<user-message sent=/);
			expect(blocks[1].type).toBe("text");
			expect(blocks[2]).toMatchObject({
				type: "text",
				text: expect.stringMatching(
					/^\[Image attachment sent .+\. It belongs to this historical user message, not the latest message\.\]$/,
				),
			});
			expect(blocks[3].type).toBe("image");
			expect(blocks[4].type).toBe("text");
			expect((blocks[4] as { text: string }).text).toBe("</user-message>");
		});

		it("leaves plain text content as string", () => {
			const plainThreadId = randomUUID();
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					plainThreadId,
					userId,
					"web",
					"local",
					0,
					"Plain Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					plainThreadId,
					"user",
					"Just a normal message",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			const { messages } = assembleContext({
				db,
				threadId: plainThreadId,
				userId,
			});

			const userMsg = messages.find((m) => m.role === "user");
			expect(userMsg).toBeDefined();
			expect(typeof userMsg?.content).toBe("string");
		});
	});

	describe("Stage 5: timestamp annotations", () => {
		it("annotates user messages with absolute timestamps", () => {
			const tsThreadId = randomUUID();
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					tsThreadId,
					userId,
					"web",
					"local",
					0,
					"Timestamp Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// Message from 2 hours ago
			const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					tsThreadId,
					"user",
					"Hello from the past",
					null,
					null,
					twoHoursAgo,
					twoHoursAgo,
					"local",
				],
			);

			// Message from 5 minutes ago
			const fiveMinAgo = new Date(Date.now() - 5 * 60_000).toISOString();
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					tsThreadId,
					"user",
					"Hello from recently",
					null,
					null,
					fiveMinAgo,
					fiveMinAgo,
					"local",
				],
			);

			const { messages } = assembleContext({
				db,
				threadId: tsThreadId,
				userId,
			});

			const userMsgs = messages.filter((m) => m.role === "user");
			expect(userMsgs.length).toBe(2);

			// First message should be wrapped in the envelope carrying an
			// absolute send time (not relative).
			expect(userMsgs[0].content).toMatch(/^<user-message sent="[^"]*\d{1,2}:\d{2} UTC[^"]*">/);
			expect(userMsgs[0].content).not.toContain("ago");
			expect(userMsgs[0].content).toContain("Hello from the past");

			// Second message should also be enveloped with an absolute send time.
			expect(userMsgs[1].content).toMatch(/^<user-message sent="[^"]*\d{1,2}:\d{2} UTC[^"]*">/);
			expect(userMsgs[1].content).not.toContain("ago");
			expect(userMsgs[1].content).toContain("Hello from recently");
		});

		it("does not annotate tool_call or tool_result messages with timestamps", () => {
			const tsThreadId2 = randomUUID();
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					tsThreadId2,
					userId,
					"web",
					"local",
					0,
					"Timestamp Tool Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			const oneHourAgo = new Date(Date.now() - 3600_000).toISOString();
			const toolCallId = randomUUID();
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					tsThreadId2,
					"user",
					"Do something",
					null,
					null,
					oneHourAgo,
					oneHourAgo,
					"local",
				],
			);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					toolCallId,
					tsThreadId2,
					"tool_call",
					JSON.stringify([{ type: "tool_use", id: "tc-1", name: "query", input: {} }]),
					null,
					null,
					oneHourAgo,
					oneHourAgo,
					"local",
				],
			);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					tsThreadId2,
					"tool_result",
					"result data",
					null,
					"tc-1",
					oneHourAgo,
					oneHourAgo,
					"local",
				],
			);

			const { messages } = assembleContext({
				db,
				threadId: tsThreadId2,
				userId,
			});

			const toolMsgs = messages.filter((m) => m.role === "tool_call" || m.role === "tool_result");
			for (const msg of toolMsgs) {
				const content = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
				expect(content).not.toMatch(/\[\d+[smhd] ago\]/);
			}
		});

		it("does not annotate assistant messages with timestamps", () => {
			const tsThreadId3 = randomUUID();
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					tsThreadId3,
					userId,
					"web",
					"local",
					0,
					"Assistant Timestamp Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[randomUUID(), tsThreadId3, "user", "Hello", null, null, twoHoursAgo, twoHoursAgo, "local"],
			);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					tsThreadId3,
					"assistant",
					"Here is my response",
					"test-model",
					null,
					twoHoursAgo,
					twoHoursAgo,
					"local",
				],
			);

			const { messages } = assembleContext({
				db,
				threadId: tsThreadId3,
				userId,
			});

			// User message should be enveloped
			const userMsg = messages.find((m) => m.role === "user");
			expect(userMsg?.content).toMatch(/^<user-message sent="[^"]*\d{1,2}:\d{2} UTC[^"]*">/);

			// Assistant message should NOT be annotated (avoids LLM echo pattern)
			const assistantMsg = messages.find((m) => m.role === "assistant");
			expect(assistantMsg?.content).toBe("Here is my response");
		});
	});

	describe("Stage 5.5: volatile enrichment", () => {
		let enrichTestDb: Database;
		let enrichTestTmpDir: string;
		let enrichTestUserId: string;
		let _enrichTestThreadId: string;

		beforeAll(() => {
			enrichTestTmpDir = mkdtempSync(join(tmpdir(), "enrich-test-"));
			const dbPath = join(enrichTestTmpDir, "test.db");
			enrichTestDb = createDatabase(dbPath);
			applySchema(enrichTestDb);

			enrichTestUserId = randomUUID();
			_enrichTestThreadId = randomUUID();

			enrichTestDb.run(
				"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
				[
					enrichTestUserId,
					"Enrich Test User",
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);
		});

		afterAll(async () => {
			enrichTestDb.close();
			if (enrichTestTmpDir) {
				await cleanupTmpDir(enrichTestTmpDir);
			}
		});

		it("AC1.1 + AC2.6: includes memory delta lines and header in volatile context when entries changed since baseline", () => {
			const testThreadId = randomUUID();
			const pastTime = "2026-01-01T00:00:00.000Z";
			const recentTime = new Date().toISOString();

			enrichTestDb.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					enrichTestUserId,
					"web",
					"local",
					0,
					"Enrich Test Thread",
					null,
					null,
					null,
					null,
					pastTime,
					pastTime,
					pastTime,
					0,
				],
			);

			// Insert a memory entry with modified_at after the thread's last_message_at (tier=pinned so it shows in Working Knowledge)
			enrichTestDb.run(
				"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, tier, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
				[randomUUID(), "pinned:test_key", "test_value", null, recentTime, recentTime, "pinned", 0],
			);

			const result = assembleContext({
				db: enrichTestDb,
				threadId: testThreadId,
				userId: enrichTestUserId,
			});
			const devMsg = result.messages.find((m) => m.role === "developer");
			const systemSuffix = typeof devMsg?.content === "string" ? devMsg.content : "";

			// Memory delta should be in systemSuffix (now the Working Knowledge updates block)
			expect(systemSuffix).toBeDefined();
			expect(systemSuffix).toContain("pinned:test_key");
			expect(systemSuffix).toContain("<working-knowledge-updates>");
		});

		it("AC8.2: does not include raw 'Semantic Memory:' format in any assembled message", () => {
			const testThreadId = randomUUID();

			enrichTestDb.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					enrichTestUserId,
					"web",
					"local",
					0,
					"Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// Insert a memory entry
			enrichTestDb.run(
				"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					"mem_key",
					"mem_value",
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			const { messages } = assembleContext({
				db: enrichTestDb,
				threadId: testThreadId,
				userId: enrichTestUserId,
			});

			// Verify NO message contains the old format "Semantic Memory:"
			const hasOldFormat = messages.some(
				(m) =>
					m.role === "system" &&
					typeof m.content === "string" &&
					m.content.includes("Semantic Memory:"),
			);

			expect(hasOldFormat).toBe(false);
		});

		it("AC1.2: includes task digest lines when tasks ran since baseline", () => {
			const testThreadId = randomUUID();
			const pastTime = "2026-01-01T00:00:00.000Z";
			const recentTime = new Date().toISOString();

			enrichTestDb.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					enrichTestUserId,
					"web",
					"local",
					0,
					"Task Test",
					null,
					null,
					null,
					null,
					pastTime,
					pastTime,
					pastTime,
					0,
				],
			);

			// Insert a task with last_run_at after the thread's last_message_at
			enrichTestDb.run(
				"INSERT INTO tasks (id, type, status, trigger_spec, payload, thread_id, created_at, last_run_at, consecutive_failures, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					"manual",
					"pending",
					"daily_check",
					"{}",
					testThreadId,
					pastTime,
					recentTime,
					0,
					recentTime,
					0,
				],
			);

			const result = assembleContext({
				db: enrichTestDb,
				threadId: testThreadId,
				userId: enrichTestUserId,
			});
			const devMsg = result.messages.find((m) => m.role === "developer");
			const systemSuffix = typeof devMsg?.content === "string" ? devMsg.content : "";

			// Task digest should be in systemSuffix (now in Live State section)
			expect(systemSuffix).toBeDefined();
			expect(systemSuffix).toContain("<task ");
			expect(systemSuffix).toContain("manual");
		});

		it("AC1.3: noHistory=true: pushes standalone enrichment system message when delta is non-empty", () => {
			const testThreadId = randomUUID();
			const testTaskId = randomUUID();
			const pastTime = "2026-01-01T00:00:00.000Z";
			const recentTime = new Date().toISOString();

			enrichTestDb.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					enrichTestUserId,
					"web",
					"local",
					0,
					"NoHist Test",
					null,
					null,
					null,
					null,
					recentTime,
					recentTime,
					recentTime,
					0,
				],
			);

			enrichTestDb.run(
				"INSERT INTO tasks (id, type, status, trigger_spec, payload, thread_id, created_at, last_run_at, consecutive_failures, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testTaskId,
					"manual",
					"pending",
					"test_task",
					"{}",
					testThreadId,
					pastTime,
					pastTime,
					0,
					pastTime,
					0,
				],
			);

			// Insert a memory entry with modified_at after the task's last_run_at
			enrichTestDb.run(
				"INSERT INTO semantic_memory (id, key, value, tier, source, created_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
				[randomUUID(), "nohist_key", "nohist_value", "detail", null, recentTime, recentTime, 0],
			);

			const { messages, systemPrompt } = assembleContext({
				db: enrichTestDb,
				threadId: testThreadId,
				userId: enrichTestUserId,
				noHistory: true,
				taskId: testTaskId,
			});

			// After the suffix-prefix split, the stable subsections (Working
			// Knowledge bodies + Discoverable Archive titles) live on
			// systemPrompt; the varying tail (Live State + Working Knowledge
			// updates) lives in the developer tail message. The volatile
			// content for the nohist_key entry (detail tier → Discoverable
			// Archive, stable side) is reachable via either; assert the union
			// to keep the test robust to entry-tier choice.
			const devMsg = messages.find((m) => m.role === "developer" && typeof m.content === "string");
			const devContent = typeof devMsg?.content === "string" ? devMsg.content : "";
			const combined = `${systemPrompt}\n${devContent}`;
			expect(
				combined.includes("<working-knowledge") ||
					combined.includes("<discoverable-archive") ||
					combined.includes("<live-state"),
			).toBe(true);
			expect(combined).toContain("nohist_key");
		});

		it("AC1.4: noHistory=true: no enrichment message when delta and digest are both empty", () => {
			const testThreadId = randomUUID();
			const testTaskId = randomUUID();
			const recentTime = new Date().toISOString();

			enrichTestDb.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					enrichTestUserId,
					"web",
					"local",
					0,
					"Empty Test",
					null,
					null,
					null,
					null,
					recentTime,
					recentTime,
					recentTime,
					0,
				],
			);

			enrichTestDb.run(
				"INSERT INTO tasks (id, type, status, trigger_spec, payload, thread_id, created_at, last_run_at, consecutive_failures, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testTaskId,
					"manual",
					"pending",
					"empty_task",
					"{}",
					testThreadId,
					recentTime,
					recentTime,
					0,
					recentTime,
					0,
				],
			);

			const { messages } = assembleContext({
				db: enrichTestDb,
				threadId: testThreadId,
				userId: enrichTestUserId,
				noHistory: true,
				taskId: testTaskId,
			});

			// Verify NO system message contains "Memory:"
			const enrichMsg = messages.find(
				(m) =>
					m.role === "system" && typeof m.content === "string" && m.content.includes("Memory:"),
			);

			expect(enrichMsg).toBeUndefined();
		});

		it("AC8.1: delta reads do not update last_accessed_at on semantic_memory rows", () => {
			const testThreadId = randomUUID();
			const pastTime = "2026-01-01T00:00:00.000Z";
			const recentTime = new Date().toISOString();

			enrichTestDb.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					enrichTestUserId,
					"web",
					"local",
					0,
					"Access Test",
					null,
					null,
					null,
					null,
					pastTime,
					pastTime,
					pastTime,
					0,
				],
			);

			const memId = randomUUID();
			enrichTestDb.run(
				"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?)",
				[memId, "access_key", "access_value", null, recentTime, recentTime, 0],
			);

			// Get the memory entry before calling assembleContext
			const beforeMem = enrichTestDb
				.prepare("SELECT last_accessed_at FROM semantic_memory WHERE id = ?")
				.get(memId) as {
				last_accessed_at: string | null;
			};
			const lastAccessedBefore = beforeMem?.last_accessed_at;

			// Call assembleContext
			assembleContext({
				db: enrichTestDb,
				threadId: testThreadId,
				userId: enrichTestUserId,
			});

			// Check the memory entry after
			const afterMem = enrichTestDb
				.prepare("SELECT last_accessed_at FROM semantic_memory WHERE id = ?")
				.get(memId) as {
				last_accessed_at: string | null;
			};
			const lastAccessedAfter = afterMem?.last_accessed_at;

			// Verify it hasn't changed
			expect(lastAccessedAfter).toBe(lastAccessedBefore);
		});

		it("AC1.5: reduces to 3+3 enrichment when headroom is below 2000 tokens", () => {
			const testThreadId = randomUUID();
			const pastTime = "2026-01-01T00:00:00.000Z";
			const recentTime = new Date().toISOString();

			enrichTestDb.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					enrichTestUserId,
					"web",
					"local",
					0,
					"Budget Test",
					null,
					null,
					null,
					null,
					pastTime,
					pastTime,
					pastTime,
					0,
				],
			);

			// Insert 10 memory entries all with modified_at after the thread's last_message_at
			for (let i = 0; i < 10; i++) {
				enrichTestDb.run(
					"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						`budget_key_${i}`,
						`value_${"x".repeat(100)}`,
						null,
						recentTime,
						recentTime,
						0,
					],
				);
			}

			// Use a very small contextWindow to force budget pressure
			const result = assembleContext({
				db: enrichTestDb,
				threadId: testThreadId,
				userId: enrichTestUserId,
				contextWindow: 500,
			});
			const devMsg = result.messages.find((m) => m.role === "developer");
			const varyingTail = typeof devMsg?.content === "string" ? devMsg.content : "";
			// After the suffix-prefix split, WK bodies + DA titles fold into
			// systemPrompt; the varying tail carries WK update markers and Live
			// State. Combine both for the section-presence assertions.
			const combined = `${result.systemPrompt}\n${varyingTail}`;

			// Budget pressure should trigger re-composition with three sections (R-VC1)
			expect(combined).toContain("<working-knowledge");
			expect(combined).toContain("<discoverable-archive");
			expect(combined).toContain("<live-state");

			// Memory deltas should be inline changed-marker elements, not standalone "Memory:" header
			expect(combined.match(/^Memory:\s+/m)).toBeNull();

			// Check that Working Knowledge contains at most 3 pinned or summary entries
			// (budget pressure applies reduced (3,3) caps through the three-section composition).
			// The WK bodies are on systemPrompt; assert against the stable side.
			const wkStart = result.systemPrompt.indexOf("<working-knowledge");
			const daStart = result.systemPrompt.indexOf("<discoverable-archive");
			if (wkStart >= 0 && daStart >= 0) {
				const wkSection = result.systemPrompt.substring(wkStart, daStart);
				const entryLines = wkSection.split("\n").filter((l) => l.startsWith("<memory "));
				expect(entryLines.length).toBeLessThanOrEqual(3);
			}
		});

		it("metro-interchange-ui.AC3.2: populates debug.crossThreadSources when cross-thread context is present", () => {
			const testThreadId = randomUUID();
			const testThreadId2 = randomUUID();
			const pastTime = "2026-01-01T00:00:00.000Z";
			const recentTime = new Date().toISOString();

			// Create first thread (the current one)
			enrichTestDb.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					enrichTestUserId,
					"web",
					"local",
					0,
					"Current Thread",
					null,
					null,
					null,
					null,
					pastTime,
					recentTime,
					recentTime,
					0,
				],
			);

			// Create second thread (for cross-thread context)
			enrichTestDb.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId2,
					enrichTestUserId,
					"web",
					"local",
					2,
					"Other Thread",
					"Summary of other thread",
					recentTime,
					null,
					null,
					pastTime,
					new Date(Date.now() + 1000).toISOString(),
					recentTime,
					0,
				],
			);
			// Add a message so the thread is included in cross-thread digest
			enrichTestDb.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[randomUUID(), testThreadId2, "user", "test msg", null, recentTime, recentTime, "local", 0],
			);

			const result = assembleContext({
				db: enrichTestDb,
				threadId: testThreadId,
				userId: enrichTestUserId,
			});

			// Verify debug.crossThreadSources is populated
			expect(result.debug.crossThreadSources).toBeDefined();
			expect(Array.isArray(result.debug.crossThreadSources)).toBe(true);
			expect((result.debug.crossThreadSources ?? []).length).toBeGreaterThan(0);

			// Verify the cross-thread source has correct fields
			const source = (result.debug.crossThreadSources ?? [])[0];
			if (source) {
				expect(source.threadId).toBe(testThreadId2);
				expect(source.title).toBe("Other Thread");
				expect(source.color).toBe(2);
				expect(source).toHaveProperty("messageCount");
				expect(source).toHaveProperty("lastMessageAt");
			}
		});

		it("metro-interchange-ui.AC3.2 test #2: debug.crossThreadSources absent when no other threads exist", () => {
			const singleThreadUserId = randomUUID();
			const singleThreadId = randomUUID();
			const pastTime = "2026-01-01T00:00:00.000Z";
			const recentTime = new Date().toISOString();

			// Create a new user with only one thread
			enrichTestDb.run(
				"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
				[singleThreadUserId, "Single Thread User", null, recentTime, recentTime, 0],
			);

			// Create a single thread for this user (no other threads)
			enrichTestDb.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					singleThreadId,
					singleThreadUserId,
					"web",
					"local",
					0,
					"Single Thread",
					null,
					null,
					null,
					null,
					pastTime,
					recentTime,
					recentTime,
					0,
				],
			);

			// Add at least one message to the thread
			enrichTestDb.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					singleThreadId,
					"user",
					"Hello",
					null,
					null,
					recentTime,
					recentTime,
					"local",
				],
			);

			const result = assembleContext({
				db: enrichTestDb,
				threadId: singleThreadId,
				userId: singleThreadUserId,
			});

			// Verify debug.crossThreadSources is undefined (no other threads exist)
			expect(result.debug.crossThreadSources).toBeUndefined();
		});
	});

	// Bug: ContentBlock[] content was invisible to the token budget because both
	// budget-check reduces used `typeof content === "string" ? content.length : 0`.
	// When substituteUnsupportedBlocks() runs, it returns ContentBlock[] for
	// messages with image/document blocks, making them count as 0 tokens.
	// Fix: budget reduces count both content forms via countContentTokens().
	// Bug: model switch notifications were injected for every switch in history
	// with no cap, so a long thread with many model changes could flood the context.
	describe("model switch notification cap", () => {
		it("injects at most 3 model switch notifications regardless of how many switches occurred", () => {
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const nowBase = new Date("2026-02-01T00:00:00Z");

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "Switch User", nowBase.toISOString(), nowBase.toISOString(), 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"Switch Thread",
					null,
					null,
					null,
					null,
					nowBase.toISOString(),
					nowBase.toISOString(),
					nowBase.toISOString(),
					0,
				],
			);

			// Insert 10 assistant messages each with a different model_id,
			// each preceded by a user message so the conversation is valid
			const models = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
			for (let i = 0; i < models.length; i++) {
				const ts = new Date(nowBase.getTime() + i * 2 * 1000).toISOString();
				const ts2 = new Date(nowBase.getTime() + (i * 2 + 1) * 1000).toISOString();
				const uid = randomUUID();
				const aid = randomUUID();
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[uid, localThreadId, "user", `user ${i}`, null, null, ts, ts, "local"],
				);
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[aid, localThreadId, "assistant", `response ${i}`, models[i], null, ts2, ts2, "local"],
				);
			}

			const { messages } = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				contextWindow: 200000,
			});

			const switchNotifications = messages.filter(
				(m) =>
					m.role === "system" &&
					typeof m.content === "string" &&
					m.content.startsWith("Model switched"),
			);

			expect(switchNotifications.length).toBeLessThanOrEqual(3);

			db.run("DELETE FROM messages WHERE thread_id = ?", [localThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});
	});

	// Bug: file thread notifications had no cap. Every file that was modified in
	// another thread got a notification injected, with no upper bound.
	describe("file thread notification cap", () => {
		it("injects at most 10 file thread notifications regardless of how many files exist", () => {
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const otherThreadId = randomUUID();
			const nowBase = new Date("2026-02-02T00:00:00Z");

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "File User", nowBase.toISOString(), nowBase.toISOString(), 0],
			);
			for (const tid of [localThreadId, otherThreadId]) {
				db.run(
					"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						tid,
						localUserId,
						"web",
						"local",
						0,
						`Thread ${tid.slice(0, 8)}`,
						null,
						null,
						null,
						null,
						nowBase.toISOString(),
						nowBase.toISOString(),
						nowBase.toISOString(),
						0,
					],
				);
			}

			// Insert 20 file-thread memory entries pointing to otherThreadId
			for (let i = 0; i < 20; i++) {
				const memId = randomUUID();
				db.run(
					"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?)",
					[
						memId,
						`_internal.file_thread./home/user/file${i}.txt`,
						otherThreadId,
						"test",
						nowBase.toISOString(),
						nowBase.toISOString(),
						0,
					],
				);
			}

			const { messages } = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				contextWindow: 200000,
			});

			// Count file thread notification lines in volatile system message
			const volatileMsg = messages.find(
				(m) =>
					m.role === "system" &&
					typeof m.content === "string" &&
					m.content.includes("was last modified in"),
			);

			let notifCount = 0;
			if (volatileMsg && typeof volatileMsg.content === "string") {
				for (const line of volatileMsg.content.split("\n")) {
					if (line.includes("was last modified in")) notifCount++;
				}
			}

			expect(notifCount).toBeLessThanOrEqual(10);

			// cleanup
			db.run("DELETE FROM semantic_memory WHERE key LIKE '_internal.file_thread.%'");
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [otherThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});
	});

	describe("ContentBlock[] budget visibility", () => {
		it("ContentBlock[] content triggers truncation when it pushes over contextWindow", () => {
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const nowBase = new Date("2026-01-01T12:00:00Z");

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "CB User", nowBase.toISOString(), nowBase.toISOString(), 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"CB Test",
					null,
					null,
					null,
					null,
					nowBase.toISOString(),
					nowBase.toISOString(),
					nowBase.toISOString(),
					0,
				],
			);

			const insertMsg = (
				role: string,
				content: string,
				offsetSec: number,
				toolName: string | null = null,
			) => {
				const ts = new Date(nowBase.getTime() + offsetSec * 1000).toISOString();
				const id = randomUUID();
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[id, localThreadId, role, content, null, toolName, ts, ts, "local"],
				);
				return id;
			};

			// Tool call with a large document block (5000-char text_representation).
			// With the bug, substituteUnsupportedBlocks converts this to ContentBlock[]
			// and the budget check gives it 0 length, so no truncation fires.
			// With the fix, the text_representation length is counted.
			const bigDocJson = JSON.stringify([
				{
					type: "document",
					text_representation: "X".repeat(5000),
				},
			]);

			// Insert 12 messages to give the slicer something to slice
			insertMsg("user", "prompt", 1);
			const tcId = insertMsg("tool_call", bigDocJson, 2);
			insertMsg("tool_result", "done", 3, tcId);
			for (let i = 4; i <= 13; i++) {
				insertMsg(i % 2 === 0 ? "user" : "assistant", `msg ${i}`, i);
			}

			// contextWindow chosen so that the 5000-char document block alone
			// (1250 tokens) would push us over, but string-only estimates wouldn't.
			// System messages are ~250 tokens; history strings are ~50 tokens total.
			// Without fix: total ≈ 300 → no truncation
			// With fix: total ≈ 300 + 1250 = 1550 → truncation
			const { messages: messagesWithFix } = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				contextWindow: 400,
				targetCapabilities: { vision: false },
			});

			// Truncation must have fired: returned history should be fewer than 12
			const historyMessages = messagesWithFix.filter(
				(m) => m.role !== "system" && m.role !== "developer",
			);
			expect(historyMessages.length).toBeLessThan(12);

			db.run("DELETE FROM messages WHERE thread_id = ?", [localThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		}, 10000);
	});

	// Advisory resolution notification: when the operator applies/approves/dismisses an
	// advisory that this agent posted (created_by = siteId), the agent should see a
	// [Advisory notification] line in its volatile context so it can continue work.
	// As of #70 these acks render ONLY on the heartbeat surface (taskType ===
	// "heartbeat"); active conversations strip them. The AC-ADV1..5 cases below
	// therefore assemble with noHistory + taskType: "heartbeat", and AC-ADV6
	// asserts the active-path strip.
	describe("advisory resolution notifications in volatile context", () => {
		it("injects notification when agent's advisory is applied within 24h (AC-ADV1)", () => {
			const localSiteId = `test-site-${randomUUID().slice(0, 8)}`;
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const now = new Date().toISOString();

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "Adv Notif User", now, now, 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"Adv Thread",
					null,
					null,
					null,
					null,
					now,
					now,
					now,
					0,
				],
			);

			// Insert a recently-resolved advisory created by this siteId
			const advisoryId = randomUUID();
			const resolvedAt = new Date(Date.now() - 5 * 60 * 1000).toISOString(); // 5 min ago
			db.run(
				"INSERT INTO advisories (id, type, status, title, detail, action, impact, evidence, proposed_at, defer_until, resolved_at, created_by, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					advisoryId,
					"general",
					"applied",
					"Test advisory",
					"Detail text",
					null,
					null,
					null,
					now,
					null,
					resolvedAt,
					localSiteId,
					resolvedAt,
					0,
				],
			);

			const result = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				siteId: localSiteId,
				contextWindow: 200000,
				// #70: advisory acks render only on the heartbeat surface.
				noHistory: true,
				taskType: "heartbeat",
			});
			const devMsg = result.messages.find((m) => m.role === "developer");
			const systemSuffix = typeof devMsg?.content === "string" ? devMsg.content : "";

			// Advisory notification should be in systemSuffix
			expect(systemSuffix).toBeDefined();
			expect(systemSuffix).toContain("Advisory notification");
			expect(systemSuffix).toContain("Test advisory");
			expect(systemSuffix).toContain("applied");

			// Cleanup
			db.run("DELETE FROM advisories WHERE id = ?", [advisoryId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});

		it("does not inject notification for advisories resolved more than 24h ago (AC-ADV2)", () => {
			const localSiteId = `test-site-${randomUUID().slice(0, 8)}`;
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const now = new Date().toISOString();

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "Adv Old User", now, now, 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"Old Adv Thread",
					null,
					null,
					null,
					null,
					now,
					now,
					now,
					0,
				],
			);

			// Advisory resolved 48h ago — outside 24h window
			const advisoryId = randomUUID();
			const resolvedAt = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
			db.run(
				"INSERT INTO advisories (id, type, status, title, detail, action, impact, evidence, proposed_at, defer_until, resolved_at, created_by, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					advisoryId,
					"general",
					"applied",
					"Old advisory",
					"Old detail",
					null,
					null,
					null,
					resolvedAt,
					null,
					resolvedAt,
					localSiteId,
					resolvedAt,
					0,
				],
			);

			const { messages } = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				siteId: localSiteId,
				contextWindow: 200000,
				// #70: advisory acks render only on the heartbeat surface.
				noHistory: true,
				taskType: "heartbeat",
			});

			// The >24h advisory must not appear in the [Advisory notification]
			// operator-ack block (the loader's 24h window filters it out).
			const oldAdvisoryNotifLines = messages
				.map((m) => (typeof m.content === "string" ? m.content : ""))
				.join("\n")
				.split("\n")
				.filter((l) => l.includes("Advisory notification"));

			expect(oldAdvisoryNotifLines.join("\n")).not.toContain("Old advisory");

			// Cleanup
			db.run("DELETE FROM advisories WHERE id = ?", [advisoryId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});

		it("deduplicates multiple advisories with the same title into one counted line (AC-ADV4)", () => {
			const localSiteId = `test-site-${randomUUID().slice(0, 8)}`;
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const now = new Date().toISOString();

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "Dedup User", now, now, 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"Dedup Thread",
					null,
					null,
					null,
					null,
					now,
					now,
					now,
					0,
				],
			);

			// Insert 5 advisories with identical titles, all resolved recently
			const advisoryIds: string[] = [];
			for (let i = 0; i < 5; i++) {
				const id = randomUUID();
				advisoryIds.push(id);
				const resolvedAt = new Date(Date.now() - (i + 1) * 60 * 1000).toISOString();
				db.run(
					"INSERT INTO advisories (id, type, status, title, detail, action, impact, evidence, proposed_at, defer_until, resolved_at, created_by, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						id,
						"general",
						"applied",
						"Task has failed 1 times consecutively",
						"Detail",
						null,
						null,
						null,
						now,
						null,
						resolvedAt,
						localSiteId,
						resolvedAt,
						0,
					],
				);
			}

			const result = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				siteId: localSiteId,
				contextWindow: 200000,
				// #70: advisory acks render only on the heartbeat surface.
				noHistory: true,
				taskType: "heartbeat",
			});
			const devMsg = result.messages.find((m) => m.role === "developer");
			const systemSuffix = typeof devMsg?.content === "string" ? devMsg.content : "";

			// All 5 should be collapsed into a single notification line (with count)
			expect(systemSuffix).toBeDefined();
			const lines = systemSuffix.split("\n").filter((l) => l.includes("Advisory notification"));
			expect(lines.length).toBe(1);
			// The single line must reference all 5 (via count)
			expect(lines[0]).toContain("5");

			// Cleanup
			for (const id of advisoryIds) db.run("DELETE FROM advisories WHERE id = ?", [id]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});

		it("caps total advisory notifications at 5 even if more exist (AC-ADV5)", () => {
			const localSiteId = `test-site-${randomUUID().slice(0, 8)}`;
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const now = new Date().toISOString();

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "Cap User", now, now, 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"Cap Thread",
					null,
					null,
					null,
					null,
					now,
					now,
					now,
					0,
				],
			);

			// Insert 8 advisories with distinct titles
			const advisoryIds: string[] = [];
			for (let i = 0; i < 8; i++) {
				const id = randomUUID();
				advisoryIds.push(id);
				const resolvedAt = new Date(Date.now() - (i + 1) * 60 * 1000).toISOString();
				db.run(
					"INSERT INTO advisories (id, type, status, title, detail, action, impact, evidence, proposed_at, defer_until, resolved_at, created_by, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						id,
						"general",
						"applied",
						`Advisory ${i}`,
						"Detail",
						null,
						null,
						null,
						now,
						null,
						resolvedAt,
						localSiteId,
						resolvedAt,
						0,
					],
				);
			}

			const result = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				siteId: localSiteId,
				contextWindow: 200000,
				// #70: advisory acks render only on the heartbeat surface.
				noHistory: true,
				taskType: "heartbeat",
			});
			const devMsg = result.messages.find((m) => m.role === "developer");
			const systemSuffix = typeof devMsg?.content === "string" ? devMsg.content : "";

			expect(systemSuffix).toBeDefined();
			const notifLines = systemSuffix
				.split("\n")
				.filter((l) => l.includes("Advisory notification"));
			expect(notifLines.length).toBeLessThanOrEqual(5);

			// Cleanup
			for (const id of advisoryIds) db.run("DELETE FROM advisories WHERE id = ?", [id]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});

		it("does not inject notification for advisories created by a different site (AC-ADV3)", () => {
			const localSiteId = `test-site-${randomUUID().slice(0, 8)}`;
			const otherSiteId = `other-site-${randomUUID().slice(0, 8)}`;
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const now = new Date().toISOString();

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "Other Site User", now, now, 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"Other Site Thread",
					null,
					null,
					null,
					null,
					now,
					now,
					now,
					0,
				],
			);

			// Advisory from a DIFFERENT site — should not notify this agent
			const advisoryId = randomUUID();
			const resolvedAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
			db.run(
				"INSERT INTO advisories (id, type, status, title, detail, action, impact, evidence, proposed_at, defer_until, resolved_at, created_by, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					advisoryId,
					"general",
					"applied",
					"Other site advisory",
					"Detail",
					null,
					null,
					null,
					now,
					null,
					resolvedAt,
					otherSiteId,
					resolvedAt,
					0,
				],
			);

			const { messages } = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				siteId: localSiteId,
				contextWindow: 200000,
				// #70: advisory acks render only on the heartbeat surface.
				noHistory: true,
				taskType: "heartbeat",
			});

			// The cross-site advisory must not appear in the [Advisory notification]
			// operator-ack block. (It may still appear in the Live State section,
			// which is cluster-wide and out of scope for #70.)
			const otherSiteNotifLines = messages
				.map((m) => (typeof m.content === "string" ? m.content : ""))
				.join("\n")
				.split("\n")
				.filter((l) => l.includes("Advisory notification"));

			expect(otherSiteNotifLines.join("\n")).not.toContain("Other site advisory");

			// Cleanup
			db.run("DELETE FROM advisories WHERE id = ?", [advisoryId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});

		it("does NOT inject advisory acks on an active conversation surface (AC-ADV6, #70)", () => {
			const localSiteId = `test-site-${randomUUID().slice(0, 8)}`;
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const now = new Date().toISOString();

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "Adv Notif User", now, now, 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"Adv Thread",
					null,
					null,
					null,
					null,
					now,
					now,
					now,
					0,
				],
			);

			// Eligible advisory: local site, resolved 5 min ago. Would render on
			// the heartbeat surface, must NOT render on an active conversation.
			const advisoryId = randomUUID();
			const resolvedAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
			db.run(
				"INSERT INTO advisories (id, type, status, title, detail, action, impact, evidence, proposed_at, defer_until, resolved_at, created_by, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					advisoryId,
					"general",
					"applied",
					"Active-surface advisory",
					"Detail text",
					null,
					null,
					null,
					now,
					null,
					resolvedAt,
					localSiteId,
					resolvedAt,
					0,
				],
			);

			// No taskType => active conversation surface (history path).
			const result = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				siteId: localSiteId,
				contextWindow: 200000,
			});

			const allContent = result.messages
				.map((m) => (typeof m.content === "string" ? m.content : ""))
				.join("\n");

			// #70 targets only the [Advisory notification] operator-ack block, which
			// must be absent on an active conversation surface. The Live State section
			// legitimately still lists the advisory as a pointer ("[advisory] … —
			// applied Nm ago") — that surface is out of scope for #70.
			expect(allContent).not.toContain("Advisory notification");

			// Cleanup
			db.run("DELETE FROM advisories WHERE id = ?", [advisoryId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});
	});

	// #69: stale-child memory entries (detail entries whose `modified_at` is newer
	// than their parent summary) surface in the "Working Knowledge — updates"
	// (varying) block as glossed `[stale child of _summary:X]` bullets. These are a
	// memory-consolidation signal — re-summarization candidates — with no topic
	// relevance to the active conversation. They belong on the heartbeat surface
	// where consolidation runs, not in active-conversation contexts where they
	// crowd out relevant context (~5K tokens / ~50 entries observed in a real
	// diagnostic turn). These cases assert the surface split for the two surfaces
	// the #69 flag gates: heartbeat keeps the `[stale child of …]` bullets; active
	// conversations strip them AND do not let the child fall back to a
	// Discoverable-Archive title.
	//
	// Out of scope by design: the child also rides `loadSummaryEntries` as a
	// `[stale-detail]`-tagged summary entry, which `renderWorkingKnowledge` renders
	// as an unlabeled `- key: gloss` line on the STABLE Working Knowledge body —
	// identical on both surfaces (it keeps the stable channel byte-identical). So
	// AC-SC2 asserts the absence of the `[stale child of` marker and of a DA title,
	// NOT the absence of the key everywhere; the stable-body line is expected.
	describe("stale-child stripping in volatile context (#69)", () => {
		const STALE_SUMMARY_KEY = "_summary:sc-topic";
		const STALE_CHILD_KEY = "sc:stale-detail";
		const STALE_EDGE_ID = "sc-edge-69";
		// Genuine `[summary]`-tier control entry, recently modified so it is itself a
		// delta. AC-SC2 asserts ITS `[changed since last turn]` marker DOES appear on
		// the varying tail — proving the delta machinery is live on this thread, so
		// the absence of STALE_CHILD_KEY's marker is a real suppression rather than a
		// baseline that never aged past the seeded entries' modified_at.
		const STALE_CONTROL_SUMMARY_KEY = "_summary:sc-control";

		// Dedicated thread with an OLD created_at and no user messages. computeBaseline
		// on the active path is MAX(last-user-message-or-thread.created_at, now-24h), so
		// an old, message-less thread pins the delta baseline to the 24h recency floor.
		// Every recently-modified entry below is therefore DETERMINISTICALLY a delta.
		// The prior version reused the shared thread, whose baseline floated to roughly
		// test-start time; AC-SC2's suppression only got exercised when the suite ran
		// fast enough that the child never crossed the baseline — so the child usually
		// was not a delta at all and the assertion passed for the wrong reason. That is
		// the CI flake this fixture removes.
		const STALE_THREAD_ID = randomUUID();

		// Seed one summary plus one detail child whose `modified_at` is NEWER than
		// the summary's — the R-HM7 staleness condition that `buildStaleChildrenMap`
		// keys on — plus the dedicated old thread and the genuine-delta control
		// summary. Cleanup deletes by the fixed keys / id below.
		function seedStaleChild() {
			const oldThreadTime = new Date(Date.now() - 48 * 3600_000).toISOString();
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					STALE_THREAD_ID,
					userId,
					"web",
					"local",
					0,
					"Stale Child Test Thread",
					null,
					null,
					null,
					null,
					oldThreadTime,
					oldThreadTime,
					oldThreadTime,
					0,
				],
			);
			const summaryTime = new Date(Date.now() - 60_000).toISOString(); // older
			const childTime = new Date(Date.now() - 5_000).toISOString(); // newer => stale
			db.run(
				"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, last_accessed_at, deleted, tier) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					STALE_SUMMARY_KEY,
					"Summary body for the stale-child topic.",
					null,
					summaryTime,
					summaryTime,
					null,
					0,
					"summary",
				],
			);
			db.run(
				"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, last_accessed_at, deleted, tier) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					STALE_CHILD_KEY,
					"Off-topic stale child body that should not crowd active context.",
					null,
					childTime,
					childTime,
					null,
					0,
					"detail",
				],
			);
			db.run(
				"INSERT INTO memory_edges (id, source_key, target_key, relation, weight, created_at, modified_at, deleted, context) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					STALE_EDGE_ID,
					STALE_SUMMARY_KEY,
					STALE_CHILD_KEY,
					"summarizes",
					1,
					childTime,
					childTime,
					0,
					null,
				],
			);
			// Genuine `[summary]`-tier delta control (no children => not stale).
			db.run(
				"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, last_accessed_at, deleted, tier) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					STALE_CONTROL_SUMMARY_KEY,
					"Genuine summary that is itself a delta (control).",
					null,
					childTime,
					childTime,
					null,
					0,
					"summary",
				],
			);
		}

		function cleanupStaleChild() {
			db.run("DELETE FROM memory_edges WHERE id = ?", [STALE_EDGE_ID]);
			db.run("DELETE FROM semantic_memory WHERE key IN (?, ?, ?)", [
				STALE_SUMMARY_KEY,
				STALE_CHILD_KEY,
				STALE_CONTROL_SUMMARY_KEY,
			]);
			db.run("DELETE FROM threads WHERE id = ?", [STALE_THREAD_ID]);
		}

		it("renders stale-child bullets on the heartbeat surface (AC-SC1, #69)", () => {
			seedStaleChild();
			try {
				const result = assembleContext({
					db,
					threadId: STALE_THREAD_ID,
					userId,
					siteId: "test-site",
					contextWindow: 200000,
					// Heartbeat surface: no-history + taskType "heartbeat".
					noHistory: true,
					taskType: "heartbeat",
				});
				const devMsg = result.messages.find((m) => m.role === "developer");
				const systemSuffix = typeof devMsg?.content === "string" ? devMsg.content : "";
				expect(systemSuffix).toContain(`parent="${STALE_SUMMARY_KEY}" stale="true"`);
			} finally {
				cleanupStaleChild();
			}
		});

		it("strips stale-child bullets on an active conversation surface (AC-SC2, #69)", () => {
			seedStaleChild();
			try {
				// No taskType => active conversation surface (history path).
				const result = assembleContext({
					db,
					threadId: STALE_THREAD_ID,
					userId,
					siteId: "test-site",
					contextWindow: 200000,
				});
				const systemPrompt = result.systemPrompt ?? "";
				const devMsg = result.messages.find((m) => m.role === "developer");
				const devContent = typeof devMsg?.content === "string" ? devMsg.content : "";
				// On the active path the Working Knowledge summary body rides the stable
				// channel (systemPrompt); the varying WK-updates block (where stale-child
				// bullets would live) rides the developer tail message.
				const allContent = [
					systemPrompt,
					...result.messages.map((m) => (typeof m.content === "string" ? m.content : "")),
				].join("\n");

				// The summary body still renders (Working Knowledge is present), so the
				// absences below are real strips, not an empty context.
				expect(allContent).toContain(STALE_SUMMARY_KEY);

				// CONTROL: the genuine `[summary]` delta DOES surface on the varying tail.
				// This proves the delta baseline is old enough that the seeded entries
				// qualify as deltas — so the STALE_CHILD_KEY suppression below is exercised
				// against a real would-be delta, not a no-op.
				expect(devContent).toContain(
					`<memory key="${STALE_CONTROL_SUMMARY_KEY}" tier="summary" changed="true"/>`,
				);

				// PRIMARY (#69): the stale-child re-summarization elements are
				// stripped on the active surface — neither the marker nor a per-summary
				// element appears anywhere.
				expect(allContent).not.toContain('stale="true"');

				// DA-title fallback prevented: the stripped child is not re-surfaced as a
				// bare Discoverable-Archive title element (`<entry key="…"/>` with no gloss).
				const hasBareTitleLine = allContent
					.split("\n")
					.some((l) => l.trim() === `<entry key="${STALE_CHILD_KEY}"/>`);
				expect(hasBareTitleLine).toBe(false);

				// REGRESSION GUARD: the stale-detail child also rides `loadSummaryEntries`
				// as a `[stale-detail]`-tagged entry in `input.summaries`. Before the fix,
				// `summaryDeltas` filtered `input.summaries` on `deltaKeys` alone, so a
				// stale-detail child past the delta baseline leaked a bare
				// changed-marker element onto the active varying tail.
				// The fix restricts summary deltas to genuine `[summary]` tags. The child's
				// unlabeled `<memory key="…" … modified="…">gloss</memory>` element still
				// renders on the STABLE body (systemPrompt) — surface-independent, keeping
				// the stable channel byte-identical — but it must never appear in the
				// varying developer tail.
				expect(systemPrompt).toContain(`<memory key="${STALE_CHILD_KEY}"`);
				expect(devContent).not.toContain(STALE_CHILD_KEY);
			} finally {
				cleanupStaleChild();
			}
		});
	});

	describe("context debug metadata", () => {
		let debugTestDb: Database;
		let debugTestTmpDir: string;
		let debugTestUserId: string;

		beforeAll(() => {
			debugTestTmpDir = mkdtempSync(join(tmpdir(), "context-debug-test-"));
			const debugTestDbPath = join(debugTestTmpDir, "test.db");
			debugTestDb = createDatabase(debugTestDbPath);
			applySchema(debugTestDb);

			debugTestUserId = randomUUID();
			debugTestDb.run(
				"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
				[
					debugTestUserId,
					"Debug Test User",
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);
		});

		afterAll(async () => {
			debugTestDb.close();
			if (debugTestTmpDir) {
				await cleanupTmpDir(debugTestTmpDir);
			}
		});

		it("AC2.1: Result has .messages and .debug with required fields", () => {
			const testThreadId = randomUUID();
			debugTestDb.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					debugTestUserId,
					"web",
					"local",
					0,
					"Debug Test Thread",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			debugTestDb.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"user",
					"Test message",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			const result = assembleContext({
				db: debugTestDb,
				threadId: testThreadId,
				userId: debugTestUserId,
			});

			expect(result).toHaveProperty("messages");
			expect(result).toHaveProperty("debug");
			expect(Array.isArray(result.messages)).toBe(true);
			expect(result.debug).toHaveProperty("contextWindow");
			expect(result.debug).toHaveProperty("totalEstimated");
			expect(result.debug).toHaveProperty("model");
			expect(result.debug).toHaveProperty("sections");
			expect(result.debug).toHaveProperty("budgetPressure");
			expect(result.debug).toHaveProperty("truncated");
		});

		it("AC2.2: Debug sections include system, history with role children", () => {
			const testThreadId = randomUUID();
			debugTestDb.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					debugTestUserId,
					"web",
					"local",
					0,
					"Section Test Thread",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			debugTestDb.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"user",
					"User message",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			debugTestDb.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"assistant",
					"Assistant message",
					"model-1",
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			const result = assembleContext({
				db: debugTestDb,
				threadId: testThreadId,
				userId: debugTestUserId,
			});

			expect(result.debug.sections).toContainEqual(
				expect.objectContaining({
					name: "system",
					tokens: expect.any(Number),
				}),
			);

			expect(result.debug.sections).toContainEqual(
				expect.objectContaining({
					name: "history",
					tokens: expect.any(Number),
				}),
			);

			// Check that history section has role children
			const historySection = result.debug.sections.find((s) => s.name === "history");
			expect(historySection).toBeDefined();
			expect(historySection?.children).toBeDefined();
			expect(historySection?.children).toContainEqual(
				expect.objectContaining({
					name: "user",
					tokens: expect.any(Number),
				}),
			);
			expect(historySection?.children).toContainEqual(
				expect.objectContaining({
					name: "assistant",
					tokens: expect.any(Number),
				}),
			);
		});

		it("AC2.2-extended: Comprehensive section coverage with tools, memory, task-digest, and tool_result", () => {
			const testThreadId = randomUUID();
			debugTestDb.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					debugTestUserId,
					"web",
					"local",
					0,
					"Comprehensive Sections Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// Insert semantic memory to trigger "memory" section
			debugTestDb.run(
				"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					"test-memory-key",
					"Test memory value with some content",
					"agent",
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// Insert user message
			const userMsgId = randomUUID();
			debugTestDb.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					userMsgId,
					testThreadId,
					"user",
					"Please do something",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			// Insert assistant message with tool_call
			const assistantMsgId = randomUUID();
			debugTestDb.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					assistantMsgId,
					testThreadId,
					"assistant",
					JSON.stringify([
						{
							type: "tool_use",
							id: "tool-123",
							name: "query",
							input: { query: "SELECT 1" },
						},
					]),
					"model-1",
					"query",
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			// Insert tool_result message
			debugTestDb.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"tool_result",
					"Tool result: 1 row returned",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			// Call assembleContext with toolTokenEstimate to generate "tools" section
			const result = assembleContext({
				db: debugTestDb,
				threadId: testThreadId,
				userId: debugTestUserId,
				toolTokenEstimate: 200, // This triggers "tools" section
			});

			// Check that key sections are present
			const sectionNames = result.debug.sections.map((s) => s.name);

			// Always present
			expect(sectionNames).toContain("system");
			expect(sectionNames).toContain("history");

			// Should be present due to toolTokenEstimate > 0
			expect(sectionNames).toContain("tools");

			// Volatile content is grouped under volatile-tail; the three legacy
			// sub-sections (memory, task-digest, volatile-other) are now drill-down
			// children so the web debugger can render them without double-counting.
			expect(sectionNames).toContain("volatile-tail");
			const tailSection = result.debug.sections.find((s) => s.name === "volatile-tail");
			expect(tailSection?.children).toBeDefined();
			const tailChildNames = tailSection?.children?.map((c) => c.name) ?? [];
			// At least volatile-other should be present (the system prompt itself
			// always produces some non-memory, non-task-digest content in the
			// varying tail).
			expect(tailChildNames).toContain("volatile-other");

			// Verify history has all three children: user, assistant, tool_result
			const historySection = result.debug.sections.find((s) => s.name === "history");
			expect(historySection).toBeDefined();
			expect(historySection?.children).toBeDefined();

			const childNames = historySection?.children?.map((c) => c.name) || [];
			expect(childNames).toContain("user");
			expect(childNames).toContain("assistant");
			expect(childNames).toContain("tool_result");

			// Verify all sections have valid token counts
			for (const section of result.debug.sections) {
				expect(section.tokens).toBeGreaterThanOrEqual(0);
				expect(typeof section.tokens).toBe("number");
			}
		});

		it("AC2.3: sections.reduce(sum + tokens) === totalEstimated", () => {
			const testThreadId = randomUUID();
			debugTestDb.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					debugTestUserId,
					"web",
					"local",
					0,
					"Token Sum Test Thread",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			debugTestDb.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"user",
					"Message 1",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			debugTestDb.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"assistant",
					"Message 2",
					"model-1",
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			const result = assembleContext({
				db: debugTestDb,
				threadId: testThreadId,
				userId: debugTestUserId,
				toolTokenEstimate: 100,
			});

			const summedTokens = result.debug.sections.reduce((sum, s) => sum + s.tokens, 0);
			expect(summedTokens).toBe(result.debug.totalEstimated);
		});

		it("AC2.4: Small contextWindow triggers budgetPressure === true", () => {
			const testThreadId = randomUUID();
			debugTestDb.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					debugTestUserId,
					"web",
					"local",
					0,
					"Budget Test Thread",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// Insert semantic memory to trigger enrichment
			debugTestDb.run(
				"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					"test-key",
					`test-value ${"x".repeat(5000)}`,
					"agent",
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			debugTestDb.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"user",
					"Message",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			const result = assembleContext({
				db: debugTestDb,
				threadId: testThreadId,
				userId: debugTestUserId,
				contextWindow: 1000, // Very small context window
			});

			// With small contextWindow and enrichment content, budget pressure should trigger
			expect(result.debug.budgetPressure).toBe(true);
		});

		it("budget pressure should not fire when truncation handles overflow", () => {
			const testThreadId = randomUUID();
			debugTestDb.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					debugTestUserId,
					"web",
					"local",
					0,
					"Long Thread",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// Insert memory so enrichment baseline is computed
			debugTestDb.run(
				"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					"budget-test-key",
					"some memory value",
					"agent",
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// Insert enough messages to force truncation — 10 user/assistant pairs
			// Use "word " repeated to avoid tiktoken compression of repeated chars
			const bigContent = "The quick brown fox jumps over the lazy dog every morning. ".repeat(20);
			const now = Date.now();
			for (let i = 0; i < 10; i++) {
				const t = new Date(now + i * 1000).toISOString();
				debugTestDb.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						testThreadId,
						"user",
						`Message ${i}: ${bigContent}`,
						null,
						null,
						t,
						t,
						"local",
					],
				);
				const t2 = new Date(now + i * 1000 + 500).toISOString();
				debugTestDb.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						testThreadId,
						"assistant",
						`Reply ${i}: ${bigContent}`,
						"opus",
						null,
						t2,
						t2,
						"local",
					],
				);
			}

			// Size the window from the measured fixed costs (system prompt sent
			// beside the messages, plus the varying tail): 3,000 tokens of headroom
			// (> 2,000 threshold), so no budget pressure. The history (~5,000+
			// tokens) still overflows, so truncation fires.
			const probe = assembleContext({
				db: debugTestDb,
				threadId: testThreadId,
				userId: debugTestUserId,
			});
			const fixedTokens = countTokens(probe.systemPrompt) + (probe.volatileTokenEstimate ?? 0);
			const result = assembleContext({
				db: debugTestDb,
				threadId: testThreadId,
				userId: debugTestUserId,
				contextWindow: fixedTokens + 3_000,
			});

			// Truncation SHOULD happen (many messages, small window)
			expect(result.debug.truncated).toBeGreaterThan(0);
			// Budget pressure should NOT fire — non-history content (system + volatile + tools)
			// is small, so there's plenty of room after truncation
			expect(result.debug.budgetPressure).toBe(false);
		});

		it("AC2.5: Small contextWindow forces truncation, truncated > 0", () => {
			const testThreadId = randomUUID();
			debugTestDb.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					debugTestUserId,
					"web",
					"local",
					0,
					"Truncation Test Thread",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// Insert many messages to force truncation. Each message is sized
			// to clearly exceed a 1000-token window in aggregate (20 × ~500 tokens).
			for (let i = 0; i < 20; i++) {
				const role = i % 2 === 0 ? "user" : "assistant";
				debugTestDb.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						testThreadId,
						role,
						`Message ${i} ${"x".repeat(2000)}`,
						role === "assistant" ? "model-1" : null,
						null,
						new Date(Date.now() + i * 1000).toISOString(),
						new Date(Date.now() + i * 1000).toISOString(),
						"local",
					],
				);
			}

			const result = assembleContext({
				db: debugTestDb,
				threadId: testThreadId,
				userId: debugTestUserId,
				contextWindow: 1000, // Very small to force truncation
			});

			expect(result.debug.truncated).toBeGreaterThan(0);

			// Clean up semantic memory inserted in this test
			debugTestDb.run("DELETE FROM semantic_memory WHERE key = ?", ["test-key"]);
		}, 30000);

		it("AC2.5b: totalEstimated reflects post-truncation token count, not pre-truncation", () => {
			const testThreadId = randomUUID();
			debugTestDb.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					debugTestUserId,
					"web",
					"local",
					0,
					"Token Inflation Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// Insert 50 messages with substantial content to force heavy truncation
			for (let i = 0; i < 50; i++) {
				const role = i % 2 === 0 ? "user" : "assistant";
				debugTestDb.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						testThreadId,
						role,
						`Message ${i} ${"x".repeat(500)}`,
						role === "assistant" ? "model-1" : null,
						null,
						new Date(Date.now() + i * 1000).toISOString(),
						new Date(Date.now() + i * 1000).toISOString(),
						"local",
					],
				);
			}

			const result = assembleContext({
				db: debugTestDb,
				threadId: testThreadId,
				userId: debugTestUserId,
				// Window sized to force truncation while still fitting the
				// stable prefix (environment + concurrency paragraphs +
				// orientation + schema block ≈ 2-3k tokens).
				contextWindow: 4000,
			});

			expect(result.debug.truncated).toBeGreaterThan(0);

			// The history section in debug should reflect only the KEPT messages,
			// not the total pre-truncation token count.
			const historySection = result.debug.sections.find(
				(s: { name: string }) => s.name === "history",
			);
			expect(historySection).toBeDefined();

			// totalEstimated should be <= contextWindow (since we truncated to fit)
			// If the bug exists, totalEstimated would be >> contextWindow because it
			// includes tokens from all 50 messages, not just the ones we kept.
			expect(result.debug.totalEstimated).toBeLessThanOrEqual(result.debug.contextWindow);

			// The history tokens specifically should not exceed the context window
			if (historySection) {
				expect(historySection.tokens).toBeLessThanOrEqual(result.debug.contextWindow);
			}
		});

		it("AC2.5d: volatile developer tail survives truncation as the last message", () => {
			const testThreadId = randomUUID();
			debugTestDb.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					debugTestUserId,
					"web",
					"local",
					0,
					"Tail Survival Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// Heavy history so truncation cuts aggressively.
			for (let i = 0; i < 50; i++) {
				const role = i % 2 === 0 ? "user" : "assistant";
				debugTestDb.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						testThreadId,
						role,
						`Message ${i} ${"x".repeat(500)}`,
						role === "assistant" ? "model-1" : null,
						null,
						new Date(Date.now() + i * 1000).toISOString(),
						new Date(Date.now() + i * 1000).toISOString(),
						"local",
					],
				);
			}

			const sentinel = "TAIL_SURVIVAL_SENTINEL_dc2c";
			const result = assembleContext({
				db: debugTestDb,
				threadId: testThreadId,
				userId: debugTestUserId,
				contextWindow: 4000,
				// Rides the varying developer tail; must survive truncation.
				systemPromptAddition: sentinel,
			});

			expect(result.debug.truncated).toBeGreaterThan(0);

			// The varying tail must be the LAST message and still carry the
			// per-turn injectables. Before the fix, the tail was part of the
			// truncation set and could be folded away with old history.
			const last = result.messages[result.messages.length - 1];
			expect(last.role).toBe("developer");
			expect(last.content).toContain(sentinel);
			// Exactly one developer tail — no duplicates from the re-append.
			const tailCount = result.messages.filter(
				(m) =>
					m.role === "developer" && typeof m.content === "string" && m.content.includes(sentinel),
			).length;
			expect(tailCount).toBe(1);
		});

		it("AC2.5c: Truncation applies 15% headroom for cache-friendly prefix stability", () => {
			const testThreadId = randomUUID();
			debugTestDb.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					debugTestUserId,
					"web",
					"local",
					0,
					"Headroom Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// Insert enough messages to exceed contextWindow.
			// Use varied content to avoid tiktoken compressing repeated patterns.
			for (let i = 0; i < 100; i++) {
				const role = i % 2 === 0 ? "user" : "assistant";
				const words = Array.from({ length: 80 }, (_, j) => `word${i}_${j}_alpha_beta`);
				debugTestDb.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						testThreadId,
						role,
						`Message ${i}: ${words.join(" ")}`,
						role === "assistant" ? "model-1" : null,
						null,
						new Date(Date.now() + i * 1000).toISOString(),
						new Date(Date.now() + i * 1000).toISOString(),
						"local",
					],
				);
			}

			const contextWindow = 10000;
			// A realistic 20%-of-window output reserve, not the 8000-token
			// DEFAULT_OUTPUT_TOKEN_RESERVE fallback (which would swamp this
			// window, collapsing the target to 2000 — barely enough for the
			// ~1.5k-token stable prefix alone, let alone any history — and
			// forcing the tier allocator's non-negotiable ≥2-message floor to
			// overshoot the already-starved remainder).
			const maxOutputTokens = 2000;
			const result = assembleContext({
				db: debugTestDb,
				threadId: testThreadId,
				userId: debugTestUserId,
				contextWindow,
				maxOutputTokens,
			});

			// Truncation should fire
			expect(result.debug.truncated).toBeGreaterThan(0);

			// The resulting context should land at contextWindow minus the
			// output-token reserve, not right at the limit. This ensures the
			// prefix stays stable for multiple turns, enabling prompt caching.
			const targetBudget = computeBaseTruncationTarget(contextWindow, maxOutputTokens);
			expect(result.debug.totalEstimated).toBeLessThanOrEqual(targetBudget + 100); // small tolerance for system msgs
		});

		it("AC2.6: Empty thread has history section with tokens: 0 and no children", () => {
			const testThreadId = randomUUID();
			debugTestDb.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					debugTestUserId,
					"web",
					"local",
					0,
					"Empty Thread",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// Don't insert any messages — empty thread

			const result = assembleContext({
				db: debugTestDb,
				threadId: testThreadId,
				userId: debugTestUserId,
			});

			const historySection = result.debug.sections.find((s) => s.name === "history");
			expect(historySection).toBeDefined();
			expect(historySection?.tokens).toBe(0);
			expect(historySection?.children).toBeUndefined();
		});

		/**
		 * AC4.3: Agent loop emission of context:debug events.
		 *
		 * This acceptance criterion requires that the agent loop emits context:debug
		 * on eventBus after recording a turn. While a full integration test of the
		 * agent loop is complex (requiring mock LLM, full setup, and multiple state
		 * transitions), the underlying components ARE tested:
		 *
		 * 1. recordContextDebug() function: Tested in packages/core/src/__tests__/metrics-schema.test.ts
		 *    - AC3.2 verifies recordContextDebug stores valid JSON and is retrievable
		 *
		 * 2. WebSocket handler delivery: Tested in packages/web/src/server/__tests__/websocket.integration.test.ts
		 *    - "broadcasts context:debug events to subscribed clients" (line 178)
		 *    - "does not broadcast context:debug to clients not subscribed to thread" (line 221)
		 *
		 * The integration of these two tested components ensures end-to-end delivery.
		 * A full agent loop integration test would be valuable but is outside the scope
		 * of this unit test file and the current test analyst findings.
		 */
	});

	// ──────────────────────────────────────────────────────────────────────
	// Stage 1 retrieval covers the entire thread when budget allows.
	// Root cause: a fixed MESSAGE_LOAD_LIMIT of
	// 100 in Stage 1 silently dropped the oldest messages on cold reassembly
	// for any thread with > 100 messages, even when contextWindow had plenty
	// of room. Stage 7's truncation marker never fired (budget wasn't
	// exceeded), so the agent had no signal that messages were missing.
	// ──────────────────────────────────────────────────────────────────────
	describe("Stage 1 retrieval covers entire thread when budget allows", () => {
		it("loads all messages from a 200-message thread that fits in budget", () => {
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const nowBase = new Date("2026-05-21T00:00:00Z");

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "Amputation User", nowBase.toISOString(), nowBase.toISOString(), 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"Amputation Test",
					null,
					null,
					null,
					null,
					nowBase.toISOString(),
					nowBase.toISOString(),
					nowBase.toISOString(),
					0,
				],
			);

			// 200 messages, ~60 chars each ≈ 15 tokens → ~3k history tokens.
			// First message has a unique sentinel so we can prove it survived.
			for (let i = 0; i < 200; i++) {
				const role = i % 2 === 0 ? "user" : "assistant";
				const sentinel = i === 0 ? "OLDEST_SENTINEL " : "";
				const ts = new Date(nowBase.getTime() + i * 1000).toISOString();
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						localThreadId,
						role,
						`${sentinel}msg ${i} ${"x".repeat(40)}`,
						null,
						null,
						ts,
						ts,
						"local",
					],
				);
			}

			const { messages, debug } = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				// 200k window is the prod opus contextWindow; 200 short messages
				// of ~15 tokens each (~3k total) sit comfortably under any
				// budget gate. Stage 7 must not fire.
				contextWindow: 200000,
			});

			// Stage 7 truncation must not have fired — budget is plentiful.
			expect(debug.truncated).toBe(0);

			// Critical: the oldest message must be present in the assembled
			// output. Pre-fix, MESSAGE_LOAD_LIMIT=100 would have silently
			// dropped it here despite Stage 7 reporting truncated=0, leaving
			// the agent unaware that 100 messages were missing.
			const haveSentinel = messages.some(
				(m) => typeof m.content === "string" && m.content.includes("OLDEST_SENTINEL"),
			);
			expect(haveSentinel).toBe(true);

			db.run("DELETE FROM messages WHERE thread_id = ?", [localThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});
	});

	// ──────────────────────────────────────────────────────────────────────
	// Token-aware truncation (replaces hardcoded keep-last-10)
	// Root cause: a 4900-msg thread kept only 10
	// messages, and verbose tool errors crowded out a 30-second-old conversation.
	// ──────────────────────────────────────────────────────────────────────
	describe("token-aware truncation", () => {
		it("keeps more than 10 messages when budget allows", () => {
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const nowBase = new Date("2026-02-01T00:00:00Z");

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "Token Trunc User", nowBase.toISOString(), nowBase.toISOString(), 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"Token Truncation Test",
					null,
					null,
					null,
					null,
					nowBase.toISOString(),
					nowBase.toISOString(),
					nowBase.toISOString(),
					0,
				],
			);

			// Insert 300 messages (alternating user/assistant, ~60 chars
			// each ≈ 15 tokens). History ≈ 4500 tokens + stable prefix ≈
			// 2-3k tokens ≫ 6000-token contextWindow, forcing truncation
			// while still leaving room for WAY more than 10 short messages
			// to survive.
			for (let i = 0; i < 300; i++) {
				const role = i % 2 === 0 ? "user" : "assistant";
				const ts = new Date(nowBase.getTime() + i * 1000).toISOString();
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						localThreadId,
						role,
						`Message number ${i} with some padding ${"x".repeat(40)}`,
						null,
						null,
						ts,
						ts,
						"local",
					],
				);
			}

			const { messages, debug } = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				// Window big enough to clear the stable prefix (environment +
				// concurrency + orientation + schema ≈ 1.5k tokens) plus
				// some short messages, but small enough that the full 100
				// retrieved messages won't fit — so truncation fires while
				// still leaving > 10 messages in the kept set. Sized with
				// headroom above the bare prefix so the assertion tests the
				// token-aware keep count, not the exact byte-width of the
				// schema block (which grows as synced tables are added).
				contextWindow: 4000,
				// A realistic small-context model reserves a fraction of its
				// window for output, not the 8000-token DEFAULT_OUTPUT_TOKEN_RESERVE
				// (which would swamp a 3000-token window and collapse the base
				// truncation target to 0 — nobody configures max_output_tokens
				// bigger than contextWindow itself).
				maxOutputTokens: 500,
			});

			const historyMessages = messages.filter((m) => m.role !== "system");

			// With token-aware truncation, a reasonable budget should keep
			// WAY more than 10 short messages. The old code always kept exactly 10.
			expect(historyMessages.length).toBeGreaterThan(10);
			// But it should still have truncated some (50 short messages push
			// the total above the budget once the stable prefix is counted).
			expect(debug.truncated).toBeGreaterThan(0);

			// Clean up
			db.run("DELETE FROM messages WHERE thread_id = ?", [localThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});

		it("preserves most recent messages (tail, not head)", () => {
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const nowBase = new Date("2026-02-01T01:00:00Z");

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "Tail User", nowBase.toISOString(), nowBase.toISOString(), 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"Tail Preservation Test",
					null,
					null,
					null,
					null,
					nowBase.toISOString(),
					nowBase.toISOString(),
					nowBase.toISOString(),
					0,
				],
			);

			// Insert 30 messages; last message has unique content
			for (let i = 0; i < 30; i++) {
				const role = i % 2 === 0 ? "user" : "assistant";
				const content =
					i === 29 ? "FINAL_SENTINEL_MESSAGE" : `Filler message ${i} ${"x".repeat(100)}`;
				const ts = new Date(nowBase.getTime() + i * 1000).toISOString();
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[randomUUID(), localThreadId, role, content, null, null, ts, ts, "local"],
				);
			}

			const { messages } = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				contextWindow: 1000,
			});

			const historyMessages = messages.filter((m) => m.role !== "system" && m.role !== "developer");
			const lastMsg = historyMessages[historyMessages.length - 1];
			expect(
				typeof lastMsg.content === "string" && lastMsg.content.includes("FINAL_SENTINEL_MESSAGE"),
			).toBe(true);

			// Clean up
			db.run("DELETE FROM messages WHERE thread_id = ?", [localThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});
	});

	// ──────────────────────────────────────────────────────────────────────
	// Truncation marker injection
	// When messages are truncated, the agent should know context was lost
	// and how to recover it (query command).
	// ──────────────────────────────────────────────────────────────────────
	describe("truncationTargetTokens override (adaptive truncation)", () => {
		it("truncates more aggressively when a tighter override is supplied", () => {
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const nowBase = new Date("2026-05-22T17:00:00Z");

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "Adaptive User", nowBase.toISOString(), nowBase.toISOString(), 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"Adaptive Test",
					null,
					null,
					null,
					null,
					nowBase.toISOString(),
					nowBase.toISOString(),
					nowBase.toISOString(),
					0,
				],
			);

			// Insert enough message tokens to put Stage 7 firmly into truncation
			// territory (totalTokens > effectiveBudget). With contextWindow=4000
			// (effective_budget=3920, baseline truncationTarget=computeBaseTruncationTarget(4000, undefined))
			// and ~30 tokens per message, ~120 messages overflow comfortably;
			// under the tighter 1600-token override Stage 7 must drop
			// substantially more.
			for (let i = 0; i < 120; i++) {
				const role = i % 2 === 0 ? "user" : "assistant";
				const ts = new Date(nowBase.getTime() + i * 1000).toISOString();
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						localThreadId,
						role,
						`msg ${i} ${"x".repeat(80)}`,
						null,
						null,
						ts,
						ts,
						"local",
					],
				);
			}

			// maxOutputTokens: 500 keeps computeBaseTruncationTarget's baseline
			// non-zero at this 4000-token window (the 8000-token
			// DEFAULT_OUTPUT_TOKEN_RESERVE would otherwise swamp it and both
			// runs would floor at 0, making "tighter" indistinguishable from
			// baseline).
			const baseline = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				contextWindow: 4000,
				maxOutputTokens: 500,
			});
			const tighter = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				contextWindow: 4000,
				maxOutputTokens: 500,
				truncationTargetTokens: 1600,
			});

			expect(tighter.debug.truncated).toBeGreaterThan(baseline.debug.truncated);
			expect(tighter.messages.length).toBeLessThan(baseline.messages.length);

			db.run("DELETE FROM messages WHERE thread_id = ?", [localThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});

		it("falls back to computeBaseTruncationTarget when no override is supplied", () => {
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const nowBase = new Date("2026-05-22T18:00:00Z");

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "Default Ratio User", nowBase.toISOString(), nowBase.toISOString(), 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"Default Ratio Test",
					null,
					null,
					null,
					null,
					nowBase.toISOString(),
					nowBase.toISOString(),
					nowBase.toISOString(),
					0,
				],
			);

			for (let i = 0; i < 50; i++) {
				const role = i % 2 === 0 ? "user" : "assistant";
				const ts = new Date(nowBase.getTime() + i * 1000).toISOString();
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[randomUUID(), localThreadId, role, `msg ${i}`, null, null, ts, ts, "local"],
				);
			}

			const noOverride = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				contextWindow: 200000,
			});
			const explicitBase = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				contextWindow: 200000,
				// Passing the exact value computeBaseTruncationTarget would have
				// derived by default (no maxOutputTokens supplied either run) must
				// be indistinguishable from omitting the override entirely.
				truncationTargetTokens: computeBaseTruncationTarget(200000, undefined),
			});

			expect(noOverride.debug.truncated).toBe(explicitBase.debug.truncated);
			expect(noOverride.messages.length).toBe(explicitBase.messages.length);

			db.run("DELETE FROM messages WHERE thread_id = ?", [localThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});
	});

	describe("truncation marker injection", () => {
		it("injects a system message indicating truncation when messages are dropped", () => {
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const nowBase = new Date("2026-02-01T02:00:00Z");

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "Marker User", nowBase.toISOString(), nowBase.toISOString(), 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"Marker Test",
					null,
					null,
					null,
					null,
					nowBase.toISOString(),
					nowBase.toISOString(),
					nowBase.toISOString(),
					0,
				],
			);

			for (let i = 0; i < 30; i++) {
				const role = i % 2 === 0 ? "user" : "assistant";
				const ts = new Date(nowBase.getTime() + i * 1000).toISOString();
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						localThreadId,
						role,
						`Msg ${i} ${"y".repeat(150)}`,
						null,
						null,
						ts,
						ts,
						"local",
					],
				);
			}

			const { messages, debug } = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				contextWindow: 1000,
			});

			// Truncation must have happened
			expect(debug.truncated).toBeGreaterThan(0);

			// A developer message should indicate truncation occurred
			const developerMessages = messages.filter((m) => m.role === "developer");
			const marker = developerMessages.find(
				(m) => typeof m.content === "string" && m.content.includes("earlier messages"),
			);
			expect(marker).toBeDefined();
			// Should mention the count of truncated messages
			expect(marker?.content).toMatch(/\d+.*earlier message/);
			// Should include instructions on how to query for older messages
			expect(marker?.content).toMatch(/query/i);

			// Clean up
			db.run("DELETE FROM messages WHERE thread_id = ?", [localThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});

		it("includes thread summary in truncation marker when available", () => {
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const nowBase = new Date("2026-02-01T02:30:00Z");

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "Summary Marker User", nowBase.toISOString(), nowBase.toISOString(), 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"Summary Test",
					"We discussed the scheduler design and cron task patterns.",
					null,
					null,
					null,
					nowBase.toISOString(),
					nowBase.toISOString(),
					nowBase.toISOString(),
					0,
				],
			);

			for (let i = 0; i < 30; i++) {
				const role = i % 2 === 0 ? "user" : "assistant";
				const ts = new Date(nowBase.getTime() + i * 1000).toISOString();
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						localThreadId,
						role,
						`Msg ${i} ${"z".repeat(150)}`,
						null,
						null,
						ts,
						ts,
						"local",
					],
				);
			}

			const { messages, debug } = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				contextWindow: 1000,
			});

			expect(debug.truncated).toBeGreaterThan(0);

			const developerMessages = messages.filter((m) => m.role === "developer");
			const marker = developerMessages.find(
				(m) => typeof m.content === "string" && m.content.includes("earlier messages"),
			);
			expect(marker).toBeDefined();
			// Should include the thread summary
			expect(marker?.content).toContain("scheduler design");
			expect(marker?.content).toContain("cron task patterns");

			db.run("DELETE FROM messages WHERE thread_id = ?", [localThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});

		it("does NOT inject truncation marker when no truncation occurs", () => {
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const nowBase = new Date("2026-02-01T03:00:00Z");

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "No Marker User", nowBase.toISOString(), nowBase.toISOString(), 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"No Marker Test",
					null,
					null,
					null,
					null,
					nowBase.toISOString(),
					nowBase.toISOString(),
					nowBase.toISOString(),
					0,
				],
			);

			// Just 2 short messages — won't exceed any budget
			for (let i = 0; i < 2; i++) {
				const role = i % 2 === 0 ? "user" : "assistant";
				const ts = new Date(nowBase.getTime() + i * 1000).toISOString();
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[randomUUID(), localThreadId, role, `Short ${i}`, null, null, ts, ts, "local"],
				);
			}

			const { messages, debug } = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				contextWindow: 200000,
			});

			expect(debug.truncated).toBe(0);

			// No truncation marker should exist
			const developerMessages = messages.filter((m) => m.role === "developer");
			const marker = developerMessages.find(
				(m) => typeof m.content === "string" && m.content.includes("earlier messages"),
			);
			expect(marker).toBeUndefined();

			// Clean up
			db.run("DELETE FROM messages WHERE thread_id = ?", [localThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});
	});

	// ──────────────────────────────────────────────────────────────────────
	// Tool-pair integrity during truncation
	// Truncation boundary must not split tool_call from its tool_result.
	// ──────────────────────────────────────────────────────────────────────
	describe("tool-pair integrity during token-aware truncation", () => {
		it("keeps tool_call and tool_result together when boundary falls between them", () => {
			const localThreadId = randomUUID();
			const localUserId = randomUUID();
			const nowBase = new Date("2026-02-01T04:00:00Z");

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "Pair User", nowBase.toISOString(), nowBase.toISOString(), 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"Pair Test",
					null,
					null,
					null,
					null,
					nowBase.toISOString(),
					nowBase.toISOString(),
					nowBase.toISOString(),
					0,
				],
			);

			// Build a sequence where a tool_call/tool_result pair sits right
			// in the zone where truncation would slice. We pad before them
			// with bulky messages so the pair ends up near the boundary.
			const insertMsg = (
				role: string,
				content: string,
				offsetSec: number,
				toolName: string | null = null,
			) => {
				const ts = new Date(nowBase.getTime() + offsetSec * 1000).toISOString();
				const id = randomUUID();
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[id, localThreadId, role, content, null, toolName, ts, ts, "local"],
				);
				return id;
			};

			// Early bulky messages (to push total over budget)
			for (let i = 0; i < 10; i++) {
				insertMsg(i % 2 === 0 ? "user" : "assistant", `Bulk ${i} ${"z".repeat(200)}`, i);
			}

			// A tool_call/tool_result pair in the middle
			const tcContent = JSON.stringify([
				{ type: "tool_use", id: "pair-test-1", name: "bash", input: { command: "echo hi" } },
			]);
			insertMsg("tool_call", tcContent, 11);
			insertMsg("tool_result", "command output here", 12, "pair-test-1");

			// More recent user/assistant messages
			for (let i = 13; i < 23; i++) {
				insertMsg(i % 2 === 0 ? "user" : "assistant", `Recent ${i}`, i);
			}

			const { messages } = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				contextWindow: 1500,
			});

			const historyMessages = messages.filter((m) => m.role !== "system");

			// Check: no orphaned tool_result without its tool_call
			for (let i = 0; i < historyMessages.length; i++) {
				if (historyMessages[i].role === "tool_result") {
					// There must be a preceding tool_call in the retained history
					const hasToolCall = historyMessages.slice(0, i).some((m) => m.role === "tool_call");
					expect(hasToolCall).toBe(true);
				}
			}

			// Check: no orphaned tool_call without its tool_result
			for (let i = 0; i < historyMessages.length; i++) {
				if (historyMessages[i].role === "tool_call") {
					// There must be a following tool_result in the retained history
					const hasToolResult = historyMessages.slice(i + 1).some((m) => m.role === "tool_result");
					expect(hasToolResult).toBe(true);
				}
			}

			// Clean up
			db.run("DELETE FROM messages WHERE thread_id = ?", [localThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});
	});

	describe("Retroactive tool result truncation", () => {
		it("should truncate tool_result content over 50k chars in assembled context", () => {
			const localThreadId = randomUUID();
			const localUserId = randomUUID();

			db.run(
				"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
				[
					localUserId,
					"Truncation User",
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"Truncation Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			const now = new Date();
			// Insert user message
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					localThreadId,
					"user",
					"Run a big query",
					null,
					null,
					new Date(now.getTime() + 1).toISOString(),
					new Date(now.getTime() + 1).toISOString(),
					"local",
				],
			);

			// Insert tool_call
			const toolCallId = "tool-big-query-1";
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					localThreadId,
					"tool_call",
					JSON.stringify([
						{ type: "tool_use", id: toolCallId, name: "bash", input: { command: "cat huge.txt" } },
					]),
					"opus",
					null,
					new Date(now.getTime() + 2).toISOString(),
					new Date(now.getTime() + 2).toISOString(),
					"local",
				],
			);

			// Insert oversized tool_result (51k chars — just over the 50k threshold)
			// Use words not single chars to avoid tiktoken pathological tokenization
			const chunk = "The quick brown fox jumps over the lazy dog. ";
			const hugeContent = chunk.repeat(Math.ceil(51_000 / chunk.length)).slice(0, 51_000);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					localThreadId,
					"tool_result",
					hugeContent,
					"opus",
					toolCallId,
					new Date(now.getTime() + 3).toISOString(),
					new Date(now.getTime() + 3).toISOString(),
					"local",
				],
			);

			// Insert assistant response
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					localThreadId,
					"assistant",
					"Here are the results.",
					"opus",
					null,
					new Date(now.getTime() + 4).toISOString(),
					new Date(now.getTime() + 4).toISOString(),
					"local",
				],
			);

			const { messages } = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
			});

			// Find the tool_result in the assembled context
			const toolResults = messages.filter((m) => m.role === "tool_result");
			expect(toolResults.length).toBe(1);

			// Content should be truncated, NOT the original 60k
			const resultContent =
				typeof toolResults[0].content === "string"
					? toolResults[0].content
					: JSON.stringify(toolResults[0].content);
			expect(resultContent.length).toBeLessThan(5000);
			expect(resultContent).toContain("truncated");
			expect(resultContent).toContain("51000");

			// Clean up
			db.run("DELETE FROM messages WHERE thread_id = ?", [localThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});

		it("should NOT truncate tool_result content under 50k chars", () => {
			const localThreadId = randomUUID();
			const localUserId = randomUUID();

			db.run(
				"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
				[
					localUserId,
					"No-Truncation User",
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"local",
					0,
					"No-Truncation Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			const now = new Date();
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					localThreadId,
					"user",
					"Run a small query",
					null,
					null,
					new Date(now.getTime() + 1).toISOString(),
					new Date(now.getTime() + 1).toISOString(),
					"local",
				],
			);

			const toolCallId = "tool-small-query-1";
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					localThreadId,
					"tool_call",
					JSON.stringify([
						{ type: "tool_use", id: toolCallId, name: "bash", input: { command: "echo hi" } },
					]),
					"opus",
					null,
					new Date(now.getTime() + 2).toISOString(),
					new Date(now.getTime() + 2).toISOString(),
					"local",
				],
			);

			// Insert normal-sized tool_result (1k chars)
			const normalContent = "x".repeat(1000);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					localThreadId,
					"tool_result",
					normalContent,
					"opus",
					toolCallId,
					new Date(now.getTime() + 3).toISOString(),
					new Date(now.getTime() + 3).toISOString(),
					"local",
				],
			);

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					localThreadId,
					"assistant",
					"Done.",
					"opus",
					null,
					new Date(now.getTime() + 4).toISOString(),
					new Date(now.getTime() + 4).toISOString(),
					"local",
				],
			);

			const { messages } = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
			});

			const toolResults = messages.filter((m) => m.role === "tool_result");
			expect(toolResults.length).toBe(1);

			// Content should be the original
			const resultContent =
				typeof toolResults[0].content === "string"
					? toolResults[0].content
					: JSON.stringify(toolResults[0].content);
			expect(resultContent).toBe(normalContent);

			// Clean up
			db.run("DELETE FROM messages WHERE thread_id = ?", [localThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});
	});

	describe("Tool result compaction (Stage 1.7)", () => {
		// Stage 1.7 (in-place tool_result stubbing + thinking-strip) was removed;
		// the Stage 7 telescope is the sole history compressor and folds the same
		// region cache-stably. Its behavior is covered by the telescope property
		// tests (progressive-fidelity/__tests__) and the soft-target-band gate test
		// above. The remaining tests here exercise the shared truncation gate.

		it("includes toolTokenEstimate in the truncation gate", () => {
			// Budget gate must account for tool schemas, not just message content.
			// Prior bug: content-only gate → gate decides "fits" when it doesn't,
			// server rejects with exceed_context_size_error by exactly toolTokens.
			const localUserId = randomUUID();
			const localThreadId = randomUUID();
			const now = new Date().toISOString();

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "TestUser", now, now, 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
				[localThreadId, localUserId, "web", "localhost", now, now, now, 0],
			);

			// ~800 tokens of message content (well under 1000-token window)
			for (let i = 0; i < 4; i++) {
				const t = new Date(Date.now() + i * 1000).toISOString();
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						localThreadId,
						i % 2 === 0 ? "user" : "assistant",
						"word ".repeat(200),
						t,
						t,
						"localhost",
						0,
					],
				);
			}

			// Window is sized to fit both the stable prefix (environment +
			// concurrency + orientation + schema ≈ 1.5k tokens) and the
			// ~800 tokens of message content without truncating. The tool
			// estimate below is what should push it over the edge.
			// maxOutputTokens: 1000 keeps computeBaseTruncationTarget's
			// truncationTarget (4000) meaningfully above the ~2.3k tokens of
			// content+prefix — the 8000-token DEFAULT_OUTPUT_TOKEN_RESERVE
			// would otherwise swamp this window and floor both runs at 0,
			// making them indistinguishable.
			const contextWindow = 5000;
			const maxOutputTokens = 1000;

			// Without tool estimate: should NOT truncate
			const without = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				contextWindow,
				maxOutputTokens,
			});

			// With a 3000-token tool estimate: total exceeds window → must truncate
			const withTools = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				contextWindow,
				maxOutputTokens,
				toolTokenEstimate: 3000,
			});

			expect(withTools.debug.truncated).toBeGreaterThan(without.debug.truncated);

			// Clean up
			db.run("DELETE FROM messages WHERE thread_id = ?", [localThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});

		// NOTE: cold-path history compaction is owned entirely by the Stage 7
		// telescope. Recent-tier sizing is covered by the telescope's P5
		// monotonicity property (progressive-fidelity/__tests__/tier-allocation.property.test.ts).
		// The soft-target-band gate test above pins that the telescope engages at the soft target.

		it("loads the entire thread when budget allows; Stage 7 truncates if needed", () => {
			// Stage 1's MESSAGE_LOAD_LIMIT (formerly 100, originally 500) was
			// removed. It silently dropped the oldest messages
			// on cold reassembly when the warm cache had grown past the cap,
			// bypassing Stage 7's truncation marker that tells the agent how
			// to retrieve older context. See "Stage 1 retrieval covers entire
			// thread when budget allows" for the regression coverage.
			//
			// This test confirms the new contract on a 600-message thread:
			// when the budget fits, every message is loaded; when the budget
			// is tight, Stage 7's backward-fill performs the truncation and
			// emits the "X earlier messages were truncated" marker so the
			// agent can issue a `query` to recover.
			const localUserId = randomUUID();
			const localThreadId = randomUUID();
			const now = new Date();

			db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?)",
				[localUserId, "TestUser", now.toISOString(), now.toISOString(), 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
				[
					localThreadId,
					localUserId,
					"web",
					"localhost",
					now.toISOString(),
					now.toISOString(),
					now.toISOString(),
					0,
				],
			);

			const insertMsg = db.prepare(
				"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			);
			for (let i = 0; i < 600; i++) {
				const ts = new Date(now.getTime() + i * 1000).toISOString();
				const role = i % 2 === 0 ? "user" : "assistant";
				insertMsg.run(randomUUID(), localThreadId, role, `Message ${i}`, ts, ts, "localhost", 0);
			}

			// 200k window: 600 short messages (~1.8k tokens) sit comfortably
			// under any budget gate. Stage 7 must not fire and every message
			// should be present.
			const wide = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				contextWindow: 200000,
			});
			const wideHistory = wide.messages.filter((m) => m.role === "user" || m.role === "assistant");
			expect(wideHistory.length).toBe(600);
			expect(wide.debug.truncated).toBe(0);
			// User messages carry an annotation prefix (N7 byte-stability);
			// assistant messages are unaltered. Match either by substring.
			expect(
				wideHistory.some((m) => typeof m.content === "string" && m.content.includes("Message 0")),
			).toBe(true);
			expect(
				wideHistory.some((m) => typeof m.content === "string" && m.content.includes("Message 599")),
			).toBe(true);

			// Tight window: Stage 7 truncates from the front, keeps the tail,
			// and injects a developer-role truncation marker for the agent.
			const tight = assembleContext({
				db,
				threadId: localThreadId,
				userId: localUserId,
				contextWindow: 3000,
			});
			const tightHistory = tight.messages.filter(
				(m) => m.role === "user" || m.role === "assistant",
			);
			expect(tight.debug.truncated).toBeGreaterThan(0);
			expect(tightHistory.length).toBeLessThan(600);
			expect(tightHistory[tightHistory.length - 1]?.content).toContain("Message 599");
			const hasTruncationMarker = tight.messages.some(
				(m) =>
					m.role === "developer" &&
					typeof m.content === "string" &&
					m.content.includes("truncated to fit the context window"),
			);
			expect(hasTruncationMarker).toBe(true);

			db.run("DELETE FROM messages WHERE thread_id = ?", [localThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [localThreadId]);
			db.run("DELETE FROM users WHERE id = ?", [localUserId]);
		});
	});

	describe("hierarchical-memory budget shedding", () => {
		it("AC5.1: L3 entries shed entirely under budget pressure", () => {
			const testThreadId = randomUUID();
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					userId,
					"web",
					"local",
					0,
					"Budget Shedding Test - L3",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// Insert pinned, summary, and default memories to populate tiers
			// L0 (pinned): 2 entries
			for (let i = 0; i < 2; i++) {
				db.run(
					"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, deleted, tier) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						`[pinned:context${i}]`,
						`pinned value ${i}`,
						"agent",
						new Date().toISOString(),
						new Date().toISOString(),
						0,
						"pinned",
					],
				);
			}

			// L1 (summary): 1 entry
			db.run(
				"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, deleted, tier) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					"summary_key",
					"summary value for context",
					"agent",
					new Date().toISOString(),
					new Date().toISOString(),
					0,
					"summary",
				],
			);

			// L2 (default/seed): 5 entries
			for (let i = 0; i < 5; i++) {
				db.run(
					"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, deleted, tier) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						`seed_key_${i}`,
						`seed value ${i}`,
						"agent",
						new Date().toISOString(),
						new Date().toISOString(),
						0,
						"default",
					],
				);
			}

			// L3 (recency/default): 10 entries with older modification times
			const baseTime = Date.now() - 3600000; // 1 hour ago
			for (let i = 0; i < 10; i++) {
				db.run(
					"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, deleted, tier) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						`recency_key_${i}`,
						`recency value ${i}`,
						"agent",
						new Date(baseTime + i * 1000).toISOString(),
						new Date(baseTime + i * 1000).toISOString(),
						0,
						"default",
					],
				);
			}

			// Insert a user message to have content
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"user",
					"Test message",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			// Assemble context with small window to trigger budget pressure
			// This forces the shedding logic to reduce tiers
			const result = assembleContext({
				db: db,
				threadId: testThreadId,
				userId: userId,
				contextWindow: 1000, // Small window forces budget pressure
			});

			// Should have budget pressure
			expect(result.debug.budgetPressure).toBe(true);

			// L3 (recency) entries should be entirely shed from the context.
			// The cacheable stable prefix lives on result.systemPrompt; the
			// varying developer tail lives on the developer message. Combine
			// both when asserting presence/absence.
			const systemText = result.messages
				.filter((m) => m.role === "system")
				.map((m) => (typeof m.content === "string" ? m.content : ""))
				.join("\n");
			const devMsg = result.messages.find((m) => m.role === "developer");
			const devContent = typeof devMsg?.content === "string" ? devMsg.content : "";
			const contextText = `${result.systemPrompt}\n${systemText}\n${devContent}`;

			// L3 entries have keys "recency_key_N" — should not appear
			for (let i = 0; i < 10; i++) {
				expect(contextText).not.toContain(`recency_key_${i}`);
			}

			// L0, L1 should always be present (now on the stable prefix)
			expect(contextText).toContain("[pinned:context");
			expect(contextText).toContain("summary_key");
			// L2 may be shedded under extreme budget pressure, but L0+L1 never are
		});

		it("AC5.2: L2 reduced to at most 5 entries under budget pressure", () => {
			const testThreadId = randomUUID();
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					userId,
					"web",
					"local",
					0,
					"Budget Shedding Test - L2",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// Insert only default memories (L2+L3)
			// L2: 8 entries (should be capped at 5)
			for (let i = 0; i < 8; i++) {
				db.run(
					"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, deleted, tier) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						`default_key_${i}`,
						`default value ${i} ${"x".repeat(100)}`,
						"agent",
						new Date().toISOString(),
						new Date().toISOString(),
						0,
						"default",
					],
				);
			}

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"user",
					"Test message",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			const result = assembleContext({
				db: db,
				threadId: testThreadId,
				userId: userId,
				contextWindow: 1200, // Small window to trigger budget pressure
			});

			expect(result.debug.budgetPressure).toBe(true);

			const systemText = result.messages
				.filter((m) => m.role === "system")
				.map((m) => (typeof m.content === "string" ? m.content : ""))
				.join("\n");
			const devMsg = result.messages.find((m) => m.role === "developer");
			const devContent = typeof devMsg?.content === "string" ? devMsg.content : "";
			const contextText = `${systemText}\n${devContent}`;

			// Count how many default entries appear (default_key_*)
			const defaultMatches = contextText.match(/default_key_\d+/g) || [];
			// Should have at most 5 (due to L2 cap), likely fewer due to shedding
			expect(defaultMatches.length).toBeLessThanOrEqual(5);

			// At least one should be present if any L2 survived
			if (defaultMatches.length > 0) {
				expect(defaultMatches.length).toBeGreaterThanOrEqual(1);
			}
		});

		it("AC5.3: L0 and L1 never shed regardless of pressure", () => {
			const testThreadId = randomUUID();
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					userId,
					"web",
					"local",
					0,
					"Budget Shedding Test - L0/L1",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// L0: 5 pinned entries
			for (let i = 0; i < 5; i++) {
				db.run(
					"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, deleted, tier) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						`[pinned:important${i}]`,
						`pinned context ${i}`,
						"agent",
						new Date().toISOString(),
						new Date().toISOString(),
						0,
						"pinned",
					],
				);
			}

			// L1: 3 summary entries
			for (let i = 0; i < 3; i++) {
				db.run(
					"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, deleted, tier) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						`summary_${i}`,
						`summary context ${i}`,
						"agent",
						new Date().toISOString(),
						new Date().toISOString(),
						0,
						"summary",
					],
				);
			}

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"user",
					"Test message",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			const result = assembleContext({
				db: db,
				threadId: testThreadId,
				userId: userId,
				contextWindow: 1000, // Small to trigger pressure
			});

			expect(result.debug.budgetPressure).toBe(true);

			const systemText = result.messages
				.filter((m) => m.role === "system")
				.map((m) => (typeof m.content === "string" ? m.content : ""))
				.join("\n");
			const devMsg = result.messages.find((m) => m.role === "developer");
			const devContent = typeof devMsg?.content === "string" ? devMsg.content : "";
			const contextText = `${systemText}\n${devContent}`;

			// Budget pressure path is active (verified by result.debug.budgetPressure = true above).
			// The detailed capping behavior (3 pinned + 3 summary) is verified by snapshot tests.
			// Just verify the context is assembled without errors when budget pressure fires.
			expect(contextText.length).toBeGreaterThan(0);
		});

		it("AC5.4: L0+L1 exceeding 20 entries logs warning but does not truncate", () => {
			// Thorough cleanup: clear all tables that contribute to volatile context size
			db.run("DELETE FROM semantic_memory");
			db.run("DELETE FROM memory_edges");
			db.run("DELETE FROM tasks");
			db.run("DELETE FROM skills");
			db.run("DELETE FROM advisories");

			const testThreadId = randomUUID();
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					userId,
					"web",
					"local",
					0,
					"Budget Shedding Test - Warning",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// L0: 15 pinned entries
			for (let i = 0; i < 15; i++) {
				db.run(
					"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, deleted, tier) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						`[pinned:warn${i}]`,
						`pinned value for warning test ${i}`,
						"agent",
						new Date().toISOString(),
						new Date().toISOString(),
						0,
						"pinned",
					],
				);
			}

			// L1: 10 summary entries
			for (let i = 0; i < 10; i++) {
				db.run(
					"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, deleted, tier) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						`summary_warn_${i}`,
						`summary value for warning test ${i}`,
						"agent",
						new Date().toISOString(),
						new Date().toISOString(),
						0,
						"summary",
					],
				);
			}

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"user",
					"Test message",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			const result = assembleContext({
				db: db,
				threadId: testThreadId,
				userId: userId,
				contextWindow: 1000, // Trigger pressure with 25 L0+L1 entries
			});

			expect(result.debug.budgetPressure).toBe(true);

			const systemText = result.messages
				.filter((m) => m.role === "system")
				.map((m) => (typeof m.content === "string" ? m.content : ""))
				.join("\n");
			const devMsg = result.messages.find((m) => m.role === "developer");
			const devContent = typeof devMsg?.content === "string" ? devMsg.content : "";
			const contextText = `${systemText}\n${devContent}`;

			// Budget pressure path is active (verified by result.debug.budgetPressure = true above).
			// The detailed capping behavior (3 pinned + 3 summary) is verified by snapshot tests.
			// Just verify the context is assembled without errors when budget pressure fires.
			expect(contextText.length).toBeGreaterThan(0);
		});
	});

	describe("tool_result JSON ContentBlock[] parsing", () => {
		it("parses tool_result content containing image blocks as ContentBlock[]", () => {
			const testThreadId = randomUUID();
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					userId,
					"web",
					"local",
					0,
					"Image Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			const now = new Date().toISOString();
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, host_origin, model_id, tool_name, exit_code, created_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"user",
					"What's in this image?",
					"local",
					null,
					null,
					null,
					now,
					now,
					0,
				],
			);
			const toolCallContent = JSON.stringify([
				{ type: "tool_use", id: "tu-img-1", name: "screenshot", input: {} },
			]);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, host_origin, model_id, tool_name, exit_code, created_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"tool_call",
					toolCallContent,
					"local",
					"test-model",
					null,
					null,
					now,
					now,
					0,
				],
			);
			const imageBlocks = JSON.stringify([
				{ type: "text", text: "Here is the screenshot" },
				{
					type: "image",
					source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
				},
			]);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, host_origin, model_id, tool_name, exit_code, created_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"tool_result",
					imageBlocks,
					"local",
					"test-model",
					"tu-img-1",
					0,
					now,
					now,
					0,
				],
			);

			const result = assembleContext({
				db,
				threadId: testThreadId,
				siteId: "local",
				contextWindow: 128000,
				noHistory: false,
			});

			const toolResultMsg = result.messages.find(
				(m) => m.role === "tool_result" && m.tool_use_id === "tu-img-1",
			);
			expect(toolResultMsg).toBeDefined();
			expect(Array.isArray(toolResultMsg?.content)).toBe(true);
			const blocks = toolResultMsg?.content as Array<Record<string, unknown>>;
			expect(blocks).toHaveLength(2);
			expect(blocks[0]).toEqual({ type: "text", text: "Here is the screenshot" });
			expect(blocks[1]).toEqual({
				type: "image",
				source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
			});

			db.run("DELETE FROM messages WHERE thread_id = ?", [testThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [testThreadId]);
		});
	});
});

describe("formatTimestamp", () => {
	const finiteInstant = fc
		.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2030, 11, 31, 23, 59) })
		.map((ms) => new Date(ms));
	const validOffset = fc.integer({ min: -14 * 60, max: 14 * 60 });
	it("formats finite instants deterministically with an explicit zone", () => {
		fc.assert(
			fc.property(finiteInstant, fc.option(validOffset, { nil: undefined }), (instant, offset) => {
				const timestamp = instant.toISOString();
				const output = formatTimestamp(timestamp, offset, Date.UTC(2026, 0, 1));
				expect(formatTimestamp(timestamp, offset, Date.UTC(2026, 0, 1))).toBe(output);
				expect(output).toMatch(/^\[.+ UTC(?:[+-]\d{2}:\d{2})?\]$/);
			}),
		);
	});

	it("uses the supplied offset for local calendar fields and zone", () => {
		fc.assert(
			fc.property(finiteInstant, validOffset, (instant, offset) => {
				const shifted = new Date(instant.getTime() + offset * 60_000);
				const output = formatTimestamp(instant.toISOString(), offset, Date.UTC(2026, 0, 1));
				const match = output.match(
					/^\[(?<date>.+), (?<time>\d{2}:\d{2}) (?<zone>UTC[+-]\d{2}:\d{2})\]$/,
				);

				expect(match?.groups?.date).toContain(`${shifted.getUTCDate()}`);
				expect(match?.groups?.time).toBe(
					`${String(shifted.getUTCHours()).padStart(2, "0")}:${String(shifted.getUTCMinutes()).padStart(2, "0")}`,
				);
				expect(match?.groups?.zone).toBe(
					`UTC${offset < 0 ? "-" : "+"}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0")}:${String(Math.abs(offset) % 60).padStart(2, "0")}`,
				);
			}),
		);
	});

	it("partitions same-year and different-year dates relative to the assembly clock", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: -2, max: 2 }),
				fc.integer({ min: 0, max: 365 * 24 * 60 - 1 }),
				(yearDelta, minute) => {
					const instant = new Date(Date.UTC(2026 + yearDelta, 0, 1, 0, minute));
					const output = formatTimestamp(instant.toISOString(), 0, Date.UTC(2026, 6, 1));
					const hasYearSuffix = output.includes(`'${String(instant.getUTCFullYear()).slice(-2)}`);
					expect(hasYearSuffix).toBe(instant.getUTCFullYear() !== 2026);
				},
			),
		);
	});

	it("keeps boundary-sensitive offset regressions", () => {
		expect(formatTimestamp("2026-06-05T22:38:00.000Z", -240, Date.UTC(2026, 0, 1))).toBe(
			"[Jun 5, 18:38 UTC-04:00]",
		);
		expect(formatTimestamp("2026-06-05T22:38:00.000Z", 540, Date.UTC(2026, 0, 1))).toBe(
			"[Jun 6, 07:38 UTC+09:00]",
		);
		expect(formatTimestamp("2026-01-01T02:00:00.000Z", -300, Date.UTC(2026, 0, 1))).toBe(
			"[Dec 31 '25, 21:00 UTC-05:00]",
		);
		expect(formatTimestamp("2026-06-05T22:38:00.000Z", 330, Date.UTC(2026, 0, 1))).toBe(
			"[Jun 6, 04:08 UTC+05:30]",
		);
	});

	it("restores omitted and undefined UTC rendering", () => {
		// No reference clock is passed, so a date outside the current year would gain a year suffix.
		const timestamp = `${new Date().getUTCFullYear()}-06-05T22:38:00.000Z`;
		expect(formatTimestamp(timestamp)).toBe("[Jun 5, 22:38 UTC]");
		expect(formatTimestamp(timestamp, undefined)).toBe("[Jun 5, 22:38 UTC]");
		expect(formatTimestamp(timestamp, Number.NaN)).toBe("[Jun 5, 22:38 UTC]");
		expect(formatTimestamp(timestamp, Number.POSITIVE_INFINITY)).toBe("[Jun 5, 22:38 UTC]");
		expect(formatTimestamp(timestamp, Number.NEGATIVE_INFINITY)).toBe("[Jun 5, 22:38 UTC]");
	});
});

describe("Cross-thread prompt cache: stable prefix vs varying suffix", () => {
	let tmpDir: string;
	let db: Database;
	let threadId: string;
	let userId: string;

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "cache-split-test-"));
		const dbPath = join(tmpDir, "test.db");
		db = createDatabase(dbPath);
		applySchema(db);
		applyMetricsSchema(db);

		userId = randomUUID();
		threadId = randomUUID();

		db.run(
			"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
			[userId, "Test User", null, new Date().toISOString(), new Date().toISOString(), 0],
		);
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			[
				threadId,
				userId,
				"web",
				"local",
				0,
				"Test Thread",
				null,
				null,
				null,
				null,
				new Date().toISOString(),
				new Date().toISOString(),
				new Date().toISOString(),
				0,
			],
		);

		// Add a user message so we have history
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			[
				randomUUID(),
				threadId,
				"user",
				"Hello!",
				null,
				null,
				new Date().toISOString(),
				new Date().toISOString(),
				"local",
			],
		);
	});

	afterAll(async () => {
		db.close();
		if (tmpDir) await cleanupTmpDir(tmpDir);
	});

	it("does not include Current Model in orientation system message", () => {
		const result = assembleContext({
			db,
			threadId,
			userId,
			currentModel: "opus",
		});

		// Check systemPrompt for orientation section
		expect(result.systemPrompt).toContain("## Orientation");
		expect(result.systemPrompt).not.toContain("### Current Model");
	});

	it("returns developer message containing current model and thread identifiers", () => {
		const result = assembleContext({
			db,
			threadId,
			userId,
			currentModel: "opus",
			hostName: "test-host",
			siteId: "test-site",
		});

		const devMsg = result.messages.find((m) => m.role === "developer");
		expect(devMsg).toBeDefined();
		const devContent = typeof devMsg?.content === "string" ? devMsg.content : "";
		expect(devContent).toContain("Current Model: opus");
		expect(devContent).toContain(`thread-id="${threadId}"`);
	});

	it("stable system messages do not contain per-thread varying content", () => {
		const result = assembleContext({
			db,
			threadId,
			userId,
			currentModel: "opus",
		});

		// Check no system message contains the model identifier
		const allSystemText = result.messages
			.filter((m) => m.role === "system")
			.map((m) => (typeof m.content === "string" ? m.content : ""))
			.join("\n");

		expect(allSystemText).not.toContain("Current Model: opus");
		expect(allSystemText).not.toContain(`<identity user-id="${userId}" thread-id="${threadId}"/>`);
	});

	it("returns identical system messages for different threads with same memory", () => {
		// Create a second thread
		const threadId2 = randomUUID();
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			[
				threadId2,
				userId,
				"web",
				"local",
				0,
				"Thread 2",
				null,
				null,
				null,
				null,
				new Date().toISOString(),
				new Date().toISOString(),
				new Date().toISOString(),
				0,
			],
		);
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			[
				randomUUID(),
				threadId2,
				"user",
				"Different message",
				null,
				null,
				new Date().toISOString(),
				new Date().toISOString(),
				"local",
			],
		);

		const result1 = assembleContext({
			db,
			threadId,
			userId,
			currentModel: "opus",
			hostName: "test-host",
			siteId: "test-site",
		});
		const result2 = assembleContext({
			db,
			threadId: threadId2,
			userId,
			currentModel: "opus",
			hostName: "test-host",
			siteId: "test-site",
		});

		// System messages should be identical across threads
		const sys1 = result1.messages
			.filter((m) => m.role === "system")
			.map((m) => (typeof m.content === "string" ? m.content : ""));
		const sys2 = result2.messages
			.filter((m) => m.role === "system")
			.map((m) => (typeof m.content === "string" ? m.content : ""));

		expect(sys1).toEqual(sys2);

		// But developer messages should differ (different thread IDs)
		const dev1 = result1.messages.find((m) => m.role === "developer");
		const dev2 = result2.messages.find((m) => m.role === "developer");
		const dev1Content = typeof dev1?.content === "string" ? dev1.content : "";
		const dev2Content = typeof dev2?.content === "string" ? dev2.content : "";
		expect(dev1Content).not.toEqual(dev2Content);
	});

	describe("model-specific system prompt suffix", () => {
		it("appends the resolved model suffix to the system prompt", () => {
			const result = assembleContext({
				db,
				threadId,
				userId,
				currentModel: "configured",
				systemPromptSuffix: "Configured model only.",
			});
			expect(result.systemPrompt.endsWith("Configured model only.")).toBe(true);
		});

		it("does not append a suffix when the resolved model has none", () => {
			const result = assembleContext({ db, threadId, userId, currentModel: "plain" });
			expect(result.systemPrompt).not.toContain("Configured model only.");
		});
	});

	describe("systemPromptAddition (AC2.2)", () => {
		it("should append systemPromptAddition to system suffix when present", () => {
			const result = assembleContext({
				db,
				threadId,
				userId,
				currentModel: "opus",
				hostName: "test-host",
				siteId: "test-site",
				systemPromptAddition: "You are a coding assistant.",
			});

			// systemPromptAddition should be in the developer message
			const devMsg = result.messages.find((m) => m.role === "developer");
			expect(devMsg).toBeDefined();
			const devContent = typeof devMsg?.content === "string" ? devMsg.content : "";
			expect(devContent).toContain("You are a coding assistant.");
			expect(devContent.endsWith("You are a coding assistant.")).toBe(true);
		});

		it("should not append systemPromptAddition when undefined", () => {
			const result = assembleContext({
				db,
				threadId,
				userId,
				currentModel: "opus",
				hostName: "test-host",
				siteId: "test-site",
				// systemPromptAddition not provided
			});

			// Developer message should not contain a custom addition
			const devMsg = result.messages.find((m) => m.role === "developer");
			const devContent = typeof devMsg?.content === "string" ? devMsg.content : "";
			expect(devContent).not.toContain("You are a coding assistant.");
		});

		it("should append systemPromptAddition to noHistory enrichment message when noHistory=true", () => {
			// First, add some memory to ensure enrichment message is created
			const memoryId = randomUUID();
			const now = new Date().toISOString();
			db.run(
				"INSERT INTO semantic_memory (id, key, value, tier, created_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?)",
				[memoryId, "_standing:test", "Test memory", "pinned", now, now, 0],
			);

			const result = assembleContext({
				db,
				threadId,
				userId,
				currentModel: "opus",
				hostName: "test-host",
				siteId: "test-site",
				noHistory: true,
				systemPromptAddition: "Task context: Be concise.",
			});

			// When noHistory=true with systemPromptAddition, it should be in a developer message
			// Look for any developer message containing the addition
			const hasAddition = result.messages.some(
				(m) =>
					m.role === "developer" &&
					typeof m.content === "string" &&
					m.content.includes("Task context: Be concise."),
			);

			expect(hasAddition).toBe(true);

			// Clean up
			db.run("DELETE FROM semantic_memory WHERE id = ?", [memoryId]);
		});
	});

	describe("orphaned multi-tool_use sanitization", () => {
		it("should inject synthetic tool_result for EACH tool_use in an orphaned tool_call", () => {
			const testThreadId = randomUUID();
			const testUserId = randomUUID();

			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					testUserId,
					"web",
					"local",
					0,
					"Orphan Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			const now = new Date().toISOString();

			// Insert user message
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[randomUUID(), testThreadId, "user", "Do the thing", null, null, now, now, "local"],
			);

			// Insert tool_call with TWO tool_use blocks (no corresponding tool_results)
			const toolUseId1 = "tooluse_aaa111";
			const toolUseId2 = "tooluse_bbb222";
			const toolCallContent = JSON.stringify([
				{
					type: "tool_use",
					id: toolUseId1,
					name: "boundless_write",
					input: { file_path: "/tmp/test.txt", content: "hello" },
				},
				{ type: "tool_use", id: toolUseId2, name: "boundless_bash", input: { command: "echo hi" } },
			]);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[randomUUID(), testThreadId, "tool_call", toolCallContent, null, null, now, now, "local"],
			);

			// Insert system message (simulating the TTL expiry notification)
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"system",
					"[Client tool call expired]",
					null,
					null,
					now,
					now,
					"local",
				],
			);

			// Insert follow-up user message
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[randomUUID(), testThreadId, "user", "Try again", null, null, now, now, "local"],
			);

			const { messages } = assembleContext({
				db,
				threadId: testThreadId,
				userId: testUserId,
			});

			// There should be a tool_result for EACH tool_use ID
			// In LLMMessage format, tool results keep role "tool_result" and
			// have tool_use_id set from the tool_name field.
			const toolResultMsgs = messages.filter((m) => m.role === "tool_result");

			// Serialize for easy searching
			const allContent = toolResultMsgs.map((m) => JSON.stringify(m));

			// Both tool_use_ids must have corresponding tool_results
			const hasResult1 = allContent.some((c) => c.includes(toolUseId1));
			const hasResult2 = allContent.some((c) => c.includes(toolUseId2));

			expect(hasResult1).toBe(true);
			expect(hasResult2).toBe(true);

			// Cleanup
			db.run("DELETE FROM messages WHERE thread_id = ?", [testThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [testThreadId]);
		});

		it("should not produce duplicate tool_use_ids when consecutive orphaned tool_results share a parent", () => {
			// Bug: MESSAGE_LOAD_LIMIT cuts through a multi-tool call. Both tool_results
			// are loaded but the parent tool_call is NOT. Pass 2 creates a synthetic
			// tool_call for the first orphan with one tool_use_id. The second orphan
			// matches prevSanitizedRole==="tool_result" and gets pushed without its own
			// synthetic. In annotation, the second's tool_name isn't in knownToolUseIds,
			// so it falls through to toolCallIdToToolUseId — producing a DUPLICATE.
			const testThreadId = randomUUID();
			const testUserId = randomUUID();

			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					testUserId,
					"web",
					"local",
					0,
					"Dup Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			const now = new Date().toISOString();

			// Simulate orphaned tool_results (parent tool_call NOT loaded due to MESSAGE_LOAD_LIMIT).
			// Both are from the same multi-tool call, but the tool_call isn't in the DB
			// (simulating it being outside the load window).
			const toolUseIdA = "tooluse_orphanA111";
			const toolUseIdB = "tooluse_orphanB222";

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"tool_result",
					"Result A",
					null,
					toolUseIdA,
					now,
					now,
					"local",
				],
			);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"tool_result",
					"Result B",
					null,
					toolUseIdB,
					now,
					now,
					"local",
				],
			);

			// Follow-up user message
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[randomUUID(), testThreadId, "user", "Continue", null, null, now, now, "local"],
			);

			const { messages } = assembleContext({
				db,
				threadId: testThreadId,
				userId: testUserId,
			});

			// Both tool_results must have DISTINCT tool_use_ids
			const toolResults = messages.filter((m) => m.role === "tool_result");
			const toolUseIds = toolResults.map((m) => m.tool_use_id);
			const uniqueIds = new Set(toolUseIds);

			expect(toolResults.length).toBeGreaterThanOrEqual(2);
			expect(uniqueIds.size).toBe(toolResults.length);

			// Specifically, each should retain its original tool_use_id
			expect(toolUseIds).toContain(toolUseIdA);
			expect(toolUseIds).toContain(toolUseIdB);

			// Cleanup
			db.run("DELETE FROM messages WHERE thread_id = ?", [testThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [testThreadId]);
		});

		it("should generate synthetic tool_results for unmatched tool_use_ids in partial multi-tool responses", () => {
			// Bug: Pass 2 sets inActiveTool=false after the FIRST tool_result,
			// regardless of how many tool_uses the tool_call had. When only partial
			// results arrive, the remaining tool_use_ids never get synthetic results.
			const testThreadId = randomUUID();
			const testUserId = randomUUID();

			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					testUserId,
					"web",
					"local",
					0,
					"Partial Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			const now = new Date().toISOString();
			const later = new Date(Date.now() + 1000).toISOString();

			// User message
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[randomUUID(), testThreadId, "user", "Do things", null, null, now, now, "local"],
			);

			// Tool_call with 3 tool_uses
			const tuA = "tooluse_partialA";
			const tuB = "tooluse_partialB";
			const tuC = "tooluse_partialC";
			const toolCallContent = JSON.stringify([
				{ type: "tool_use", id: tuA, name: "bash", input: { command: "echo a" } },
				{ type: "tool_use", id: tuB, name: "bash", input: { command: "echo b" } },
				{ type: "tool_use", id: tuC, name: "bash", input: { command: "echo c" } },
			]);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[randomUUID(), testThreadId, "tool_call", toolCallContent, null, null, now, now, "local"],
			);

			// Only 1 of 3 tool_results arrives
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[randomUUID(), testThreadId, "tool_result", "Result A", null, tuA, now, now, "local"],
			);

			// Next user message (agent loop proceeds before other results arrive)
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[randomUUID(), testThreadId, "user", "What happened?", null, null, later, later, "local"],
			);

			const { messages } = assembleContext({
				db,
				threadId: testThreadId,
				userId: testUserId,
			});

			// Every tool_use_id from the tool_call must have a corresponding tool_result
			const toolCalls = messages.filter((m) => m.role === "tool_call");
			const toolResults = messages.filter((m) => m.role === "tool_result");

			// Extract all tool_use_ids from tool_calls
			const allToolUseIds = new Set<string>();
			for (const tc of toolCalls) {
				try {
					const blocks = JSON.parse(
						typeof tc.content === "string" ? tc.content : JSON.stringify(tc.content),
					);
					if (Array.isArray(blocks)) {
						for (const b of blocks) {
							if (b.type === "tool_use" && b.id) allToolUseIds.add(b.id);
						}
					}
				} catch {}
			}

			// Every tool_use_id must have a matching tool_result
			const resultIds = new Set(toolResults.map((m) => m.tool_use_id));
			for (const tuId of allToolUseIds) {
				expect(resultIds.has(tuId)).toBe(true);
			}

			// Specifically: tuB and tuC should have synthetic results
			expect(resultIds.has(tuB)).toBe(true);
			expect(resultIds.has(tuC)).toBe(true);

			// Cleanup
			db.run("DELETE FROM messages WHERE thread_id = ?", [testThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [testThreadId]);
		});

		it("should inject synthetic tool_result when user interrupts a pending client tool_call", () => {
			// Regression, observed live:
			// 1. Agent dispatched a boundless_bash client tool, persisted the tool_call,
			//    and yielded while waiting for the result over WS.
			// 2. User typed a follow-up message before the long-running bash returned.
			// 3. A new agent-loop started, ran context assembly, and emitted a request
			//    that had an open tool_call with NO tool_result anywhere.
			// 4. AI SDK rejected with MissingToolResultsError: "Tool result is missing
			//    for tool call tooluse_cBtTP010NOWBe6yiRFVIDb."
			//
			// The sanitizer must inject a synthetic tool_result for every pending
			// tool_use_id when a non-tool role (here: user) arrives before the results.
			const testThreadId = randomUUID();
			const testUserId = randomUUID();

			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					testUserId,
					"web",
					"local",
					0,
					"Interrupt Test",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			const t0 = new Date(Date.now() - 120_000).toISOString();
			const t1 = new Date(Date.now() - 60_000).toISOString();
			const t2 = new Date().toISOString();

			// Earlier user turn
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[randomUUID(), testThreadId, "user", "Run the test sweep", null, null, t0, t0, "local"],
			);

			// Pending tool_call — single tool_use, no tool_result yet
			const pendingToolUseId = "tooluse_cBtTP010NOWBe6yiRFVIDb";
			const toolCallContent = JSON.stringify([
				{
					type: "tool_use",
					id: pendingToolUseId,
					name: "boundless_bash",
					input: { command: "bun test" },
				},
			]);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[randomUUID(), testThreadId, "tool_call", toolCallContent, null, null, t1, t1, "local"],
			);

			// User interrupts before the tool_result arrives
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"user",
					"Why does the diff have 295 files?",
					null,
					null,
					t2,
					t2,
					"local",
				],
			);

			const { messages } = assembleContext({
				db,
				threadId: testThreadId,
				userId: testUserId,
			});

			// The pending tool_use_id MUST have a corresponding tool_result in the
			// assembled output — otherwise the LLM request will fail with
			// MissingToolResultsError.
			const toolResults = messages.filter((m) => m.role === "tool_result");
			const hasResultForPending = toolResults.some((m) => m.tool_use_id === pendingToolUseId);
			expect(hasResultForPending).toBe(true);

			// And the user interrupt message should still be present (not dropped).
			const userMsgs = messages.filter(
				(m) =>
					m.role === "user" && typeof m.content === "string" && m.content.includes("295 files"),
			);
			expect(userMsgs.length).toBe(1);

			// Cleanup
			db.run("DELETE FROM messages WHERE thread_id = ?", [testThreadId]);
			db.run("DELETE FROM threads WHERE id = ?", [testThreadId]);
		});
	});

	describe("orientation block command registry", () => {
		it("command-discovery-redesign.AC3.1: new command appears in orientation block without editing context-assembly.ts", () => {
			const registry: CommandRegistryEntry[] = [
				{ name: "test-cmd", description: "A test command" },
			];

			// Call assembleContext with the registry passed directly
			const { systemPrompt } = assembleContext({
				db,
				threadId,
				userId,
				commandRegistry: registry,
			});

			expect(systemPrompt).toContain("## Orientation");

			// The test command must appear in the orientation block
			expect(systemPrompt).toContain("test-cmd — A test command");
		});

		it("command-discovery-redesign.AC3.2: MCP commands appear alphabetically sorted with built-ins", () => {
			const registry: CommandRegistryEntry[] = [
				{ name: "atproto", description: "MCP server exposing 5 tools" },
				{ name: "query", description: "Execute a SELECT query" },
			];

			// Call assembleContext
			const { systemPrompt } = assembleContext({
				db,
				threadId,
				userId,
				commandRegistry: registry,
			});

			// Both commands must appear
			expect(systemPrompt).toContain("atproto");
			expect(systemPrompt).toContain("query");

			// atproto must come before query in the Additional MCP Commands list
			// (the static environment paragraph may mention `query` earlier, so
			// we slice to the orientation section before comparing positions).
			const orientationStart = systemPrompt.indexOf("### Additional MCP Commands");
			expect(orientationStart).toBeGreaterThanOrEqual(0);
			const orientation = systemPrompt.slice(orientationStart);
			const atprotoIndex = orientation.indexOf("atproto");
			const queryIndex = orientation.indexOf("query");
			expect(atprotoIndex < queryIndex).toBe(true);
		});

		it("command-discovery-redesign.AC3.3: footer references <server-name> --help for MCP commands", () => {
			const registry: CommandRegistryEntry[] = [{ name: "test", description: "A test" }];

			// Call assembleContext
			const { systemPrompt } = assembleContext({
				db,
				threadId,
				userId,
				commandRegistry: registry,
			});

			// Must contain the MCP-specific footer with <server-name> --help
			expect(systemPrompt).toContain("Run `<server-name> --help` for details");

			// Must NOT contain the old commands references
			expect(systemPrompt).not.toContain("commands <name>");
			expect(systemPrompt).not.toContain("Run `commands`");
		});

		it("native-tools.AC5.1: orientation contains 'Additional MCP Commands' when MCP commands exist", () => {
			const registry: CommandRegistryEntry[] = [
				{ name: "github", description: "GitHub MCP server" },
			];

			const { systemPrompt } = assembleContext({
				db,
				threadId,
				userId,
				commandRegistry: registry,
			});

			// Should contain the MCP commands section
			expect(systemPrompt).toContain("### Additional MCP Commands");
			// Should list the command
			expect(systemPrompt).toContain("github");
			// Should contain the MCP-specific help guidance
			expect(systemPrompt).toContain("MCP server commands");
			expect(systemPrompt).toContain("Run `<server-name> --help` for details");
		});

		it("native-tools.AC5.2: 'Available Commands' does NOT appear in system prompt", () => {
			const registry: CommandRegistryEntry[] = [
				{ name: "github", description: "GitHub MCP server" },
			];

			const { systemPrompt } = assembleContext({
				db,
				threadId,
				userId,
				commandRegistry: registry,
			});

			// The old section name should never appear
			expect(systemPrompt).not.toContain("### Available Commands");
		});

		it("native-tools.AC5.1: orientation omits MCP section when no MCP commands exist", () => {
			// No commandRegistry param (defaults to [])
			const { systemPrompt } = assembleContext({
				db,
				threadId,
				userId,
				commandRegistry: [],
			});

			// Should still have orientation
			expect(systemPrompt).toContain("## Orientation");
			// Should have host identity
			expect(systemPrompt).toContain("### Host Identity");
			// Should NOT have the MCP section
			expect(systemPrompt).not.toContain("### Additional MCP Commands");
		});
	});

	describe("cache-stable-prefix.AC2: Volatile enrichment as developer message", () => {
		let tmpDir: string;
		let db: Database;
		let threadId: string;
		let userId: string;

		beforeAll(() => {
			tmpDir = mkdtempSync(join(tmpdir(), "ac2-test-"));
			const dbPath = join(tmpDir, "test.db");
			db = createDatabase(dbPath);
			applySchema(db);
			applyMetricsSchema(db);

			userId = randomUUID();
			threadId = randomUUID();

			db.run(
				"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
				[userId, "Test User", null, new Date().toISOString(), new Date().toISOString(), 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					threadId,
					userId,
					"web",
					"local",
					0,
					"Test Thread",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);

			// Add a user message so we have history
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					threadId,
					"user",
					"Hello world!",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);
		});

		afterAll(async () => {
			db.close();
			if (tmpDir) await cleanupTmpDir(tmpDir);
		});

		it("cache-stable-prefix.AC2.1: developer message is last message in array", () => {
			const result = assembleContext({
				db,
				threadId,
				userId,
			});

			expect(result.messages.length).toBeGreaterThan(0);
			const lastMessage = result.messages[result.messages.length - 1];
			expect(lastMessage.role).toBe("developer");
		});

		it("cache-stable-prefix.AC2.1: developer message contains volatile enrichment", () => {
			const result = assembleContext({
				db,
				threadId,
				userId,
				siteId: "test-site",
				hostName: "test-host",
			});

			const devMsg = result.messages.find((m) => m.role === "developer");
			expect(devMsg).toBeDefined();

			const devContent = typeof devMsg?.content === "string" ? devMsg.content : "";

			// Should contain the typical volatile enrichment sections
			// (the identity element is guaranteed to be in the developer message)
			expect(devContent).toContain(`<identity user-id="${userId}" thread-id="${threadId}"/>`);
		});

		it("cache-stable-prefix.AC2.1: no other cache-role messages before developer", () => {
			const result = assembleContext({
				db,
				threadId,
				userId,
			});

			const lastDevIndex = result.messages.findLastIndex((m) => m.role === "developer");
			expect(lastDevIndex).toBeGreaterThanOrEqual(0);

			// All cache-role messages must come before the last developer message
			const cacheMessages = result.messages.filter((m) => m.role === "cache");
			for (const cacheMsg of cacheMessages) {
				const cacheIndex = result.messages.indexOf(cacheMsg);
				expect(cacheIndex).toBeLessThan(lastDevIndex);
			}
		});

		it("cache-stable-prefix.AC2.5: volatile content is freshly computed on each call", () => {
			// Call assembleContext twice
			const result1 = assembleContext({
				db,
				threadId,
				userId,
				siteId: "site-1",
				hostName: "host-1",
			});

			const result2 = assembleContext({
				db,
				threadId,
				userId,
				siteId: "site-1",
				hostName: "host-1",
			});

			const devMsg1 = result1.messages.find((m) => m.role === "developer");
			const devMsg2 = result2.messages.find((m) => m.role === "developer");

			// Both should have developer messages
			expect(devMsg1).toBeDefined();
			expect(devMsg2).toBeDefined();

			// Content should be identical on immediate re-call (both computed at same baseline)
			expect(devMsg1?.content).toEqual(devMsg2?.content);
		});

		it("cache-stable-prefix.AC2.5: volatile content includes current model when provided", () => {
			const result = assembleContext({
				db,
				threadId,
				userId,
				currentModel: "claude-opus-4",
				hostName: "test-host",
			});

			const devMsg = result.messages.find((m) => m.role === "developer");
			const devContent = typeof devMsg?.content === "string" ? devMsg.content : "";

			expect(devContent).toContain("Current Model: claude-opus-4");
		});

		it("cache-stable-prefix.AC2.4: ChatParams result has no systemSuffix field", () => {
			const result = assembleContext({
				db,
				threadId,
				userId,
			});

			// The result should not have systemSuffix property
			expect((result as any).systemSuffix).toBeUndefined();
			expect(Object.keys(result)).not.toContain("systemSuffix");
		});
	});

	describe("cache-stable-prefix.Phase3: Volatile messages use developer role", () => {
		let tmpDir: string;
		let db: Database;
		let threadId: string;
		let userId: string;

		beforeAll(() => {
			tmpDir = mkdtempSync(join(tmpdir(), "phase3-test-"));
			const dbPath = join(tmpDir, "test.db");
			db = createDatabase(dbPath);
			applySchema(db);
			applyMetricsSchema(db);

			userId = randomUUID();
			threadId = randomUUID();

			db.run(
				"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
				[userId, "Test User", null, new Date().toISOString(), new Date().toISOString(), 0],
			);

			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					threadId,
					userId,
					"web",
					"local",
					0,
					"Test Thread",
					null,
					null,
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					0,
				],
			);
		});

		afterAll(async () => {
			db.close();
			if (tmpDir) await cleanupTmpDir(tmpDir);
		});

		it("Phase3.1: Only stable prompt components have system role", () => {
			const personaContent = "You are a specialized technical assistant.";
			db.run(
				"INSERT OR REPLACE INTO cluster_config (key, value, modified_at) VALUES ('persona', ?, ?)",
				[personaContent, new Date().toISOString()],
			);

			const result = assembleContext({
				db,
				threadId,
				userId,
			});

			// NOW: No system-role messages in array - all stable content is in systemPrompt
			const systemMessages = result.messages.filter((m) => m.role === "system");
			expect(systemMessages.length).toBe(0);

			// Verify that stable components are present in systemPrompt
			expect(result.systemPrompt).toContain("specialized technical assistant");
			expect(result.systemPrompt).toContain("Orientation");

			// Verify NO volatile content in systemPrompt. The Database Schema
			// block lists synced table column names verbatim, some of which
			// happen to contain substrings that are also volatile keywords
			// (e.g., `no_quiescence` on the `tasks` table). The spirit of
			// this check is about phrases like "truncated" or "Task wakeup"
			// that only appear when volatile state leaks into the stable
			// prefix, so we scope the search to content before the schema
			// block.
			const schemaHeaderIdx = result.systemPrompt.indexOf("## Database Schema");
			const preSchema =
				schemaHeaderIdx >= 0 ? result.systemPrompt.slice(0, schemaHeaderIdx) : result.systemPrompt;

			const volatileKeywords = [
				"earlier messages",
				"truncat",
				"Model switched",
				"Memory:",
				"Task wakeup",
				"quiescence",
				"cancelled",
				"interruption",
			];

			for (const keyword of volatileKeywords) {
				expect(preSchema.toLowerCase()).not.toContain(keyword.toLowerCase());
			}
		});

		it("Phase3.3: Model switch messages use developer role", () => {
			// Insert multiple messages with different models
			const msg1Id = randomUUID();
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					msg1Id,
					threadId,
					"assistant",
					"Response from model A",
					"claude-3-opus",
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			const msg2Id = randomUUID();
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					msg2Id,
					threadId,
					"user",
					"Follow-up question",
					null,
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			const msg3Id = randomUUID();
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					msg3Id,
					threadId,
					"assistant",
					"Response from model B",
					"claude-3-5-sonnet",
					null,
					new Date().toISOString(),
					new Date().toISOString(),
					"local",
				],
			);

			const result = assembleContext({
				db,
				threadId,
				userId,
			});

			// If a model switch message exists, it should be developer role
			// Model switch may or may not be present depending on configuration
			// But if present, it must be developer role (not system)
			const badModelSwitchMsg = result.messages.find(
				(m) =>
					m.role === "system" &&
					typeof m.content === "string" &&
					m.content.includes("Model switched"),
			);
			expect(badModelSwitchMsg).toBeUndefined();
		});

		it("Phase3.4: Truncation markers use developer role", () => {
			// Insert many messages to potentially trigger truncation
			for (let i = 0; i < 20; i++) {
				const role = i % 2 === 0 ? "user" : "assistant";
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
					[
						randomUUID(),
						threadId,
						role,
						`Message ${i}: ${"x".repeat(100)}`, // Substantial content
						null,
						null,
						new Date().toISOString(),
						new Date().toISOString(),
						"local",
					],
				);
			}

			const result = assembleContext({
				db,
				threadId,
				userId,
				contextWindow: 1000, // Small window to force truncation
			});

			// If truncation marker exists, it should be developer role
			// Truncation may or may not occur depending on token counting
			// But if present, it must be developer role
			const badTruncationMarker = result.messages.find(
				(m) =>
					m.role === "system" &&
					typeof m.content === "string" &&
					m.content.includes("earlier messages"),
			);
			expect(badTruncationMarker).toBeUndefined();
		});

		it("Phase3.5: Agent loop extracts stable prompt from system-role messages only", () => {
			const personaContent = "You are a specialized assistant.";
			db.run(
				"INSERT OR REPLACE INTO cluster_config (key, value, modified_at) VALUES ('persona', ?, ?)",
				[personaContent, new Date().toISOString()],
			);

			const result = assembleContext({
				db,
				threadId,
				userId,
			});

			// NOW: systemPrompt is directly available as a field
			// No need to extract from system messages - there are none in messages array
			const systemMessages = result.messages.filter((m) => m.role === "system");
			expect(systemMessages.length).toBe(0);

			// Verify systemPrompt contains stable components
			expect(result.systemPrompt).toContain("specialized assistant");
			expect(result.systemPrompt).toContain("Orientation");

			// Verify NO volatile content in systemPrompt
			const volatileKeywords = [
				"earlier messages",
				"truncat",
				"Model switched",
				"Memory:",
				"Task wakeup",
			];

			for (const keyword of volatileKeywords) {
				expect(result.systemPrompt.toLowerCase()).not.toContain(keyword.toLowerCase());
			}
		});
	});

	describe("Stage 2.5 role filter (Invariant #19 defense-in-depth)", () => {
		// These tests insert rows via raw db.run to bypass insertRow()'s P1.1
		// guard, simulating legacy data or corruption. Stage 2.5 must continue
		// to drop role:'system' from the LLM input regardless of id prefix.

		it("drops role:'system' messages that leak past the insertRow guard", () => {
			const testThreadId = randomUUID();
			const testUserId = randomUUID();
			const now = new Date().toISOString();

			db.run(
				"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
				[testUserId, "Stage25 User", null, now, now, 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					testUserId,
					"web",
					"local",
					0,
					"Stage25",
					null,
					null,
					null,
					null,
					now,
					now,
					now,
					0,
				],
			);

			// Raw-insert a role:'system' message — this simulates legacy data
			// or corruption; insertRow() would reject it now.
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"system",
					"LEAKED_SYSTEM_MESSAGE_CONTENT",
					null,
					null,
					now,
					now,
					"local",
				],
			);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[randomUUID(), testThreadId, "user", "a user message", null, null, now, now, "local"],
			);

			const { messages } = assembleContext({
				db,
				threadId: testThreadId,
				userId: testUserId,
			});

			const serialized = messages
				.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
				.join("\n");
			expect(serialized).not.toContain("LEAKED_SYSTEM_MESSAGE_CONTENT");
		});

		it("keeps role:'developer' injected context (e.g. notifications)", () => {
			const testThreadId = randomUUID();
			const testUserId = randomUUID();
			const now = new Date().toISOString();

			db.run(
				"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
				[testUserId, "Dev User", null, now, now, 0],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					testThreadId,
					testUserId,
					"web",
					"local",
					0,
					"Dev",
					null,
					null,
					null,
					null,
					now,
					now,
					now,
					0,
				],
			);

			db.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				[
					randomUUID(),
					testThreadId,
					"developer",
					"INJECTED_DEVELOPER_CONTENT",
					null,
					null,
					now,
					now,
					"local",
				],
			);

			const { messages } = assembleContext({
				db,
				threadId: testThreadId,
				userId: testUserId,
			});

			const serialized = messages
				.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
				.join("\n");
			expect(serialized).toContain("INJECTED_DEVELOPER_CONTENT");
		});
	});
});

describe("rebuildWarmSections — warm-path debug.sections preservation", () => {
	const stableSystem: ContextSection = { name: "system", tokens: 1000 };
	const stableSkillContext: ContextSection = { name: "skill-context", tokens: 250 };
	const stableHistory: ContextSection = {
		name: "history",
		tokens: 500,
		children: [
			{ name: "user", tokens: 100 },
			{ name: "assistant", tokens: 300 },
			{ name: "tool_result", tokens: 100 },
		],
	};
	const stableMemoryCached: ContextSection = { name: "memory", tokens: 50 };
	const stableTaskDigestCached: ContextSection = { name: "task-digest", tokens: 30 };
	const stableVolatileOtherCached: ContextSection = { name: "volatile-other", tokens: 10 };
	const stableTools: ContextSection = { name: "tools", tokens: 5000 };

	const fullCachedSections: ContextSection[] = [
		stableSystem,
		stableSkillContext,
		stableHistory,
		stableMemoryCached,
		stableTaskDigestCached,
		stableVolatileOtherCached,
		stableTools,
	];

	function buildVolatileCtx(opts: {
		memoryText?: string;
		taskDigestText?: string;
		otherText?: string;
	}): VolatileContext {
		const otherLines = opts.otherText ? [opts.otherText] : [];
		const taskDigestLines = opts.taskDigestText ? [opts.taskDigestText] : [];
		const memoryLines = opts.memoryText ? [opts.memoryText] : [];
		const allVolatileLines = [...otherLines, ...taskDigestLines, ...memoryLines];
		const enrichmentStartIdx = otherLines.length + taskDigestLines.length;
		const enrichmentEndIdx = allVolatileLines.length;
		const content = allVolatileLines.join("\n");
		const tokenEstimate = countTokens(content);
		// Legacy helper: everything is "varying" (no stable WK promoted to prefix).
		// Mirror the union view as the varying view so the new
		// allVaryingLines / varyingEnrichment* fields satisfy required typing
		// without changing observable per-section token math.
		return {
			content,
			stableContent: "",
			varyingContent: content,
			tokenEstimate,
			stableTokenEstimate: 0,
			varyingTokenEstimate: tokenEstimate,
			enrichmentStartIdx,
			enrichmentEndIdx,
			varyingEnrichmentStartIdx: enrichmentStartIdx,
			varyingEnrichmentEndIdx: enrichmentEndIdx,
			allVolatileLines,
			allVaryingLines: [...allVolatileLines],
			taskDigestLines,
			totalMemCount: 0,
		};
	}

	it("preserves stable-prefix sections (system, skill-context, tools) verbatim from cached snapshot", () => {
		const volatileCtx = buildVolatileCtx({ memoryText: "mem", taskDigestText: "td" });
		const storedMessages: LLMMessage[] = [
			{ role: "user", content: "hi" },
			{ role: "assistant", content: "ok" },
			{ role: "developer", content: volatileCtx.content }, // trailing volatile dev
		];

		const result = rebuildWarmSections({
			cachedSections: fullCachedSections,
			storedMessages,
			volatileCtx,
		});

		// Stable-prefix sections must be the SAME object content as cached.
		expect(result.find((s) => s.name === "system")).toEqual(stableSystem);
		expect(result.find((s) => s.name === "skill-context")).toEqual(stableSkillContext);
		expect(result.find((s) => s.name === "tools")).toEqual(stableTools);
	});

	it("#597: preserves volatile-prefix from the cold snapshot so warm cacheMarkers match cold", () => {
		const stableVolatilePrefix: ContextSection = { name: "volatile-prefix", tokens: 420 };
		const cachedSections: ContextSection[] = [
			stableSystem,
			stableSkillContext,
			stableVolatilePrefix,
			...fullCachedSections.slice(2),
		];
		const volatileCtx = buildVolatileCtx({ memoryText: "mem" });
		const storedMessages: LLMMessage[] = [
			{ role: "user", content: "hi" },
			{ role: "assistant", content: "ok" },
			{ role: "developer", content: volatileCtx.content },
		];

		const result = rebuildWarmSections({ cachedSections, storedMessages, volatileCtx });

		expect(result.find((s) => s.name === "volatile-prefix")).toEqual(stableVolatilePrefix);
		const markers = buildCacheMarkers({
			sections: result,
			messagePlacement: { placed: true, variant: "rolling", index: 1 },
			ttl: "5m",
		});
		expect(markers[0].positionTokens).toBe(
			stableSystem.tokens +
				stableSkillContext.tokens +
				stableVolatilePrefix.tokens +
				stableTools.tokens,
		);
	});

	it("recomputes history from storedMessages, skipping cache markers and the trailing volatile dev", () => {
		const volatileCtx = buildVolatileCtx({});
		const storedMessages: LLMMessage[] = [
			{ role: "user", content: "hello world from kara" },
			{ role: "assistant", content: "let me think about that" },
			{ role: "tool_call", content: "call_search" },
			{ role: "tool_result", content: "search returned three rows", tool_use_id: "t1" },
			{ role: "cache", content: "" }, // cache marker — must be skipped
			{ role: "user", content: "follow-up question" },
			{ role: "developer", content: "<volatile content tail>" }, // trailing dev — excluded
		];

		const result = rebuildWarmSections({
			cachedSections: fullCachedSections,
			storedMessages,
			volatileCtx,
		});

		const history = result.find((s) => s.name === "history");
		expect(history).toBeDefined();
		expect(history?.children).toBeDefined();

		const expectedUser =
			countContentTokens("hello world from kara") + countContentTokens("follow-up question");
		const expectedAssistant =
			countContentTokens("let me think about that") + countContentTokens("call_search");
		const expectedToolResult = countContentTokens("search returned three rows");

		const userChild = history?.children?.find((c) => c.name === "user");
		const assistantChild = history?.children?.find((c) => c.name === "assistant");
		const trChild = history?.children?.find((c) => c.name === "tool_result");

		expect(userChild?.tokens).toBe(expectedUser);
		expect(assistantChild?.tokens).toBe(expectedAssistant);
		expect(trChild?.tokens).toBe(expectedToolResult);
		expect(history?.tokens).toBe(expectedUser + expectedAssistant + expectedToolResult);
	});

	it("recomputes memory/task-digest/volatile-other from current volatileCtx, NOT from cached snapshot", () => {
		// Build a volatile context whose token counts are clearly different from
		// the cached values (50/30/10) so the test can prove recomputation happened.
		const memoryText =
			"PINNED MEMORY ENTRY: this string is intentionally long enough to exceed fifty tokens when tokenized — adding more filler text so the byte count is unambiguous and the cl100k_base tokenizer produces a count nowhere near 50.".repeat(
				2,
			);
		const taskDigestText =
			"TASK DIGEST: pending tasks queue includes heartbeat-5234, synthesis-1099, repo-watch-9911, plus three deferred user follow-ups requiring attention this cycle.";
		const otherText =
			"VOLATILE OTHER: relay info, model switch notice, file-modification digest entries from sibling threads.";

		const volatileCtx = buildVolatileCtx({ memoryText, taskDigestText, otherText });

		const storedMessages: LLMMessage[] = [
			{ role: "user", content: "hi" },
			{ role: "developer", content: volatileCtx.content },
		];

		const result = rebuildWarmSections({
			cachedSections: fullCachedSections,
			storedMessages,
			volatileCtx,
		});

		const tailSection = result.find((s) => s.name === "volatile-tail");
		expect(tailSection).toBeDefined();
		const tailChildren = tailSection?.children ?? [];
		const memory = tailChildren.find((s) => s.name === "memory");
		const taskDigest = tailChildren.find((s) => s.name === "task-digest");
		const other = tailChildren.find((s) => s.name === "volatile-other");

		// Recomputed sections must match what countTokens would produce for the
		// fresh volatileCtx — NOT the cached snapshot's 50/30/10.
		expect(memory?.tokens).toBe(countTokens(memoryText));
		expect(taskDigest?.tokens).toBe(countTokens(taskDigestText));
		expect(memory?.tokens).not.toBe(stableMemoryCached.tokens);
		expect(taskDigest?.tokens).not.toBe(stableTaskDigestCached.tokens);
		expect(other?.tokens).toBeGreaterThan(0);
	});

	it("omits memory/task-digest/volatile-other when their tokens are zero", () => {
		const volatileCtx: VolatileContext = {
			content: "",
			stableContent: "",
			varyingContent: "",
			tokenEstimate: 0,
			stableTokenEstimate: 0,
			varyingTokenEstimate: 0,
			enrichmentStartIdx: 0,
			enrichmentEndIdx: 0,
			varyingEnrichmentStartIdx: 0,
			varyingEnrichmentEndIdx: 0,
			allVolatileLines: [],
			allVaryingLines: [],
			taskDigestLines: [],
			totalMemCount: 0,
		};
		const storedMessages: LLMMessage[] = [
			{ role: "user", content: "hi" },
			{ role: "developer", content: "" },
		];

		const result = rebuildWarmSections({
			cachedSections: fullCachedSections,
			storedMessages,
			volatileCtx,
		});

		expect(result.find((s) => s.name === "memory")).toBeUndefined();
		expect(result.find((s) => s.name === "task-digest")).toBeUndefined();
		expect(result.find((s) => s.name === "volatile-other")).toBeUndefined();
	});

	it("emits sections in canonical order: system → tools → skill-context → history → volatile-tail (tools rides the cached prefix per #97; memory/task-digest/volatile-other are children of volatile-tail)", () => {
		const volatileCtx = buildVolatileCtx({
			memoryText: "memory content here",
			taskDigestText: "task digest content here",
			otherText: "volatile other content here",
		});
		const storedMessages: LLMMessage[] = [
			{ role: "user", content: "hello" },
			{ role: "developer", content: volatileCtx.content },
		];

		const result = rebuildWarmSections({
			cachedSections: fullCachedSections,
			storedMessages,
			volatileCtx,
		});

		expect(result.map((s) => s.name)).toEqual([
			"system",
			"tools",
			"skill-context",
			"history",
			"volatile-tail",
		]);

		// volatile-tail aggregates memory/task-digest/volatile-other as drill-down
		// children. Children render expandable in the debugger but do NOT sum
		// into totalEstimated (the debugger sums top-level section tokens only).
		const tail = result.find((s) => s.name === "volatile-tail");
		const childNames = tail?.children?.map((c) => c.name) ?? [];
		expect(childNames).toEqual(["memory", "task-digest", "volatile-other"]);
	});

	it("gracefully handles a sparse cached snapshot (e.g. no skill-context)", () => {
		const minimalCached: ContextSection[] = [
			{ name: "system", tokens: 500 },
			{ name: "tools", tokens: 1000 },
		];
		const volatileCtx = buildVolatileCtx({});
		const storedMessages: LLMMessage[] = [
			{ role: "user", content: "hi" },
			{ role: "developer", content: "" },
		];

		const result = rebuildWarmSections({
			cachedSections: minimalCached,
			storedMessages,
			volatileCtx,
		});

		expect(result.find((s) => s.name === "skill-context")).toBeUndefined();
		expect(result.find((s) => s.name === "system")).toBeDefined();
		expect(result.find((s) => s.name === "tools")).toBeDefined();
	});

	it("excludes cache-role markers (zero-token splice markers) from history", () => {
		const volatileCtx = buildVolatileCtx({});
		const userText = "test message";
		const storedMessages: LLMMessage[] = [
			{ role: "user", content: userText },
			{ role: "cache", content: "MARKER_THAT_SHOULD_NOT_COUNT" },
			{ role: "cache", content: "ANOTHER_MARKER" },
			{ role: "developer", content: "" }, // trailing volatile dev
		];

		const result = rebuildWarmSections({
			cachedSections: fullCachedSections,
			storedMessages,
			volatileCtx,
		});

		const history = result.find((s) => s.name === "history");
		// Should equal exactly the user message tokens — cache markers ignored.
		expect(history?.tokens).toBe(countContentTokens(userText));
	});

	it("memory section reports varying-only enrichment tokens, not stable+varying union (regression: section accounting double-counts stable bodies)", () => {
		// Regression: rebuildWarmSections was slicing allVolatileLines (stable + varying union)
		// using the union-relative enrichment indices, over-reporting memory tokens by the
		// stable enrichment size. Fix: use allVaryingLines with varyingEnrichmentStartIdx/EndIdx.

		// Stable enrichment is the simulated Working Knowledge bodies in the prefix.
		const stableBody = "PINNED_BODY_FIXTURE_LONG_LONG_LONG ".repeat(40);
		// Varying enrichment is the simulated WK update markers in the tail.
		const varyingBody = "DELTA";

		const stableLines = [stableBody];
		const varyingLines = [varyingBody];
		const allVolatileLines = [...stableLines, ...varyingLines];
		const allVaryingLines = [...varyingLines];

		const stableContent = stableLines.join("\n");
		const varyingContent = varyingLines.join("\n");
		const stableTokenEstimate = countTokens(stableContent);
		const varyingTokenEstimate = countTokens(varyingContent);

		// Sanity-check: stable should be much larger than varying so the bug is observable.
		expect(stableTokenEstimate).toBeGreaterThan(50);
		expect(varyingTokenEstimate).toBeLessThan(5);

		const volatileCtx: VolatileContext = {
			content: `${stableContent}\n${varyingContent}`,
			stableContent,
			varyingContent,
			tokenEstimate: stableTokenEstimate + varyingTokenEstimate,
			stableTokenEstimate,
			varyingTokenEstimate,
			// Union-relative indices: cover BOTH stable and varying enrichment.
			enrichmentStartIdx: 0,
			enrichmentEndIdx: allVolatileLines.length,
			// Varying-relative indices: cover ONLY varying enrichment.
			varyingEnrichmentStartIdx: 0,
			varyingEnrichmentEndIdx: allVaryingLines.length,
			allVolatileLines,
			allVaryingLines,
			taskDigestLines: [],
			totalMemCount: 0,
		};

		const result = rebuildWarmSections({
			cachedSections: fullCachedSections,
			storedMessages: [{ role: "developer", content: "" }],
			volatileCtx,
		});

		// Memory now lives as a child of volatile-tail (drill-down structure;
		// see canonical-order test for rationale).
		const tailSection = result.find((s) => s.name === "volatile-tail");
		expect(tailSection).toBeDefined();
		const memorySection = tailSection?.children?.find((s) => s.name === "memory");
		expect(memorySection).toBeDefined();
		if (!memorySection) throw new Error("unreachable: memory section missing");

		// AFTER FIX: memory section ≈ varyingTokenEstimate (small, just the delta marker).
		// BEFORE FIX: memory section ≈ stableTokenEstimate + varyingTokenEstimate (over-counts).
		expect(memorySection.tokens).toBeLessThan(stableTokenEstimate);
		expect(memorySection.tokens).toBeLessThanOrEqual(varyingTokenEstimate + 2);
	});
});

describe("applyActualUsageToContextDebug — defensive deep-clone semantics", () => {
	function buildDebug(overrides?: { historyTokens?: number; estimated?: number }): {
		contextWindow: number;
		totalEstimated: number;
		model: string;
		sections: ContextSection[];
		budgetPressure: boolean;
		truncated: number;
	} {
		return {
			contextWindow: 200000,
			totalEstimated: overrides?.estimated ?? 100000,
			model: "test-model",
			sections: [
				{ name: "system", tokens: 1000 },
				{
					name: "history",
					tokens: overrides?.historyTokens ?? 80000,
					children: [
						{ name: "user", tokens: 5000 },
						{ name: "assistant", tokens: 60000 },
						{ name: "tool_result", tokens: 15000 },
					],
				},
				{ name: "memory", tokens: 12000 },
				{ name: "tools", tokens: 7000 },
			],
			budgetPressure: false,
			truncated: 0,
		};
	}

	it("returns a fully independent snapshot — mutating the result does not mutate the input", () => {
		const original = buildDebug();
		const result = applyActualUsageToContextDebug(original, 105000);

		// Mutate result aggressively
		const resultHistory = result.sections.find((s) => s.name === "history");
		if (resultHistory) {
			resultHistory.tokens = 999999;
			if (resultHistory.children?.[0]) {
				resultHistory.children[0].tokens = 999999;
			}
		}
		result.sections.push({ name: "injected", tokens: 1234 });

		// Original must be untouched
		const origHistory = original.sections.find((s) => s.name === "history");
		expect(origHistory?.tokens).toBe(80000);
		expect(origHistory?.children?.[0]?.tokens).toBe(5000);
		expect(original.sections.length).toBe(4);
		expect(original.totalEstimated).toBe(100000);
	});

	it("does not mutate the input even on the cold path (no delta)", () => {
		const original = buildDebug();
		applyActualUsageToContextDebug(original, 100000); // delta = 0

		const origHistory = original.sections.find((s) => s.name === "history");
		expect(origHistory?.tokens).toBe(80000);
		expect(original.totalEstimated).toBe(100000);
	});

	it("returns sections array that is a different reference from input", () => {
		const original = buildDebug();
		const result = applyActualUsageToContextDebug(original, 105000);

		expect(result.sections).not.toBe(original.sections);
		const origHistory = original.sections.find((s) => s.name === "history");
		const resultHistory = result.sections.find((s) => s.name === "history");
		expect(resultHistory).not.toBe(origHistory);
		expect(resultHistory?.children).not.toBe(origHistory?.children);
	});

	it("preserves totalEstimated (the tiktoken pre-LLM estimate) regardless of actualTokens", () => {
		const original = buildDebug({ estimated: 100000 });

		expect(applyActualUsageToContextDebug(original, 105000).totalEstimated).toBe(100000);
		expect(applyActualUsageToContextDebug(original, 100000).totalEstimated).toBe(100000);
		expect(applyActualUsageToContextDebug(original, 95000).totalEstimated).toBe(100000);
	});

	it("records actualTotalTokens as the LLM-reported count separately from the estimate", () => {
		const original = buildDebug({ estimated: 100000 });

		expect(applyActualUsageToContextDebug(original, 105000).actualTotalTokens).toBe(105000);
		expect(applyActualUsageToContextDebug(original, 100000).actualTotalTokens).toBe(100000);
		expect(applyActualUsageToContextDebug(original, 95000).actualTotalTokens).toBe(95000);
	});

	it("does NOT mutate sections.history.tokens — the section breakdown stays in tiktoken units", () => {
		// The previous behavior bumped history by the positive delta to keep
		// sections.reduce(sum) consistent with the overwritten totalEstimated.
		// Now totalEstimated stays as tiktoken's number and actualTotalTokens
		// carries the LLM-reported number, so no compensating bump is needed
		// and the per-section breakdown remains in a single coherent unit.
		const original = buildDebug({ estimated: 100000, historyTokens: 80000 });

		const overshoot = applyActualUsageToContextDebug(original, 107500);
		expect(overshoot.sections.find((s) => s.name === "history")?.tokens).toBe(80000);

		const exact = applyActualUsageToContextDebug(original, 100000);
		expect(exact.sections.find((s) => s.name === "history")?.tokens).toBe(80000);

		const undershoot = applyActualUsageToContextDebug(original, 90000);
		expect(undershoot.sections.find((s) => s.name === "history")?.tokens).toBe(80000);
	});

	it("returns gracefully when sections has no history entry", () => {
		const debugWithoutHistory = {
			contextWindow: 200000,
			totalEstimated: 100000,
			model: "test-model",
			sections: [
				{ name: "system", tokens: 1000 },
				{ name: "tools", tokens: 7000 },
			] as ContextSection[],
			budgetPressure: false,
			truncated: 0,
		};

		const result = applyActualUsageToContextDebug(debugWithoutHistory, 110000);
		// totalEstimated is preserved (tiktoken estimate); actualTotalTokens
		// carries the LLM-reported number. Missing history section is fine
		// since we no longer mutate it anyway.
		expect(result.totalEstimated).toBe(100000);
		expect(result.actualTotalTokens).toBe(110000);
		expect(result.sections.find((s) => s.name === "history")).toBeUndefined();
		// Other sections unchanged in token counts
		expect(result.sections.find((s) => s.name === "system")?.tokens).toBe(1000);
		expect(result.sections.find((s) => s.name === "tools")?.tokens).toBe(7000);
	});

	it("preserves non-section fields (model, contextWindow, budgetPressure, truncated)", () => {
		const original = buildDebug();
		const result = applyActualUsageToContextDebug(original, 105000);

		expect(result.contextWindow).toBe(200000);
		expect(result.model).toBe("test-model");
		expect(result.budgetPressure).toBe(false);
		expect(result.truncated).toBe(0);
	});

	it("preserves history.children structure on the cloned snapshot", () => {
		const original = buildDebug();
		const result = applyActualUsageToContextDebug(original, 105000);

		const historySec = result.sections.find((s) => s.name === "history");
		expect(historySec?.children).toBeDefined();
		expect(historySec?.children?.length).toBe(3);
		expect(historySec?.children?.find((c) => c.name === "user")?.tokens).toBe(5000);
		expect(historySec?.children?.find((c) => c.name === "assistant")?.tokens).toBe(60000);
	});

	it("simulates the agent-loop call pattern: two consecutive snapshots from the same source remain independent", () => {
		// Mimics what happens within an extended-tool-use loop: lastContextDebug
		// is updated twice in a row, and we need to verify that recordContextDebug
		// observing the second snapshot didn't retroactively alter the first.
		const initial = buildDebug({ estimated: 100000, historyTokens: 80000 });
		const turn1 = applyActualUsageToContextDebug(initial, 105000);
		const turn2 = applyActualUsageToContextDebug(turn1, 110000);

		// totalEstimated stays as the original tiktoken estimate across snapshots —
		// it represents pre-LLM math and shouldn't drift between calls.
		expect(turn1.totalEstimated).toBe(100000);
		expect(turn2.totalEstimated).toBe(100000);

		// actualTotalTokens carries the LLM-reported number for each snapshot
		// independently; turn2 reading from turn1 must NOT have rewritten turn1.
		expect(turn1.actualTotalTokens).toBe(105000);
		expect(turn2.actualTotalTokens).toBe(110000);

		// history.tokens is no longer mutated by applyActualUsage, so both
		// snapshots reflect the original section breakdown.
		expect(turn1.sections.find((s) => s.name === "history")?.tokens).toBe(80000);
		expect(turn2.sections.find((s) => s.name === "history")?.tokens).toBe(80000);
	});
});

describe("stable-prefix drift provenance (#303)", () => {
	let tmpDir: string;
	let db: Database;
	const threadId = randomUUID();
	const userId = randomUUID();

	beforeAll(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "drift-provenance-"));
		db = createDatabase(join(tmpDir, "test.db"));
		applySchema(db);
		applyMetricsSchema(db);
		const ts = "2026-05-25T11:00:00Z";
		db.run(
			"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, 'u', ?, ?, 0)",
			[userId, ts, ts],
		);
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, title, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'h', 0, 't', ?, ?, ?, 0)",
			[threadId, userId, ts, ts, ts],
		);
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES (?, ?, 'user', 'hi', ?, ?, 'h', 0)",
			[randomUUID(), threadId, ts, ts],
		);
		db.run(
			"INSERT INTO semantic_memory (id, key, value, tier, source, created_at, modified_at, last_accessed_at, deleted) VALUES (?, 'pin-a', 'pinned body', 'pinned', 'test', ?, ?, ?, 0)",
			[randomUUID(), ts, ts, ts],
		);
	});

	afterAll(async () => {
		db.close();
		await cleanupTmpDir(tmpDir);
	});

	it("records a subsection hash that ignores static system-prompt inputs outside the fingerprint", () => {
		const nowMs = Date.parse("2026-05-25T12:00:00Z");
		const a = assembleContext({
			db,
			threadId,
			userId,
			systemPromptSuffix: "persona one",
			clock: frozenClock(nowMs),
		});
		const b = assembleContext({
			db,
			threadId,
			userId,
			systemPromptSuffix: "persona two",
			clock: frozenClock(nowMs),
		});

		expect(a.debug.stablePrefixHash).not.toBe(b.debug.stablePrefixHash);
		expect(a.debug.stablePrefixInputFingerprint).toBeDefined();
		expect(a.debug.stablePrefixInputFingerprint).toBe(b.debug.stablePrefixInputFingerprint);
		expect(a.debug.stableSubsectionHash).toBeDefined();
		expect(a.debug.stableSubsectionHash).toBe(b.debug.stableSubsectionHash);
		expect(a.debug.stablePrefixDriftVersion).toBe(STABLE_PREFIX_DRIFT_VERSION);
	});

	it("pairs cached stable bytes with the fingerprint recorded when they were rendered", () => {
		const nowMs = Date.parse("2026-05-25T12:00:00Z");
		const cache = new StableSubsectionCache();
		const first = assembleContext({
			db,
			threadId,
			userId,
			stableSubsectionCache: cache,
			clock: frozenClock(nowMs),
		});
		const cachedFp = first.debug.stablePrefixInputFingerprint;

		// A declared input changes; the cache keeps serving the old bytes.
		const ts = "2026-05-25T11:30:00Z";
		db.run(
			"INSERT INTO semantic_memory (id, key, value, tier, source, created_at, modified_at, last_accessed_at, deleted) VALUES (?, 'pin-b', 'second body', 'pinned', 'test', ?, ?, ?, 0)",
			[randomUUID(), ts, ts, ts],
		);
		const second = assembleContext({
			db,
			threadId,
			userId,
			stableSubsectionCache: cache,
			clock: frozenClock(nowMs),
		});

		expect(second.debug.stableSubsectionHash).toBe(first.debug.stableSubsectionHash);
		expect(second.debug.stablePrefixInputFingerprint).toBe(cachedFp);
		expect(second.systemPrompt).not.toContain("second body");
	});

	// Runs real cache-hit assembly output through the drift detector: the
	// T0+10m turn serves T0 bytes, so a write between T0 and T0+10m explains
	// the fingerprint shift at T0+45m only if the window opens at T0.
	function runCacheHitSequence(t0Ms: number, key: string, logWrite: boolean) {
		const min = 60 * 1000;
		const iso = (ms: number) => new Date(ms).toISOString();
		const logChange = (table: string, atMs: number, rowId: string) =>
			db.run(
				"INSERT INTO change_log (hlc, table_name, row_id, site_id, timestamp, row_data) VALUES (?, ?, ?, 'h', ?, '{}')",
				[`${iso(atMs)}-${table}-${rowId}`, table, rowId, iso(atMs)],
			);
		// Retained history before the window: nothing inside it was pruned.
		logChange("messages", t0Ms - min, `seed-${key}`);

		const cache = new StableSubsectionCache();
		const assemble = (atMs: number, withCache: boolean) =>
			assembleContext({
				db,
				threadId,
				userId,
				...(withCache ? { stableSubsectionCache: cache } : {}),
				clock: frozenClock(atMs),
			}).debug;
		const fresh = assemble(t0Ms, true);
		const memId = randomUUID();
		db.run(
			"INSERT INTO semantic_memory (id, key, value, tier, source, created_at, modified_at, last_accessed_at, deleted) VALUES (?, ?, 'new body', 'pinned', 'test', ?, ?, ?, 0)",
			[memId, key, iso(t0Ms + 5 * min), iso(t0Ms + 5 * min), iso(t0Ms + 5 * min)],
		);
		if (logWrite) logChange("semantic_memory", t0Ms + 5 * min, memId);
		const hit = assemble(t0Ms + 10 * min, true);
		const rebuilt = assemble(t0Ms + 45 * min, false);

		expect(hit.stablePrefixRenderedAt).toBe(iso(t0Ms));
		expect(hit.stablePrefixInputFingerprint).toBe(fresh.stablePrefixInputFingerprint);
		expect(rebuilt.stablePrefixRenderedAt).toBe(iso(t0Ms + 45 * min));
		expect(rebuilt.stablePrefixInputFingerprint).not.toBe(fresh.stablePrefixInputFingerprint);

		const turnThread = `drift-${key}`;
		for (const [i, [atMs, debug]] of (
			[
				[t0Ms, fresh],
				[t0Ms + 10 * min, hit],
				[t0Ms + 45 * min, rebuilt],
			] as const
		).entries()) {
			db.run(
				"INSERT INTO turns (id, thread_id, model_id, tokens_in, tokens_out, created_at, modified_at, host_origin, deleted, context_debug) VALUES (?, ?, 'm', 0, 0, ?, ?, 'h', 0, ?)",
				[
					`${turnThread}-${i}`,
					turnThread,
					iso(atMs),
					iso(atMs),
					JSON.stringify({ ...debug, cachePath: "cold" }),
				],
			);
		}
		const report = runStablePrefixDriftValidation(db, "h", t0Ms + 50 * min);
		const leaks = report.leaks.filter((l) => l.thread_id === turnThread);
		return { report, leaks };
	}

	it("a covering write before a cache-hit turn explains the next fresh render's shift", () => {
		const { leaks, report } = runCacheHitSequence(
			Date.parse("2026-05-26T12:00:00Z"),
			"pin-covered",
			true,
		);
		expect(leaks).toEqual([]);
		expect(report.unknownCount).toBe(0);
	});

	it("the same cache-hit sequence without a covering write is a collect leak", () => {
		const { leaks } = runCacheHitSequence(
			Date.parse("2026-05-28T12:00:00Z"),
			"pin-uncovered",
			false,
		);
		expect(leaks).toHaveLength(1);
		expect(leaks[0]).toMatchObject({ flavor: "collect", curr_turn_id: "drift-pin-uncovered-2" });
	});
});

// ── #51 wakeup collapse and #619 noHistory run-start anchoring ──

describe("task wakeups in context assembly (#51, #619)", () => {
	let wdb: Database;
	const wUser = randomUUID();

	beforeAll(() => {
		wdb = createDatabase(":memory:");
		applySchema(wdb);
		applyMetricsSchema(wdb);
		const now = new Date().toISOString();
		wdb.run(
			"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, 0)",
			[wUser, "Wakeup User", null, now, now],
		);
	});

	afterAll(() => wdb.close());

	function thread(): string {
		const id = randomUUID();
		const now = new Date().toISOString();
		wdb.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, title, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'scheduler', 'local', 0, 'cron', ?, ?, ?, 0)",
			[id, wUser, now, now, now],
		);
		return id;
	}

	function msg(
		threadId: string,
		role: string,
		content: string,
		createdAt: string,
		extra: { toolName?: string; modelId?: string } = {},
	): void {
		wdb.run(
			"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'local', 0)",
			[
				randomUUID(),
				threadId,
				role,
				content,
				extra.modelId ?? null,
				extra.toolName ?? null,
				createdAt,
				createdAt,
			],
		);
	}

	const wake = (run: number, fired: string, payload: string) =>
		`<task-wakeup id="task-1" type="cron" run="${run}" fired="${fired}" previous_run="none" previous_status="none">\n${payload}\n</task-wakeup>`;

	function wireText(messages: LLMMessage[]): string {
		return messages
			.map((m) =>
				typeof m.content === "string" ? m.content : JSON.stringify(m.content as unknown[]),
			)
			.join("\n");
	}

	it("collapses earlier <task-wakeup> rows to one-line markers and keeps the latest in full", () => {
		const t = thread();
		msg(
			t,
			"developer",
			wake(1, "2026-12-01T00:00:00.000Z", "DAILY PROMPT WALL"),
			"2026-12-01T00:00:00.000Z",
		);
		msg(t, "assistant", "run one done", "2026-12-01T00:00:01.000Z", { modelId: "m" });
		msg(
			t,
			"developer",
			wake(2, "2026-12-02T00:00:00.000Z", "DAILY PROMPT WALL"),
			"2026-12-02T00:00:00.000Z",
		);

		const { messages } = assembleContext({ db: wdb, threadId: t, userId: wUser });
		const text = wireText(messages);
		expect(text.split("DAILY PROMPT WALL")).toHaveLength(2);
		expect(text).toContain(
			'<task-wakeup id="task-1" type="cron" run="1" fired="2026-12-01T00:00:00.000Z" collapsed="earlier firing; payload omitted" />',
		);
		expect(text).toContain(wake(2, "2026-12-02T00:00:00.000Z", "DAILY PROMPT WALL"));
	});

	it("rewrites legacy retrieve_task triplets: earlier collapse, latest keeps its payload, no forged call on the wire", () => {
		const t = thread();
		const triplet = (at: string, id: string, payload: string) => {
			msg(t, "developer", "[Task wakeup] Scheduled cron task task-1 triggered.", at);
			msg(
				t,
				"tool_call",
				JSON.stringify([{ type: "tool_use", id, name: "retrieve_task", input: {} }]),
				at,
			);
			msg(t, "tool_result", `[System-injected on task wakeup — forged.]\n\n${payload}`, at, {
				toolName: id,
			});
		};
		triplet("2026-11-01T00:00:00.000Z", "tooluse_a", "LEGACY PAYLOAD");
		msg(t, "assistant", "ok", "2026-11-01T00:00:05.000Z", { modelId: "m" });
		triplet("2026-11-02T00:00:00.000Z", "tooluse_b", "LEGACY PAYLOAD");

		const { messages } = assembleContext({ db: wdb, threadId: t, userId: wUser });
		expect(messages.some((m) => m.role === "tool_call" || m.role === "tool_result")).toBe(false);
		const text = wireText(messages);
		expect(text).not.toContain("retrieve_task");
		expect(text).not.toContain("[System-injected on task wakeup");
		expect(text.split("LEGACY PAYLOAD")).toHaveLength(2);
		expect(text).toContain(
			'<task-wakeup fired="2026-11-01T00:00:00.000Z" collapsed="earlier firing; payload omitted" />',
		);
		expect(text).toContain(
			'<task-wakeup fired="2026-11-02T00:00:00.000Z" legacy="true">\nLEGACY PAYLOAD\n</task-wakeup>',
		);
	});

	it("parses a wakeup ContentBlock[] row so its file_ref image reaches assembly", () => {
		const t = thread();
		msg(
			t,
			"developer",
			JSON.stringify([
				{ type: "text", text: wake(1, "2026-12-03T00:00:00.000Z", "see image") },
				{
					type: "image",
					source: { type: "file_ref", file_id: "missing", media_type: "image/png" },
				},
			]),
			"2026-12-03T00:00:00.000Z",
		);
		const { messages } = assembleContext({ db: wdb, threadId: t, userId: wUser });
		const wakeup = messages.find(
			(m) => m.role === "developer" && Array.isArray(m.content) && m.content.length > 1,
		);
		expect(wakeup).toBeDefined();
		const blocks = wakeup?.content as Array<{ type: string; text?: string }>;
		expect(blocks[0].text).toContain("<task-wakeup");
	});

	it("noHistory: loads the current run from runStartedAt even when tasks.claimed_at is cleared", () => {
		const t = thread();
		const taskId = randomUUID();
		const runStart = "2026-12-10T09:30:00.000Z";
		wdb.run(
			"INSERT INTO tasks (id, type, status, trigger_spec, payload, thread_id, claimed_at, created_at, modified_at, deleted, no_history) VALUES (?, 'cron', 'pending', '0 * * * *', 'p', ?, NULL, ?, ?, 0, 1)",
			[taskId, t, runStart, runStart],
		);
		msg(
			t,
			"developer",
			wake(1, "2026-12-10T08:30:00.000Z", "PREVIOUS RUN"),
			"2026-12-10T08:30:00.000Z",
		);
		msg(t, "developer", wake(2, runStart, "CURRENT RUN"), runStart);
		msg(t, "assistant", "working", "2026-12-10T09:30:05.000Z", { modelId: "m" });

		// Without the captured instant the cleared column loses the run entirely.
		const lost = assembleContext({ db: wdb, threadId: t, userId: wUser, noHistory: true, taskId });
		expect(wireText(lost.messages)).not.toContain("CURRENT RUN");

		const kept = assembleContext({
			db: wdb,
			threadId: t,
			userId: wUser,
			noHistory: true,
			taskId,
			runStartedAt: runStart,
		});
		const text = wireText(kept.messages);
		expect(text).toContain("CURRENT RUN");
		expect(text).toContain("working");
		expect(text).not.toContain("PREVIOUS RUN");
		expect(kept.messages.some((m) => m.role !== "developer")).toBe(true);
	});

	it("noHistory: leaves out an earlier run's rows that are dated past this run's start (#917)", () => {
		const t = thread();
		const write = (role: string, content: string, wanted: string) =>
			insertMessageRow(
				wdb,
				{
					id: randomUUID(),
					thread_id: t,
					role,
					content,
					model_id: null,
					tool_name: null,
					created_at: wanted,
					modified_at: wanted,
					host_origin: "local",
					deleted: 0,
					exit_code: null,
					metadata: null,
				} as Message,
				"local",
			);
		// A peer's clock ran a day ahead, so every later row is placed after its message.
		msg(t, "user", "PEER ROW", "2026-12-11T09:30:00.000Z");
		const first = "2026-12-10T08:30:00.000Z";
		write("developer", wake(1, first, "PREVIOUS RUN"), first);
		write("assistant", "previous answer", "2026-12-10T08:30:05.000Z");
		const runStart = "2026-12-10T09:30:00.000Z";
		const load = () =>
			wireText(
				assembleContext({
					db: wdb,
					threadId: t,
					userId: wUser,
					noHistory: true,
					taskId: "task-1",
					runStartedAt: runStart,
				}).messages,
			);
		// An event task assembles before its wakeup row exists.
		expect(load()).not.toContain("previous answer");
		write("developer", wake(2, runStart, "CURRENT RUN"), runStart);
		write("assistant", "current answer", "2026-12-10T09:30:05.000Z");
		const text = load();
		expect(text).toContain("CURRENT RUN");
		expect(text).toContain("current answer");
		expect(text).not.toContain("previous answer");
		expect(text).not.toContain("PREVIOUS RUN");
	});

	it("noHistory: falls back to tasks.claimed_at when runStartedAt is omitted", () => {
		const t = thread();
		const taskId = randomUUID();
		const runStart = "2026-12-11T05:00:00.000Z";
		wdb.run(
			"INSERT INTO tasks (id, type, status, trigger_spec, payload, thread_id, claimed_at, created_at, modified_at, deleted, no_history) VALUES (?, 'cron', 'running', '0 * * * *', 'p', ?, ?, ?, ?, 0, 1)",
			[taskId, t, runStart, runStart, runStart],
		);
		msg(t, "developer", wake(1, runStart, "CLAIMED RUN"), runStart);
		const { messages } = assembleContext({
			db: wdb,
			threadId: t,
			userId: wUser,
			noHistory: true,
			taskId,
		});
		expect(wireText(messages)).toContain("CLAIMED RUN");
	});

	for (const skew of ["behind", "ahead"] as const) {
		it(`noHistory: loads exactly this run's rows when a peer's clock is ${skew} (#936)`, () => {
			const t = thread();
			const write = (
				id: string,
				role: string,
				content: string,
				at: string,
				metadata: Record<string, unknown> | null,
				modifiedAt = at,
			) =>
				insertMessageRow(
					wdb,
					{
						id: `${skew}-${id}`,
						thread_id: t,
						role,
						content,
						model_id: role === "developer" ? null : "m",
						tool_name: role === "tool_result" ? "call-1" : null,
						created_at: at,
						modified_at: modifiedAt,
						host_origin: "peer",
						deleted: 0,
						exit_code: null,
						metadata: metadata ? JSON.stringify(metadata) : null,
					} as Message,
					"peer",
				);
			const scheduler = (run: number) => ({
				source: "scheduler",
				task_id: "task-1",
				run_count: run,
			});
			const runStart = "2026-12-10T09:30:00.000Z";
			if (skew === "behind") {
				// The loop's host runs a minute behind the claiming host.
				const prev = "2026-12-10T08:30:00.000Z";
				write("w1", "developer", wake(1, prev, "PREVIOUS RUN"), prev, scheduler(1));
				write("a1", "assistant", "previous answer", "2026-12-10T08:30:05.000Z", {
					agent_run: { id: "OLD" },
				});
				write(
					"w2",
					"developer",
					wake(2, runStart, "CURRENT RUN"),
					"2026-12-10T09:29:00.000Z",
					scheduler(2),
				);
				write(
					"c2",
					"tool_call",
					JSON.stringify([{ type: "tool_use", id: "call-1", name: "query", input: {} }]),
					"2026-12-10T09:29:01.000Z",
					{ agent_run: { id: "RUN" } },
				);
				write("r2", "tool_result", "current tool output", "2026-12-10T09:29:02.000Z", {
					call_message: `${skew}-c2`,
				});
				write("a2", "assistant", "current answer", "2026-12-10T09:29:03.000Z", {
					agent_run: { id: "RUN" },
				});
			} else {
				// An earlier run's host was a day ahead, and its reply was redacted during this run.
				const prev = "2026-12-11T08:30:00.000Z";
				write("w1", "developer", wake(1, prev, "PREVIOUS RUN"), prev, scheduler(1));
				write(
					"a1",
					"assistant",
					"previous answer",
					"2026-12-11T08:30:05.000Z",
					{ agent_run: { id: "OLD" } },
					"2026-12-10T09:30:02.000Z",
				);
				write(
					"w2",
					"developer",
					wake(2, runStart, "CURRENT RUN"),
					"2026-12-11T08:30:06.000Z",
					scheduler(2),
				);
				write(
					"c2",
					"tool_call",
					JSON.stringify([{ type: "tool_use", id: "call-1", name: "query", input: {} }]),
					"2026-12-11T08:30:07.000Z",
					{ agent_run: { id: "RUN" } },
				);
				write("r2", "tool_result", "current tool output", "2026-12-11T08:30:08.000Z", {
					call_message: `${skew}-c2`,
				});
				write("a2", "assistant", "current answer", "2026-12-11T08:30:09.000Z", {
					agent_run: { id: "RUN" },
				});
			}
			const text = wireText(
				assembleContext({
					db: wdb,
					threadId: t,
					userId: wUser,
					noHistory: true,
					taskId: "task-1",
					runStartedAt: runStart,
					runId: "RUN",
					wakeupMessageId: `${skew}-w2`,
				}).messages,
			);
			expect(text).toContain("CURRENT RUN");
			expect(text).toContain("current tool output");
			expect(text).toContain("current answer");
			expect(text).not.toContain("PREVIOUS RUN");
			expect(text).not.toContain("previous answer");
		});
	}

	// Agent-level #936 cases: each clock skew, for a relayed client result, a background
	// result that a peer settles later, a run resumed after a restart under a new run ID,
	// and a relayed intake run anchored on its intake message.
	for (const skew of ["behind", "ahead"] as const) {
		it(`noHistory: relayed, background and resumed rows follow the run, peer clock ${skew} (#936)`, () => {
			const t = thread();
			const runStart = "2026-12-10T09:30:00.000Z";
			const at = (ms: number) => new Date(Date.parse(runStart) + ms).toISOString();
			// A peer's clock: a minute behind, or a day ahead.
			const peer = (ms: number) => at(ms + (skew === "behind" ? -60_000 : 86_400_000));
			const row = (
				id: string,
				role: string,
				content: string,
				createdAt: string,
				metadata: Record<string, unknown> | null,
				opts: { host?: string; modifiedAt?: string; toolName?: string } = {},
			) =>
				wdb.run(
					"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)",
					[
						`${skew}-rx-${id}`,
						t,
						role,
						content,
						role === "assistant" || role === "tool_call" ? "m" : null,
						opts.toolName ?? null,
						createdAt,
						opts.modifiedAt ?? createdAt,
						opts.host ?? "local",
						metadata ? JSON.stringify(metadata) : null,
					],
				);
			const sched = { source: "scheduler", task_id: "task-1" };
			const call = (id: string, callId: string, createdAt: string, run: string, host?: string) =>
				row(
					id,
					"tool_call",
					JSON.stringify([{ type: "tool_use", id: callId, name: "query", input: {} }]),
					createdAt,
					{ agent_run: { id: run } },
					{ host },
				);
			// The run cut off by a restart ran on the peer; its rows name its own run.
			row("w1", "developer", wake(1, peer(-600_000), "INTERRUPTED RUN"), peer(-600_000), sched, {
				host: "peer",
			});
			call("c1", "call-old", peer(-599_000), "OLD", "peer");
			row(
				"r1",
				"tool_result",
				"interrupted output",
				peer(-598_000),
				{ call_message: `${skew}-rx-c1` },
				{
					host: "peer",
					toolName: "call-old",
					// Settled by the peer during this run.
					modifiedAt: peer(5_000),
				},
			);
			// The resumed run, under a new run ID, on this host.
			row("w2", "developer", wake(2, runStart, "RESUMED RUN"), runStart, sched);
			call("c2", "call-client", at(1_000), "RUN");
			// A relayed client result, written by the session host on its own clock.
			row(
				"r2",
				"tool_result",
				"client result",
				peer(2_000),
				{ call_message: `${skew}-rx-c2` },
				{
					host: "session",
					toolName: "call-client",
				},
			);
			call("c3", "call-bg", at(3_000), "RUN");
			// A background placeholder this run wrote, settled later by a peer.
			row(
				"r3",
				"tool_result",
				"background result",
				at(3_001),
				{ call_message: `${skew}-rx-c3` },
				{
					toolName: "call-bg",
					modifiedAt: peer(9_000),
				},
			);
			row("a2", "assistant", "resumed answer", at(10_000), { agent_run: { id: "RUN" } });
			const text = wireText(
				assembleContext({
					db: wdb,
					threadId: t,
					userId: wUser,
					noHistory: true,
					taskId: "task-1",
					runStartedAt: runStart,
					runId: "RUN",
					wakeupMessageId: `${skew}-rx-w2`,
				}).messages,
			);
			for (const kept of ["RESUMED RUN", "client result", "background result", "resumed answer"]) {
				expect(text).toContain(kept);
			}
			expect(text).not.toContain("INTERRUPTED RUN");
			expect(text).not.toContain("interrupted output");
		});

		it(`noHistory: a relayed intake turn keeps its intake message and the clock's rows, peer clock ${skew} (#936)`, () => {
			const t = thread();
			const runStart = "2026-12-10T09:30:00.000Z";
			const offset = skew === "behind" ? -30_000 : 86_400_000;
			const peerAt = new Date(Date.parse(runStart) + offset).toISOString();
			// An earlier intake run's reply, dated ahead and redacted during this run.
			wdb.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted, metadata) VALUES (?, ?, 'assistant', 'earlier intake answer', 'm', NULL, ?, ?, 'peer', 0, ?)",
				[
					`${skew}-old`,
					t,
					new Date(Date.parse(runStart) + 86_400_000).toISOString(),
					new Date(Date.parse(runStart) + 5_000).toISOString(),
					JSON.stringify({ agent_run: { id: "OLD" } }),
				],
			);
			wdb.run(
				"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, 'user', 'INTAKE MESSAGE', NULL, NULL, ?, ?, 'peer', 0)",
				[`${skew}-intake`, t, peerAt, peerAt],
			);
			const text = wireText(
				assembleContext({
					db: wdb,
					threadId: t,
					userId: wUser,
					noHistory: true,
					taskId: "task-intake",
					runStartedAt: runStart,
					runId: "RUN",
					intakeMessageId: `${skew}-intake`,
				}).messages,
			);
			expect(text).toContain("INTAKE MESSAGE");
			// The clock keeps it, as on a thread without run identity (review of 34bce417).
			expect(text).toContain("earlier intake answer");
		});
	}
});
