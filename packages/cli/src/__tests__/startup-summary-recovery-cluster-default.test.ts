/**
 * Extraction makes two calls per thread with new input (summary, then
 * memories), so call counts below are 2 per summarized thread.
 *
 * #1073: the startup summary catch-up resolves the synced default role the way
 * a hintless turn does, including a model served only by another host, and
 * uses the host's own default only when that role is unset or unresolvable.
 * An account-level failure ends the catch-up with one warning.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import type { BackendConfig, ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { LLMError, ModelRouter, makeRouteId } from "@bound/llm";
import { startStartupSummaryRecovery } from "../commands/start/inference";

const SITE = "local-site";
const REMOTE_SITE = "remote-site";

const CAPS = {
	streaming: true,
	tool_use: true,
	system_prompt: true,
	prompt_caching: false,
	vision: false,
	max_context: 8000,
};

class SummaryLLM implements LLMBackend {
	calls = 0;
	async *chat(_params: ChatParams): AsyncGenerator<StreamChunk> {
		this.calls++;
		yield { type: "text" as const, content: "a recovered summary" };
		yield {
			type: "done" as const,
			usage: {
				input_tokens: 1,
				output_tokens: 1,
				cache_write_tokens: null,
				cache_read_tokens: null,
				estimated: false,
			},
		};
	}
	capabilities() {
		return CAPS;
	}
}

/** An account with no credit: every call fails before any output. */
class NoCreditLLM extends SummaryLLM {
	override async *chat(_params: ChatParams): AsyncGenerator<StreamChunk> {
		this.calls++;
		throw new LLMError(
			"Insufficient balance or no resource package. Please recharge.",
			"openai-compatible",
			429,
		);
		// biome-ignore lint/correctness/noUnreachable: generator shape
		yield { type: "text" as const, content: "" };
	}
}

let db: Database;
let logs: Array<{ level: string; msg: string }>;

beforeEach(() => {
	db = createDatabase(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	logs = [];
});

afterEach(() => {
	try {
		db.close();
	} catch {}
});

function appContext(): AppContext {
	const mk = (level: string) => (msg: string) => logs.push({ level, msg });
	return {
		db,
		siteId: SITE,
		hostName: "local-host",
		logger: { info: mk("info"), warn: mk("warn"), error: mk("error"), debug: () => {} },
		eventBus: { on: () => {}, off: () => {}, emit: () => {} },
		optionalConfig: {},
	} as unknown as AppContext;
}

function routerWithDefault(
	id: string,
	backend: LLMBackend,
	now: () => number = Date.now,
): ModelRouter {
	const configs = new Map<string, BackendConfig>([
		[id, { id, provider: "openai-compatible", model: id, logicalModel: id }],
	]);
	const identities = new Map([
		[
			id,
			{
				routeId: makeRouteId(SITE, "openai-compatible", id),
				reasoningOrigin: `${SITE}:openai-compatible`,
			},
		],
	]);
	return new ModelRouter(
		new Map([[id, backend]]),
		id,
		undefined,
		configs,
		undefined,
		now,
		identities,
	);
}

function setDefaultRole(model: string): void {
	db.run(
		"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES ('routing.model_roles', ?, ?, 0)",
		[JSON.stringify({ default: model }), new Date().toISOString()],
	);
}

function addRemoteHost(model: string, ageMs = 0): void {
	const now = new Date(Date.now() - ageMs).toISOString();
	db.run(
		"INSERT INTO hosts (site_id, host_name, models, work_spool_capable, online_at, modified_at, deleted) VALUES (?, ?, ?, 1, ?, ?, 0)",
		[
			REMOTE_SITE,
			"remote-host",
			JSON.stringify([
				{
					id: model,
					logical_model: model,
					route_id: `${REMOTE_SITE}:bedrock:${model}`,
					capabilities: CAPS,
				},
			]),
			now,
			now,
		],
	);
}

/** The serving host's heartbeat, as this host's replica last saw it. */
function setRemoteSeen(ageMs: number): void {
	const at = new Date(Date.now() - ageMs).toISOString();
	db.run("UPDATE hosts SET online_at = ?, modified_at = ? WHERE site_id = ?", [
		at,
		at,
		REMOTE_SITE,
	]);
}

function seedThread(id: string): void {
	const at = "2026-12-30T08:00:00.000Z";
	db.run(
		`INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted, summary)
		 VALUES (?, 'u', 'web', ?, ?, ?, ?, 0, NULL)`,
		[id, SITE, at, at, at],
	);
	db.run(
		`INSERT INTO messages (id, thread_id, role, content, created_at, host_origin, deleted)
		 VALUES (?, ?, 'user', 'please do the thing', ?, ?, 0)`,
		[`${id}-u`, id, at, SITE],
	);
	db.run(
		`INSERT INTO messages (id, thread_id, role, content, created_at, host_origin, deleted)
		 VALUES (?, ?, 'assistant', 'done', ?, ?, 0)`,
		[`${id}-a`, id, "2026-12-30T08:00:01.000Z", SITE],
	);
}

function summaryOf(id: string): string | null {
	return (
		db.query("SELECT summary FROM threads WHERE id = ?").get(id) as { summary: string | null }
	).summary;
}

describe("startup summary catch-up uses the cluster default (#1073)", () => {
	it("relays to the host serving the synced default when the own default has no credit", async () => {
		seedThread("t1");
		seedThread("t2");
		const own = new NoCreditLLM();
		const router = routerWithDefault("zai-glm", own);
		setDefaultRole("claude-x");
		addRemoteHost("claude-x");
		const relayed: Array<{ modelId: string; sites: string[] }> = [];
		const remote = new SummaryLLM();

		const recovery = startStartupSummaryRecovery(appContext(), router, {
			pollIntervalMs: 5,
			readyTimeoutMs: 2_000,
			relayBackend: (hosts, modelId) => {
				relayed.push({ modelId, sites: hosts.map((h) => h.site_id) });
				return remote;
			},
		});
		await recovery.done;

		expect(own.calls).toBe(0);
		expect(remote.calls).toBe(4);
		expect(relayed[0]).toEqual({ modelId: "claude-x", sites: [REMOTE_SITE] });
		expect(summaryOf("t1")).toBe("a recovered summary");
		expect(summaryOf("t2")).toBe("a recovered summary");
		expect(logs.filter((l) => l.level === "warn")).toEqual([]);
	});

	it("ends with one warning on an account-level failure instead of one per thread", async () => {
		for (let i = 0; i < 4; i++) seedThread(`t${i}`);
		const own = new NoCreditLLM();
		const router = routerWithDefault("zai-glm", own);

		const recovery = startStartupSummaryRecovery(appContext(), router, {
			pollIntervalMs: 5,
			readyTimeoutMs: 2_000,
		});
		await recovery.done;

		expect(own.calls).toBe(1);
		const warns = logs.filter((l) => l.level === "warn");
		expect(warns).toHaveLength(1);
		expect(warns[0]?.msg).toContain("zai-glm");
	});

	it("waits for the relay before using a default served elsewhere", async () => {
		seedThread("t1");
		const own = new NoCreditLLM();
		const router = routerWithDefault("zai-glm", own);
		setDefaultRole("claude-x");
		addRemoteHost("claude-x");
		const remote = new SummaryLLM();
		let up = false;
		const recovery = startStartupSummaryRecovery(appContext(), router, {
			pollIntervalMs: 5,
			readyTimeoutMs: 5_000,
			relayReady: () => up,
			relayBackend: () => remote,
		});
		await new Promise((r) => setTimeout(r, 30));
		expect(remote.calls + own.calls).toBe(0);
		up = true;
		await recovery.done;
		expect(own.calls).toBe(0);
		expect(summaryOf("t1")).toBe("a recovered summary");
	});

	it("waits for a serving host whose replicated heartbeat is stale at startup", async () => {
		seedThread("t1");
		const own = new NoCreditLLM();
		const router = routerWithDefault("zai-glm", own);
		setDefaultRole("claude-x");
		addRemoteHost("claude-x", 6 * 60_000);
		const remote = new SummaryLLM();
		const recovery = startStartupSummaryRecovery(appContext(), router, {
			pollIntervalMs: 5,
			readyTimeoutMs: 5_000,
			relayBackend: () => remote,
		});
		await new Promise((r) => setTimeout(r, 30));
		expect(remote.calls + own.calls).toBe(0);
		// Sync delivers a fresh heartbeat.
		setRemoteSeen(0);
		await recovery.done;
		expect(own.calls).toBe(0);
		expect(summaryOf("t1")).toBe("a recovered summary");
		expect(logs.filter((l) => l.level === "warn")).toEqual([]);
	});

	it("uses the host default when the serving host stays stale for the whole wait", async () => {
		seedThread("t1");
		const own = new SummaryLLM();
		const router = routerWithDefault("local-model", own);
		setDefaultRole("claude-x");
		addRemoteHost("claude-x", 6 * 60_000);
		const started = performance.now();
		const recovery = startStartupSummaryRecovery(appContext(), router, {
			pollIntervalMs: 5,
			readyTimeoutMs: 50,
			relayBackend: () => new SummaryLLM(),
		});
		await recovery.done;
		expect(performance.now() - started).toBeGreaterThanOrEqual(45);
		expect(own.calls).toBe(2);
		expect(summaryOf("t1")).toBe("a recovered summary");
	});

	it("ends with one warning, not the host default, when the serving host drops out mid-run", async () => {
		for (let i = 0; i < 4; i++) seedThread(`t${i}`);
		const own = new NoCreditLLM();
		const router = routerWithDefault("zai-glm", own);
		setDefaultRole("claude-x");
		addRemoteHost("claude-x");
		const remote = new SummaryLLM();
		const recovery = startStartupSummaryRecovery(appContext(), router, {
			pollIntervalMs: 5,
			readyTimeoutMs: 100,
			relayBackend: () => {
				// Two calls summarize the first thread; then the host goes quiet.
				if (remote.calls >= 2) setRemoteSeen(6 * 60_000);
				return remote;
			},
		});
		await recovery.done;
		expect(own.calls).toBe(0);
		expect(remote.calls).toBe(4);
		expect(logs.filter((l) => l.level === "warn")).toHaveLength(1);
	});

	it("resumes when the serving host goes quiet mid-run and comes back", async () => {
		for (let i = 0; i < 4; i++) seedThread(`t${i}`);
		const own = new NoCreditLLM();
		const router = routerWithDefault("zai-glm", own);
		setDefaultRole("claude-x");
		addRemoteHost("claude-x");
		const remote = new SummaryLLM();
		let dropped = false;
		const recovery = startStartupSummaryRecovery(appContext(), router, {
			pollIntervalMs: 5,
			readyTimeoutMs: 5_000,
			relayBackend: () => {
				if (remote.calls >= 2 && !dropped) {
					dropped = true;
					setRemoteSeen(6 * 60_000);
					setTimeout(() => setRemoteSeen(0), 40);
				}
				return remote;
			},
		});
		await recovery.done;
		expect(dropped).toBe(true);
		expect(own.calls).toBe(0);
		for (let i = 0; i < 4; i++) expect(summaryOf(`t${i}`)).toBe("a recovered summary");
		expect(logs.filter((l) => l.level === "warn")).toEqual([]);
	});

	it("resumes after another caller's failure backs off the host's own default mid-run", async () => {
		for (let i = 0; i < 4; i++) seedThread(`t${i}`);
		let clockOffset = 0;
		let router: ModelRouter;
		class FailsElsewhere extends SummaryLLM {
			override async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
				yield* super.chat(params);
				if (this.calls !== 2) return;
				router.recordRouteFailure("local-model", { errorKind: "server" });
				// The backoff passes while the catch-up waits.
				setTimeout(() => {
					clockOffset = 60 * 60_000;
				}, 40);
			}
		}
		const own = new FailsElsewhere();
		router = routerWithDefault("local-model", own, () => Date.now() + clockOffset);
		setDefaultRole("local-model");
		const recovery = startStartupSummaryRecovery(appContext(), router, {
			pollIntervalMs: 5,
			readyTimeoutMs: 5_000,
		});
		await recovery.done;
		for (let i = 0; i < 4; i++) expect(summaryOf(`t${i}`)).toBe("a recovered summary");
		expect(logs.filter((l) => l.level === "warn")).toEqual([]);
	});

	it("stops quietly when shut down while waiting mid-run", async () => {
		for (let i = 0; i < 4; i++) seedThread(`t${i}`);
		const own = new NoCreditLLM();
		const router = routerWithDefault("zai-glm", own);
		setDefaultRole("claude-x");
		addRemoteHost("claude-x");
		const remote = new SummaryLLM();
		const recovery = startStartupSummaryRecovery(appContext(), router, {
			pollIntervalMs: 5,
			readyTimeoutMs: 60_000,
			relayBackend: () => {
				if (remote.calls >= 2) setRemoteSeen(6 * 60_000);
				return remote;
			},
		});
		for (let i = 0; i < 200 && remote.calls < 4; i++) await new Promise((r) => setTimeout(r, 5));
		await new Promise((r) => setTimeout(r, 30));
		expect(recovery.isActive()).toBe(true);
		recovery.stop();
		db.close();
		await recovery.done;
		await new Promise((r) => setTimeout(r, 30));
		expect(remote.calls).toBe(4);
		expect(own.calls).toBe(0);
		expect(logs.filter((l) => l.level === "warn")).toEqual([]);
	});

	it("falls back to the host default when the relay never comes up within the bound", async () => {
		seedThread("t1");
		const own = new SummaryLLM();
		const router = routerWithDefault("local-model", own);
		setDefaultRole("claude-x");
		addRemoteHost("claude-x");
		const remote = new SummaryLLM();
		const recovery = startStartupSummaryRecovery(appContext(), router, {
			pollIntervalMs: 5,
			readyTimeoutMs: 50,
			relayReady: () => false,
			relayBackend: () => remote,
		});
		await recovery.done;
		expect(remote.calls).toBe(0);
		expect(own.calls).toBe(2);
		expect(summaryOf("t1")).toBe("a recovered summary");
	});

	it("uses the host default when the synced role names a model nobody serves", async () => {
		seedThread("t1");
		const own = new SummaryLLM();
		const router = routerWithDefault("local-model", own);
		setDefaultRole("nowhere-model");

		const recovery = startStartupSummaryRecovery(appContext(), router, {
			pollIntervalMs: 5,
			readyTimeoutMs: 2_000,
		});
		await recovery.done;

		expect(own.calls).toBe(2);
		expect(summaryOf("t1")).toBe("a recovered summary");
	});

	it("uses the host default as on main when no role is synced", async () => {
		seedThread("t1");
		const own = new SummaryLLM();
		const router = routerWithDefault("local-model", own);
		const recovery = startStartupSummaryRecovery(appContext(), router);
		expect(logs.some((l) => l.msg.includes("Queued summary extraction for 1 thread"))).toBe(true);
		await recovery.done;
		expect(own.calls).toBe(2);
	});
});
