/**
 * #1085 S5d: an aux run whose external turn may have run is never `aborted` in the
 * sense recovery reruns. A stopped turn is `aborted` with `mayHaveRun` (fatal to Yard,
 * report stored); interrupted, timed out and erased are finished errands with an
 * error. An ordinary aborted aux run keeps `aborted: true` alone.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import { AuxAgentLoop } from "@bound/agent";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema } from "@bound/core";
import { ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { createAgentLoopFactory } from "../agent-factory";

function setup() {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const now = new Date().toISOString();
	const userId = randomUUID();
	const threadId = randomUUID();
	const agentId = randomUUID();
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
		[userId, "Test User", null, now, now, 0],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted, agent_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		[threadId, userId, "aux", "test-site-id", now, now, now, 0, agentId],
	);
	const ctx = {
		db,
		logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		eventBus: new TypedEventEmitter(),
		hostName: "test-host",
		siteId: "test-site-id",
		optionalConfig: {},
	} as unknown as AppContext;
	const factory = createAgentLoopFactory(ctx, new ModelRouter(new Map(), "none"), undefined, null);
	const runner = factory.createAuxLoopRunner({});
	const params = {
		threadId,
		agentId,
		persona: "p",
		modelHint: null,
		allowlistedTools: null,
		instructions: "do the errand",
		userId,
		parentThreadId: randomUUID(),
	};
	return { db, run: () => runner(params) };
}

describe("aux runner: an external turn that may have run (#1085 S5d)", () => {
	let restore: (() => void) | null = null;
	afterEach(() => restore?.());

	function stubRun(result: Record<string, unknown>) {
		const spy = spyOn(AuxAgentLoop.prototype, "run").mockResolvedValue(
			result as unknown as Awaited<ReturnType<AuxAgentLoop["run"]>>,
		);
		restore = () => spy.mockRestore();
	}

	it("returns a finished errand with its error, not aborted", async () => {
		stubRun({ outcome: "aborted", mayHaveRun: true, error: "external turn expired" });
		const { db, run } = setup();
		const result = await run();
		expect(result.aborted).toBeUndefined();
		expect(result.mayHaveRun).toBeUndefined();
		expect(result.error).toBe(
			"external turn expired; it may have run on the route host, so do not run it again blindly",
		);
		expect(result.notStarted).toBeUndefined();
		db.close();
	});

	for (const kind of ["interrupted", "timed_out", "erased"] as const) {
		it(`an external turn that ended ${kind} is a finished errand with an error`, async () => {
			stubRun({
				outcome: "aborted",
				mayHaveRun: true,
				error: `External turn ${kind}; it may have run on the route host`,
				externalTurn: { kind, take: "w" },
			});
			const { db, run } = setup();
			const result = await run();
			expect(result.aborted).toBeUndefined();
			expect(result.error).toContain("may have run");
			db.close();
		});
	}

	it("a stopped external turn is aborted, flagged as one that may have run", async () => {
		stubRun({
			outcome: "aborted",
			abortReason: "external turn stopped",
			mayHaveRun: true,
			externalTurn: { kind: "stopped", take: "w" },
		});
		const { db, run } = setup();
		const result = await run();
		expect(result.aborted).toBe(true);
		expect(result.mayHaveRun).toBe(true);
		// Q1: the text says it may have run, so a caller never retries it blindly.
		expect(result.error).toBe(
			"auxiliary agent loop was aborted: external turn stopped; it may have run on the route host, so do not run it again blindly",
		);
		db.close();
	});

	it("keeps aborted on an ordinary aborted run", async () => {
		stubRun({ outcome: "aborted", abortReason: "parent cancelled" });
		const { db, run } = setup();
		const result = await run();
		expect(result.aborted).toBe(true);
		expect(result.mayHaveRun).toBeUndefined();
		expect(result.error).toBe("auxiliary agent loop was aborted: parent cancelled");
		db.close();
	});
});
