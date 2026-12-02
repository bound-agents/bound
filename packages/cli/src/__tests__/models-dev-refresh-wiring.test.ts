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

describe("operator models.dev trigger (#372)", () => {
	it("re-runs the readiness gate even when the registry answers 304", async () => {
		const script = scriptedFetch([
			{ kind: "200", body: WITHOUT_MODEL, etag: '"v1"' },
			{ kind: "304" },
		]);
		const cfg = config();
		const ctx = appContext(cfg);
		const result = await initInference(ctx, {}, { modelsDevFetch: script.fetch });
		const router = result.modelRouter;
		if (!router || !result.refreshModelsDev) throw new Error("no trigger");
		await result.modelsDevRefresh;
		expect(router.isNotReady("launch")).toBe(true);

		// The operator supplies the launch-day window in the live config.
		(cfg.backends[0] as { context_window?: number }).context_window = 8192;
		const outcome = await result.refreshModelsDev();

		expect(outcome.status).toBe("not-modified");
		expect(outcome.notReady).toEqual([]);
		expect(typeof outcome.fetchedAt).toBe("string");
		expect(router.isNotReady("launch")).toBe(false);
		expect(advertisedIds()).toContain("launch");
		await result.modelsDevCache?.stop();
	});

	it("a trigger during an in-flight run joins one queued follow-up fetch", async () => {
		const script = scriptedFetch([
			{ kind: "200", body: WITHOUT_MODEL, etag: '"v1"' },
			{ kind: "200", body: WITH_LIMIT, etag: '"v2"' },
		]);
		script.hold();
		const ctx = appContext(config());
		const result = await initInference(ctx, {}, { modelsDevFetch: script.fetch });
		if (!result.refreshModelsDev) throw new Error("no trigger");
		const first = result.refreshModelsDev();
		const second = result.refreshModelsDev();
		script.release();
		const [a, b] = await Promise.all([first, second]);
		expect(a.status).toBe("updated");
		expect(b.status).toBe("updated");
		// Startup run + exactly one queued follow-up.
		expect(script.calls()).toBe(2);
		expect(a.notReady).toEqual([]);
		await result.modelsDevCache?.stop();
	});

	it("is absent when models.dev is disabled", async () => {
		const cfg = {
			...config(),
			models_dev: { enabled: false, url: "https://models.dev/api.json", refresh_interval_ms: 1000 },
		} as SharedModelBackendsConfig;
		const result = await initInference(appContext(cfg), {});
		expect(result.refreshModelsDev).toBeUndefined();
		expect(result.modelsDevCache).toBeNull();
	});

	it("reports a failed catalog pass on a 304 refresh, then a later refresh succeeds", async () => {
		const script = scriptedFetch([
			{ kind: "200", body: WITHOUT_MODEL, etag: '"v1"' },
			{ kind: "304" },
		]);
		const cfg = config();
		const result = await initInference(appContext(cfg), {}, { modelsDevFetch: script.fetch });
		const router = result.modelRouter;
		if (!router || !result.refreshModelsDev) throw new Error("no trigger");
		await result.modelsDevRefresh;
		(cfg.backends[0] as { context_window?: number }).context_window = 8192;

		const apply = router.applyResolvedCatalog.bind(router);
		router.applyResolvedCatalog = () => {
			throw new Error("apply boom");
		};
		const failed = await result.refreshModelsDev();
		expect(failed.status).toBe("not-modified");
		expect(failed.catalogPass.ok).toBe(false);
		if (!failed.catalogPass.ok) expect(failed.catalogPass.error).toContain("apply boom");
		// Background logging still fires for the failed pass.
		expect(logs.some((l) => l.level === "warn" && l.msg.includes("Catalog"))).toBe(true);

		router.applyResolvedCatalog = apply;
		const ok = await result.refreshModelsDev();
		expect(ok.catalogPass).toEqual({ ok: true });
		expect(ok.notReady).toEqual([]);
		expect(advertisedIds()).toContain("launch");
		await result.modelsDevCache?.stop();
	});

	it("an updated refresh reports the hook's own pass failure without a second pass", async () => {
		const script = scriptedFetch([
			{ kind: "200", body: WITHOUT_MODEL, etag: '"v1"' },
			{ kind: "200", body: WITH_LIMIT, etag: '"v2"' },
		]);
		const result = await initInference(appContext(config()), {}, { modelsDevFetch: script.fetch });
		const router = result.modelRouter;
		if (!router || !result.refreshModelsDev) throw new Error("no trigger");
		await result.modelsDevRefresh;

		let applies = 0;
		router.applyResolvedCatalog = () => {
			applies++;
			throw new Error("advertise path down");
		};
		const outcome = await result.refreshModelsDev();
		expect(outcome.status).toBe("updated");
		expect(outcome.catalogPass.ok).toBe(false);
		expect(applies).toBe(1);
		await result.modelsDevCache?.stop();
	});
});

describe("models.dev shutdown ordering (#372)", () => {
	it("stop() before DB close: the in-flight run settles as stopped and never touches the DB", async () => {
		const script = scriptedFetch([{ kind: "200", body: WITH_LIMIT, etag: '"v1"' }]);
		script.hold();
		const ctx = appContext(config());
		const result = await initInference(ctx, {}, { modelsDevFetch: script.fetch });
		const cache = result.modelsDevCache;
		if (!cache) throw new Error("no cache");

		// Teardown order from startNode: stop the cache, await the startup
		// refresh, THEN close the DB.
		let stopped = false;
		const stopping = cache.stop().then(() => {
			stopped = true;
		});
		await new Promise((r) => setTimeout(r, 10));
		expect(stopped).toBe(false);
		script.release();
		await stopping;
		expect(await result.modelsDevRefresh).toBe("stopped");
		db.close();

		// No hook ran: nothing logged a refresh status, and later triggers no-op.
		expect(logs.some((l) => l.msg.startsWith("[llm] models.dev cache refresh"))).toBe(false);
		expect((await result.refreshModelsDev?.())?.status).toBe("stopped");
		expect(script.calls()).toBe(1);
	});

	it("stop() waits for a result hook that is already re-advertising", async () => {
		const script = scriptedFetch([{ kind: "200", body: WITH_LIMIT, etag: '"v1"' }]);
		const ctx = appContext(config());
		const result = await initInference(ctx, {}, { modelsDevFetch: script.fetch });
		const router = result.modelRouter;
		const cache = result.modelsDevCache;
		if (!router || !cache) throw new Error("no cache");
		// Stop races the hook; stop() must not resolve before the hook finishes,
		// so the backend is already ready when it does.
		const status = result.modelsDevRefresh;
		await cache.stop();
		expect(cache.isRefreshing()).toBe(false);
		const settled = await status;
		if (settled === "updated") expect(router.isNotReady("launch")).toBe(false);
		db.close();
	});
});
