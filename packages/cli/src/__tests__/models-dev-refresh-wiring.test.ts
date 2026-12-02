/**
 * models.dev refresh wiring (#372): startup, periodic, and operator refreshes
 * all run through ModelsDevCache's serialized queue, and the result hook
 * re-resolves, re-gates (R-MC4), applies, and re-advertises. Teardown stops the
 * cache before the DB closes. Fetches are injected; no live network.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AppContext } from "@bound/core";
import { applySchema, createDatabase } from "@bound/core";
import type { ModelBackendsConfig as SharedModelBackendsConfig } from "@bound/shared";
import { TypedEventEmitter } from "@bound/shared";
import { initInference } from "../commands/start/inference";

const SITE = "md-refresh-site";

interface LogEntry {
	level: string;
	msg: string;
}

let db: ReturnType<typeof createDatabase>;
const logs: LogEntry[] = [];

beforeEach(() => {
	db = createDatabase(":memory:");
	applySchema(db);
	logs.length = 0;
	db.run("INSERT INTO hosts (site_id, host_name, modified_at, deleted) VALUES (?, ?, ?, 0)", [
		SITE,
		"md-host",
		new Date().toISOString(),
	]);
});

afterEach(() => {
	try {
		db.close();
	} catch {}
});

function makeLogger() {
	const mk = (level: string) => (msg: string) => logs.push({ level, msg });
	return { info: mk("info"), warn: mk("warn"), error: mk("error"), debug: () => {} };
}

/** A static backend with NO context_window: only models.dev can make it ready. */
function config(refreshIntervalMs?: number): SharedModelBackendsConfig {
	return {
		backends: [
			{
				id: "launch",
				provider: "openai-compatible",
				model: "llama3",
				base_url: "http://localhost:11434/v1",
				api_key: "x",
				price_per_m_input: 0,
				price_per_m_output: 0,
			},
		],
		default: "launch",
		...(refreshIntervalMs !== undefined && {
			models_dev: {
				enabled: true,
				url: "https://models.dev/api.json",
				refresh_interval_ms: refreshIntervalMs,
			},
		}),
	} as SharedModelBackendsConfig;
}

function appContext(cfg: SharedModelBackendsConfig): AppContext {
	return {
		db,
		siteId: SITE,
		hostName: "md-host",
		logger: makeLogger(),
		config: { modelBackends: cfg },
		optionalConfig: {},
		eventBus: new TypedEventEmitter(),
	} as unknown as AppContext;
}

const WITH_LIMIT = {
	"openai-compatible": { models: { llama3: { limit: { context: 8192, output: 4096 } } } },
};
const WITHOUT_MODEL = { "openai-compatible": { models: {} } };

type Step = { kind: "200"; body: unknown; etag: string } | { kind: "304" };

/** A scripted fetch: each call takes the next step, optionally gated. */
function scriptedFetch(steps: Step[]) {
	let calls = 0;
	let gate: Promise<void> | null = null;
	let release: () => void = () => {};
	const fetchImpl = (async () => {
		const step = steps[Math.min(calls, steps.length - 1)];
		calls++;
		if (gate) await gate;
		if (step.kind === "304") return new Response(null, { status: 304 });
		return new Response(JSON.stringify(step.body), {
			status: 200,
			headers: { etag: step.etag, "content-type": "application/json" },
		});
	}) as unknown as typeof globalThis.fetch;
	return {
		fetch: fetchImpl,
		calls: () => calls,
		hold() {
			gate = new Promise<void>((r) => {
				release = r;
			});
		},
		release() {
			gate = null;
			release();
		},
	};
}

function advertisedIds(): string[] {
	const row = db.query("SELECT models FROM hosts WHERE site_id = ?").get(SITE) as {
		models: string | null;
	};
	return row.models ? (JSON.parse(row.models) as Array<{ id: string }>).map((m) => m.id) : [];
}

async function waitFor(predicate: () => boolean, ms = 2000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!predicate() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
}

describe("models.dev refresh publication (#372)", () => {
	it("startup refresh publishes through the result hook: unready backend flips ready and advertises", async () => {
		const script = scriptedFetch([{ kind: "200", body: WITH_LIMIT, etag: '"v1"' }]);
		script.hold();
		const ctx = appContext(config());
		const result = await initInference(ctx, {}, { modelsDevFetch: script.fetch });
		const router = result.modelRouter;
		if (!router) throw new Error("no router");

		// Before the registry answers, the window resolves nowhere (R-MC4).
		expect(router.isNotReady("launch")).toBe(true);
		expect(advertisedIds()).not.toContain("launch");

		script.release();
		expect(await result.modelsDevRefresh).toBe("updated");
		// The run resolves only after its result hook settled.
		expect(router.isNotReady("launch")).toBe(false);
		expect(advertisedIds()).toContain("launch");
		expect(router.getEffectiveCapabilities("launch")?.max_context).toBe(8192);
		await result.modelsDevCache?.stop();
	});

	it("periodic refresh runs the same hook", async () => {
		const script = scriptedFetch([
			{ kind: "200", body: WITHOUT_MODEL, etag: '"v1"' },
			{ kind: "200", body: WITH_LIMIT, etag: '"v2"' },
		]);
		const ctx = appContext(config(20));
		const result = await initInference(ctx, {}, { modelsDevFetch: script.fetch });
		const router = result.modelRouter;
		if (!router) throw new Error("no router");
		await result.modelsDevRefresh;
		expect(router.isNotReady("launch")).toBe(true);

		await waitFor(() => !router.isNotReady("launch"));
		expect(script.calls()).toBeGreaterThanOrEqual(2);
		expect(router.isNotReady("launch")).toBe(false);
		expect(advertisedIds()).toContain("launch");
		await result.modelsDevCache?.stop();
	});
});
