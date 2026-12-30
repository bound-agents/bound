import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, insertRow } from "@bound/core";
import type { BackendConfig, LLMBackend, StreamChunk } from "@bound/llm";
import { LLMError, ModelRouter } from "@bound/llm";
import { type Logger, relaySchema, TypedEventEmitter } from "@bound/shared";
import { MainAgentLoop } from "../agent-loop";
import type { MCPClient } from "../mcp-client";
import { resolveModel } from "../model-resolution";
import { createRelayBackend } from "../relay-backend";
import { RelayProcessor } from "../relay-processor";
import { createSummaryFailoverBackend } from "../summary-failover";

/**
 * #1075: a host draining for a restart serves one model on two routes, and one of
 * them always refuses. The caller waits out the restart on its last candidate; a
 * route refused only because of the restart must stay available after that.
 */

const CALLER = "caller-site";
const EX = "exec-site";
const EX2 = "exec-two";
const quiet: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const CAPS = {
	streaming: true,
	tool_use: true,
	system_prompt: true,
	prompt_caching: false,
	vision: false,
	max_context: 8000,
};
const USAGE = {
	input_tokens: 1,
	output_tokens: 1,
	cache_write_tokens: null,
	cache_read_tokens: null,
	estimated: false,
};
const isSummary = (s: unknown) =>
	typeof s === "string" && s.startsWith("You are maintaining a running summary");

class Ok implements LLMBackend {
	calls = 0;
	async *chat(p?: { system?: string }): AsyncGenerator<StreamChunk> {
		if (!isSummary(p?.system)) this.calls++;
		yield { type: "text", content: "served" };
		yield { type: "done", usage: USAGE };
	}
	capabilities() {
		return CAPS;
	}
}
class Refuse implements LLMBackend {
	calls = 0;
	async *chat(p?: { system?: string }): AsyncGenerator<StreamChunk> {
		if (!isSummary(p?.system)) this.calls++;
		yield* [] as StreamChunk[];
		throw new LLMError(
			"data retention mode 'default' is not available for this model",
			"bedrock",
			400,
		);
	}
	capabilities() {
		return CAPS;
	}
}

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const c of cleanups.splice(0).reverse()) c();
});

interface Host {
	site: string;
	db: Database;
	bus: TypedEventEmitter;
}
function makeHost(site: string): Host {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	cleanups.push(() => db.close());
	return { site, db, bus: new TypedEventEmitter() };
}
function addHost(db: Database, site: string, version: string, routes: string[]) {
	const now = new Date().toISOString();
	db.run(
		`INSERT INTO hosts (site_id, host_name, version, models, online_at, modified_at, work_spool_capable, deleted)
		 VALUES (?, ?, ?, ?, ?, ?, 1, 0)`,
		[
			site,
			`${site}.local`,
			version,
			routes.length
				? JSON.stringify(
						routes.map((r) => ({ id: "m1", logical_model: "m1", route_id: r, capabilities: CAPS })),
					)
				: null,
			now,
			now,
		],
	);
}
function pumpOnce(from: Host, to: Host): void {
	const rows = from.db
		.query("SELECT * FROM durable_work WHERE target_site_id = ? AND claim_state = 'pending'")
		.all(to.site) as Array<Record<string, string | number | null>>;
	for (const row of rows) {
		to.db.run(
			`INSERT OR IGNORE INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, expires_at, ref_id, source_site, received_at, stream_id, trace_context)
			 VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?, ?, ?)`,
			[
				row.id,
				row.target_site_id,
				row.kind,
				row.payload,
				row.idempotency_key,
				row.created_at,
				row.expires_at,
				row.ref_id,
				row.source_site,
				new Date().toISOString(),
				row.stream_id,
				row.trace_context,
			],
		);
		from.db.run("UPDATE durable_work SET claim_state = 'consumed', consumed_at = ? WHERE id = ?", [
			new Date().toISOString(),
			row.id as string,
		]);
		to.bus.emit("relay:inbox", { kind: row.kind, stream_id: row.stream_id } as never);
	}
}
function link(a: Host, b: Host) {
	const t = setInterval(() => {
		pumpOnce(a, b);
		pumpOnce(b, a);
	}, 10);
	cleanups.push(() => clearInterval(t));
}
function execRouter(site: string, routes: Array<[string, LLMBackend]>): ModelRouter {
	return new ModelRouter(
		new Map(routes),
		routes[0][0],
		undefined,
		new Map<string, BackendConfig>(
			routes.map(([id]) => [id, { id, provider: "bedrock", model: "m1", logicalModel: "m1" }]),
		),
		undefined,
		Date.now,
		new Map(
			routes.map(([id]) => [
				id,
				{ routeId: `${site}:bedrock:${id}` as never, reasoningOrigin: `${site}:bedrock` },
			]),
		),
	);
}
function start(host: Host, router: ModelRouter) {
	const p = new RelayProcessor(
		host.db,
		host.site,
		new Map<string, MCPClient>(),
		router,
		quiet,
		host.bus,
	);
	const h = p.start(10);
	let done = false;
	const stop = () => {
		if (!done) {
			done = true;
			h.stop();
		}
	};
	cleanups.push(stop);
	return { p, stop };
}

/** A caller and a draining host with a working and a refusing route for one model. */
function setup(order: string[], third = false) {
	const caller = makeHost(CALLER);
	const ex = makeHost(EX);
	link(caller, ex);
	const share = new Ok();
	const main = new Refuse();
	const SHARE = `${EX}:bedrock:share`;
	const MAIN = `${EX}:bedrock:main`;
	const THIRD = `${EX2}:bedrock:share`;
	addHost(caller.db, EX, "0.0.377", [SHARE, MAIN]);
	addHost(ex.db, CALLER, "0.0.377", []);
	const exRouter = execRouter(EX, [
		["share", share],
		["main", main],
	]);
	let proc = start(ex, exRouter);
	proc.p.pauseRemoteClaims();
	const other = new Ok();
	if (third) {
		const ex2 = makeHost(EX2);
		link(caller, ex2);
		addHost(caller.db, EX2, "0.0.377", [THIRD]);
		addHost(ex2.db, CALLER, "0.0.377", []);
		start(ex2, execRouter(EX2, [["share", other]]));
	}
	const names: Record<string, string> = { share: SHARE, main: MAIN, third: THIRD };
	const now = new Date().toISOString();
	insertRow(
		caller.db,
		"model_routing_rules",
		{
			logical_model: "m1",
			route_order: JSON.stringify(order.map((n) => names[n])),
			fallback_policy: null,
			deleted: 0,
			modified_at: now,
		},
		CALLER,
	);
	const localRouter = new ModelRouter(
		new Map<string, LLMBackend>([["other", new Ok()]]),
		"other",
		undefined,
		new Map<string, BackendConfig>([
			["other", { id: "other", provider: "openai-compatible", model: "x", logicalModel: "x" }],
		]),
		undefined,
		Date.now,
		new Map([
			[
				"other",
				{
					routeId: `${CALLER}:openai-compatible:other` as never,
					reasoningOrigin: `${CALLER}:openai-compatible`,
				},
			],
		]),
	);
	const relay = relaySchema.parse({ first_token_timeout_ms: 1000, inference_timeout_ms: 20000 });
	const restart = async () => {
		await Bun.sleep(1500);
		proc.stop();
		proc = start(ex, exRouter);
	};
	return { caller, localRouter, relay, restart, share, main, other };
}

async function runTurn(order: string[], third = false) {
	const s = setup(order, third);
	const { db } = s.caller;
	const now = new Date().toISOString();
	const threadId = randomUUID();
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted, model_hint) VALUES (?, 'test-user', 'web', ?, ?, ?, ?, 0, 'm1')",
		[threadId, CALLER, now, now, now],
	);
	insertRow(
		db,
		"messages",
		{
			id: randomUUID(),
			thread_id: threadId,
			role: "user",
			content: "hello",
			model_id: null,
			tool_name: null,
			created_at: now,
			modified_at: now,
			host_origin: CALLER,
			deleted: 0,
		},
		CALLER,
	);
	const ctx = {
		db,
		logger: quiet,
		eventBus: s.caller.bus,
		hostName: "caller.local",
		siteId: CALLER,
		optionalConfig: { sync: { ok: true, value: { relay: s.relay } } },
	} as unknown as AppContext;
	const sandbox = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
	const run = new MainAgentLoop(ctx, sandbox as never, s.localRouter, {
		threadId,
		userId: "test-user",
		modelId: "m1",
	}).run();
	await s.restart();
	return { ...s, result: await run };
}

describe("a restarting host whose other route refuses the model (#1075)", () => {
	it("returns to the working route when the refusing one was tried last", async () => {
		const { result, share, main } = await runTurn(["share", "main"]);
		expect(result.error).toBeUndefined();
		expect(share.calls).toBe(1);
		expect(main.calls).toBe(1);
	}, 30_000);

	it("waits on the working route when it was tried last", async () => {
		const { result, share, main } = await runTurn(["main", "share"]);
		expect(result.error).toBeUndefined();
		expect(share.calls).toBe(1);
		expect(main.calls).toBe(0);
	}, 30_000);

	it("uses a healthy host instead of waiting", async () => {
		const { result, share, other } = await runTurn(["share", "main", "third"], true);
		expect(result.error).toBeUndefined();
		expect(other.calls).toBe(1);
		expect(share.calls).toBe(0);
	}, 30_000);

	it("returns to the working route for a summary call", async () => {
		const { caller, localRouter, relay, restart, share, main } = setup(["share", "main"]);
		const first = resolveModel("m1", localRouter, caller.db, CALLER);
		if (first.kind !== "remote") throw new Error(`expected a remote route, got ${first.kind}`);
		const backend = createSummaryFailoverBackend(
			{
				db: caller.db,
				siteId: CALLER,
				logger: quiet,
				modelRouter: localRouter,
				localFailover: true,
				createRelay: (route, ref) =>
					createRelayBackend(
						{ db: caller.db, eventBus: caller.bus, siteId: CALLER, logger: quiet },
						route.hosts,
						route.modelId,
						relay.inference_timeout_ms,
						{ firstTokenTimeoutMs: relay.first_token_timeout_ms, relayMetadataRef: ref },
					),
			},
			"m1",
			first,
		);
		const text = (async () => {
			let out = "";
			for await (const chunk of backend.chat({
				threadId: "t1",
				messages: [{ role: "user", content: "summarize" }],
			})) {
				if (chunk.type === "text") out += chunk.content;
			}
			return out;
		})();
		await restart();
		expect(await text).toBe("served");
		expect(share.calls).toBe(1);
		expect(main.calls).toBe(1);
	}, 30_000);
});
