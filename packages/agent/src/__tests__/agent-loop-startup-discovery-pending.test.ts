/**
 * Regression (#667): a thread replayed at startup while a self-configuring
 * namespace (e.g. Bedrock) is still loading its lineup must not be told its
 * model is decommissioned. Absence from a partial inventory is not removal:
 * resolution reports transient-unavailable, the loop waits, and the turn runs
 * on the model once discovery registers it. After every lineup settles, a model
 * that is still missing keeps the real unknown-model diagnostic.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema } from "@bound/core";
import type { BackendReadiness, ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { MainAgentLoop } from "../agent-loop";
import { resolveModel } from "../model-resolution";

const SITE = "site-local";
const NAMESPACE = "bedrock-main";
const EXPANDED = "bedrock-main-anthropic.claude-opus-5-5";
const OTHER = "copilot-auto";

class CountingBackend implements LLMBackend {
	calls = 0;
	readiness?: BackendReadiness;
	async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
		if (!String(params.system ?? "").includes("running summary of a conversation")) this.calls++;
		yield { type: "text", content: "Done." };
		yield {
			type: "done",
			usage: {
				input_tokens: 10,
				output_tokens: 5,
				cache_write_tokens: null,
				cache_read_tokens: null,
				estimated: false,
			},
		};
	}
	capabilities() {
		return {
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: false,
			vision: false,
			max_context: 8000,
		};
	}
}

describe("startup recovery before namespace discovery finishes (#667)", () => {
	let db: Database;
	let threadId: string;
	let placeholder: CountingBackend;
	let expanded: CountingBackend;
	let other: CountingBackend;
	let router: ModelRouter;
	let lineupReady: boolean;
	let discoverySettled: boolean;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		threadId = randomUUID();
		const now = new Date().toISOString();
		db.run(
			`INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted, model_hint)
			 VALUES (?, 'u', 'web', ?, ?, ?, ?, 0, NULL)`,
			[threadId, SITE, now, now, now],
		);
		db.run(
			`INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted)
			 VALUES (?, ?, 'user', 'hello', ?, ?, ?, 0)`,
			[randomUUID(), threadId, now, now, SITE],
		);
		lineupReady = false;
		discoverySettled = false;
		placeholder = new CountingBackend();
		placeholder.readiness = {
			isReady: () => lineupReady,
			isSettled: () => lineupReady || discoverySettled,
			start: () => {},
			dispose: () => {},
		};
		expanded = new CountingBackend();
		other = new CountingBackend();
		// Startup state: Copilot is ready, the Bedrock namespace placeholder is
		// registered but its lineup has not landed yet.
		router = new ModelRouter(
			new Map<string, LLMBackend>([
				[OTHER, other],
				[NAMESPACE, placeholder],
			]),
			OTHER,
		);
	});

	afterEach(() => db.close());

	function ctx(): AppContext {
		return {
			db,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			eventBus: { on: () => {}, off: () => {}, emit: () => {} },
			hostName: "test-host",
			siteId: SITE,
		} as unknown as AppContext;
	}

	/** The registrar's completion pass for the namespace lineup. */
	function completeDiscovery(): void {
		lineupReady = true;
		router.addDynamicBackend(EXPANDED, expanded, expanded.capabilities());
		router.removeBackend(NAMESPACE);
	}

	function run(modelId: string) {
		const sandbox = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
		return new MainAgentLoop(ctx(), sandbox, router, { threadId, userId: "u", modelId }).run();
	}

	function decommissionedAlerts(): number {
		const row = db
			.query(
				"SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND role = 'alert' AND content LIKE '%decommissioned%'",
			)
			.get(threadId) as { n: number };
		return row.n;
	}

	it("classifies a model missing from a partial inventory as transient-unavailable", () => {
		const resolution = resolveModel(EXPANDED, router, db, SITE);
		expect(resolution.kind).toBe("error");
		if (resolution.kind === "error") {
			expect(resolution.reason).toBe("transient-unavailable");
			expect(resolution.error).toContain(NAMESPACE);
		}
	});

	it("keeps a route pin pending while discovery runs instead of declaring it gone", () => {
		const resolution = resolveModel(`${EXPANDED}@${SITE}:bedrock:${EXPANDED}`, router, db, SITE);
		expect(resolution.kind).toBe("error");
		if (resolution.kind === "error") expect(resolution.reason).toBe("transient-unavailable");
	});

	it("runs the turn on the model once discovery lands during the wait", async () => {
		const release = setTimeout(completeDiscovery, 50);
		try {
			const result = await run(EXPANDED);
			expect(result.error).toBeUndefined();
			expect(expanded.calls).toBe(1);
			expect(other.calls).toBe(0);
			expect(decommissionedAlerts()).toBe(0);
		} finally {
			clearTimeout(release);
		}
	});

	it("keeps the unknown-model diagnostic once every lineup has settled", async () => {
		completeDiscovery();
		const resolution = resolveModel("gone-model", router, db, SITE);
		expect(resolution.kind === "error" && resolution.reason).toBe("unknown-model");
		const result = await run("gone-model");
		expect(result.error).toContain("decommissioned");
		expect(expanded.calls).toBe(0);
	});

	it("reports unknown-model once a never-ready lineup has settled", async () => {
		// The provider's first fetch failed (expired credentials, empty region) or
		// the grace window passed: the placeholder keeps retrying and never becomes
		// ready, but its absence no longer hides a removed model or stale pin.
		discoverySettled = true;
		expect(router.listPendingLineupIds()).toEqual([]);
		const resolution = resolveModel("gone-model", router, db, SITE);
		expect(resolution.kind === "error" && resolution.reason).toBe("unknown-model");
		const pin = resolveModel(`${EXPANDED}@${SITE}:bedrock:${EXPANDED}`, router, db, SITE);
		expect(pin.kind === "error" && pin.reason).not.toBe("transient-unavailable");
		const result = await run("gone-model");
		expect(result.error).toContain("decommissioned");
		expect(decommissionedAlerts()).toBe(1);
	});
});
