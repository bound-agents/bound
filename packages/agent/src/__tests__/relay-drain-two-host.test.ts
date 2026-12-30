import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import type { BackendReadiness, ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { type Logger, TypedEventEmitter } from "@bound/shared";
import { lastValueFrom, NEVER, Subject, toArray } from "rxjs";
import type { MCPClient } from "../mcp-client";
import { RelayProcessor } from "../relay-processor";
import type { EligibleHost } from "../relay-router";
import {
	consumedRelayRouteKeys,
	createRelayStream$,
	type RelayMetadataRef,
	recordRemoteRouteOutcomes,
} from "../relay-stream$";

/**
 * #1075: a model request relayed to a host that is draining for a restart, or
 * that has just restarted and is still loading its model list. Each host has
 * its own database; a pump moves durable rows between them the way the sync
 * transport does.
 */

const CALLER = "caller-site";
/** First release whose callers wait for a restarting host (RELAY_RESTART_WAIT_MIN_VERSION). */
const WAITING_VERSION = "0.0.377";
const PRE_WAIT_VERSION = "0.0.376";
const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

class TextBackend implements LLMBackend {
	calls = 0;
	readiness?: BackendReadiness;
	async *chat(_params: ChatParams): AsyncGenerator<StreamChunk> {
		this.calls++;
		yield { type: "text", content: "hi" };
		yield {
			type: "done",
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
		return {
			streaming: true,
			tool_use: false,
			system_prompt: false,
			prompt_caching: false,
			vision: false,
			max_context: 8000,
		};
	}
}

interface Host {
	site: string;
	db: Database;
	bus: TypedEventEmitter;
}

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function addHostRow(db: Database, site: string, version: string | null): void {
	const now = new Date().toISOString();
	db.run(
		`INSERT INTO hosts (site_id, host_name, version, online_at, modified_at, work_spool_capable, deleted)
		 VALUES (?, ?, ?, ?, ?, 1, 0)`,
		[site, `${site}.local`, version, now, now],
	);
}

function makeHost(site: string): Host {
	const db = new Database(":memory:");
	applySchema(db);
	cleanups.push(() => db.close());
	return { site, db, bus: new TypedEventEmitter() };
}

/** Moves pending rows addressed to `to.site` out of `from`, like a transfer. */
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

function link(caller: Host, executor: Host, callerVersion: string | null): void {
	addHostRow(caller.db, executor.site, WAITING_VERSION);
	addHostRow(executor.db, caller.site, callerVersion);
	const timer = setInterval(() => {
		pumpOnce(caller, executor);
		pumpOnce(executor, caller);
	}, 10);
	cleanups.push(() => clearInterval(timer));
}

function startProcessor(host: Host, router: ModelRouter): RelayProcessor {
	const processor = new RelayProcessor(
		host.db,
		host.site,
		new Map<string, MCPClient>(),
		router,
		logger,
		host.bus,
	);
	const handle = processor.start(10);
	let stopped = false;
	const stop = () => {
		if (stopped) return;
		stopped = true;
		handle.stop();
	};
	cleanups.push(stop);
	(processor as unknown as { stopForTest: () => void }).stopForTest = stop;
	return processor;
}

function stopProcessor(processor: RelayProcessor): void {
	(processor as unknown as { stopForTest: () => void }).stopForTest();
}

function eligible(site: string): EligibleHost {
	return {
		site_id: site,
		host_name: `${site}.local`,
		sync_url: null,
		online_at: new Date().toISOString(),
		modified_at: new Date().toISOString(),
	};
}

function request(
	caller: Host,
	hosts: EligibleHost[],
	options: {
		firstTokenTimeoutMs: number;
		aborted$?: Subject<void>;
		restartWaitMs?: number;
		text?: () => string;
	},
	ref?: RelayMetadataRef,
) {
	return createRelayStream$(
		{ db: caller.db, eventBus: caller.bus, siteId: caller.site, logger },
		{
			model: "test-model",
			segments: [{ kind: "inline", message: { role: "user", content: "hello" } }],
			nowMs: Date.now(),
		} as never,
		hosts,
		options.aborted$ ?? NEVER,
		ref,
		{
			pollIntervalMs: 10,
			firstTokenTimeoutMs: options.firstTokenTimeoutMs,
			lateTraceDrainMs: 0,
			hostRestartRetryMs: 50,
			hostRestartWaitMs: options.restartWaitMs ?? 5_000,
			...(options.text && {
				refreshPayload: async () =>
					({
						model: "test-model",
						segments: [
							{ kind: "inline", message: { role: "user", content: options.text?.() ?? "" } },
						],
						nowMs: Date.now(),
					}) as never,
			}),
		},
	);
}

function textOf(chunks: StreamChunk[]): string {
	return chunks.map((chunk) => (chunk.type === "text" ? chunk.content : "")).join("");
}

describe("relay to a draining host (#1075)", () => {
	it("waits for the only serving host to restart when its drain outlasts the first-token timeout", async () => {
		const caller = makeHost(CALLER);
		const executor = makeHost("exec-site");
		link(caller, executor, WAITING_VERSION);
		const backend = new TextBackend();
		const router = new ModelRouter(new Map([["test-model", backend]]), "test-model");
		const draining = startProcessor(executor, router);
		draining.pauseRemoteClaims();

		const result = lastValueFrom(
			request(caller, [eligible(executor.site)], { firstTokenTimeoutMs: 300 }).pipe(toArray()),
		);
		// The drain runs well past the caller's first-token timeout, then the
		// daemon restarts.
		await Bun.sleep(700);
		stopProcessor(draining);
		startProcessor(executor, router);

		expect(textOf(await result)).toBe("hi");
		expect(backend.calls).toBe(1);
	});

	it("moves to another host at once and leaves the draining host's routes healthy", async () => {
		const caller = makeHost(CALLER);
		const drainingHost = makeHost("exec-a");
		const healthyHost = makeHost("exec-b");
		link(caller, drainingHost, WAITING_VERSION);
		link(caller, healthyHost, WAITING_VERSION);
		const drainingBackend = new TextBackend();
		const healthyBackend = new TextBackend();
		startProcessor(
			drainingHost,
			new ModelRouter(new Map([["test-model", drainingBackend]]), "test-model"),
		).pauseRemoteClaims();
		startProcessor(
			healthyHost,
			new ModelRouter(new Map([["test-model", healthyBackend]]), "test-model"),
		);

		const ref: RelayMetadataRef = {};
		const started = Date.now();
		const chunks = await lastValueFrom(
			request(
				caller,
				[eligible(drainingHost.site), eligible(healthyHost.site)],
				{ firstTokenTimeoutMs: 3_000 },
				ref,
			).pipe(toArray()),
		);

		expect(textOf(chunks)).toBe("hi");
		expect(Date.now() - started).toBeLessThan(1_500);
		expect(ref.hostName).toBe("exec-b.local");
		const recorded: string[] = [];
		recordRemoteRouteOutcomes(
			{ recordRouteFailure: (key: string) => recorded.push(key) },
			ref.failedAttempts ?? [],
		);
		expect(recorded).toEqual([]);
		// The refused request is answered, not held for the restarted daemon.
		await Bun.sleep(100);
		const held = drainingHost.db
			.query(
				"SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'inference' AND claim_state = 'pending'",
			)
			.get() as { n: number };
		expect(held.n).toBe(0);
		expect(drainingBackend.calls).toBe(0);
	});

	it("still holds a request from a caller too old to wait for the restart", async () => {
		const caller = makeHost(CALLER);
		const executor = makeHost("exec-site");
		link(caller, executor, PRE_WAIT_VERSION);
		const backend = new TextBackend();
		startProcessor(
			executor,
			new ModelRouter(new Map([["test-model", backend]]), "test-model"),
		).pauseRemoteClaims();
		const sub = request(caller, [eligible(executor.site)], {
			firstTokenTimeoutMs: 5_000,
		}).subscribe({
			error: () => {},
		});
		cleanups.push(() => sub.unsubscribe());
		await Bun.sleep(300);
		const row = executor.db
			.query("SELECT claim_state FROM durable_work WHERE kind = 'inference'")
			.get() as { claim_state: string } | null;
		expect(row?.claim_state).toBe("pending");
		const responses = executor.db
			.query("SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'error'")
			.get() as { n: number };
		expect(responses.n).toBe(0);
		expect(backend.calls).toBe(0);
	});

	it("waits when both routes are on the same draining host", async () => {
		const caller = makeHost(CALLER);
		const executor = makeHost("exec-site");
		link(caller, executor, WAITING_VERSION);
		const backend = new TextBackend();
		const router = new ModelRouter(new Map([["test-model", backend]]), "test-model");
		const draining = startProcessor(executor, router);
		draining.pauseRemoteClaims();
		const ref: RelayMetadataRef = {};

		const result = lastValueFrom(
			request(
				caller,
				[
					{ ...eligible(executor.site), routeId: undefined },
					{ ...eligible(executor.site), routeId: undefined },
				] as EligibleHost[],
				{ firstTokenTimeoutMs: 300 },
				ref,
			).pipe(toArray()),
		);
		await Bun.sleep(700);
		stopProcessor(draining);
		startProcessor(executor, router);

		expect(textOf(await result)).toBe("hi");
		expect(backend.calls).toBe(1);
		const recorded: string[] = [];
		recordRemoteRouteOutcomes(
			{ recordRouteFailure: (key: string) => recorded.push(key) },
			ref.failedAttempts ?? [],
		);
		expect(recorded).toEqual([]);
	});

	it("stops sending text that was redacted during the restart wait", async () => {
		const caller = makeHost(CALLER);
		const executor = makeHost("exec-site");
		link(caller, executor, WAITING_VERSION);
		const backend = new TextBackend();
		const router = new ModelRouter(new Map([["test-model", backend]]), "test-model");
		const draining = startProcessor(executor, router);
		draining.pauseRemoteClaims();
		let text = "SECRET-TEXT";

		const result = lastValueFrom(
			request(caller, [eligible(executor.site)], {
				firstTokenTimeoutMs: 3_000,
				text: () => text,
			}).pipe(toArray()),
		);
		await Bun.sleep(200);
		text = "[redacted]";
		await Bun.sleep(300);
		stopProcessor(draining);
		startProcessor(executor, router);

		expect(textOf(await result)).toBe("hi");
		const sent = (
			caller.db
				.query("SELECT payload FROM durable_work WHERE kind = 'inference' ORDER BY rowid")
				.all() as Array<{ payload: string }>
		).map((row) => row.payload);
		expect(sent[0]).toContain("SECRET-TEXT");
		expect(sent.at(-1)).toContain("[redacted]");
		expect(sent.at(-1)).not.toContain("SECRET-TEXT");
	});

	it("counts every attempted route as used up once the restart wait runs out", async () => {
		const caller = makeHost(CALLER);
		const executor = makeHost("exec-site");
		link(caller, executor, WAITING_VERSION);
		const backend = new TextBackend();
		startProcessor(
			executor,
			new ModelRouter(new Map([["test-model", backend]]), "test-model"),
		).pauseRemoteClaims();
		const hosts = ["exec-site:p:a", "exec-site:p:b"].map((routeId) => ({
			...eligible(executor.site),
			routeId,
		})) as EligibleHost[];

		const error = await lastValueFrom(
			request(caller, hosts, { firstTokenTimeoutMs: 3_000, restartWaitMs: 200 }).pipe(toArray()),
		).then(
			() => null,
			(err: unknown) => err,
		);
		expect(String(error)).toContain("executor shutting down");
		// Nothing is left to try, so the caller cannot start another wait.
		expect(new Set(consumedRelayRouteKeys(error, hosts))).toEqual(
			new Set(["exec-site:p:a", "exec-site:p:b"]),
		);
		expect(backend.calls).toBe(0);
	});

	it("ends the restart wait at once when the caller aborts", async () => {
		const caller = makeHost(CALLER);
		const executor = makeHost("exec-site");
		link(caller, executor, WAITING_VERSION);
		const backend = new TextBackend();
		startProcessor(
			executor,
			new ModelRouter(new Map([["test-model", backend]]), "test-model"),
		).pauseRemoteClaims();
		const aborted$ = new Subject<void>();
		let finished = false;
		const sub = request(caller, [eligible(executor.site)], {
			firstTokenTimeoutMs: 300,
			aborted$,
		}).subscribe({ complete: () => (finished = true), error: () => (finished = true) });
		cleanups.push(() => sub.unsubscribe());
		await Bun.sleep(400);
		aborted$.next();
		expect(finished).toBe(true);
		const before = (
			caller.db.query("SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'inference'").get() as {
				n: number;
			}
		).n;
		await Bun.sleep(300);
		const after = (
			caller.db.query("SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'inference'").get() as {
				n: number;
			}
		).n;
		expect(after).toBe(before);
		expect(backend.calls).toBe(0);
	});

	it("runs a request held for an older caller once the host is back", async () => {
		const caller = makeHost(CALLER);
		const executor = makeHost("exec-site");
		link(caller, executor, PRE_WAIT_VERSION);
		const backend = new TextBackend();
		const router = new ModelRouter(new Map([["test-model", backend]]), "test-model");
		const draining = startProcessor(executor, router);
		draining.pauseRemoteClaims();
		const result = lastValueFrom(
			request(caller, [eligible(executor.site)], { firstTokenTimeoutMs: 5_000 }).pipe(toArray()),
		);
		await Bun.sleep(300);
		expect(backend.calls).toBe(0);
		stopProcessor(draining);
		startProcessor(executor, router);

		expect(textOf(await result)).toBe("hi");
		expect(backend.calls).toBe(1);
	});

	it("refuses each of several pending requests once and serves them all after the restart", async () => {
		const caller = makeHost(CALLER);
		const executor = makeHost("exec-site");
		link(caller, executor, WAITING_VERSION);
		const backend = new TextBackend();
		const router = new ModelRouter(new Map([["test-model", backend]]), "test-model");
		const draining = startProcessor(executor, router);
		draining.pauseRemoteClaims();
		const results = Promise.all(
			[0, 1, 2].map(() =>
				lastValueFrom(
					request(caller, [eligible(executor.site)], { firstTokenTimeoutMs: 3_000 }).pipe(
						toArray(),
					),
				),
			),
		);
		await Bun.sleep(400);
		const refusals = executor.db
			.query(
				"SELECT stream_id, COUNT(*) AS n FROM durable_work WHERE kind = 'error' GROUP BY stream_id",
			)
			.all() as Array<{ stream_id: string; n: number }>;
		expect(refusals.length).toBeGreaterThanOrEqual(3);
		expect(refusals.every((row) => row.n === 1)).toBe(true);
		stopProcessor(draining);
		startProcessor(executor, router);

		expect((await results).map(textOf)).toEqual(["hi", "hi", "hi"]);
		expect(backend.calls).toBe(3);
	});

	it("still counts a model the host does not have against the route", async () => {
		const caller = makeHost(CALLER);
		const executor = makeHost("exec-site");
		link(caller, executor, WAITING_VERSION);
		startProcessor(
			executor,
			new ModelRouter(new Map([["other-model", new TextBackend()]]), "other-model"),
		);
		const ref: RelayMetadataRef = {};
		const error = await lastValueFrom(
			request(caller, [eligible(executor.site)], { firstTokenTimeoutMs: 3_000 }, ref).pipe(
				toArray(),
			),
		).then(
			() => null,
			(err: unknown) => err,
		);
		expect(String(error)).toContain("Model not available");
		const recorded: string[] = [];
		recordRemoteRouteOutcomes(
			{ recordRouteFailure: (key: string) => recorded.push(key) },
			ref.failedAttempts ?? [],
		);
		expect(recorded).toHaveLength(1);
	});

	it("keeps a cancel that landed while draining after the restart", async () => {
		const caller = makeHost(CALLER);
		const executor = makeHost("exec-site");
		link(caller, executor, PRE_WAIT_VERSION);
		const backend = new TextBackend();
		const router = new ModelRouter(new Map([["test-model", backend]]), "test-model");
		const draining = startProcessor(executor, router);
		draining.pauseRemoteClaims();
		const aborted$ = new Subject<void>();
		const sub = request(caller, [eligible(executor.site)], {
			firstTokenTimeoutMs: 5_000,
			aborted$,
		}).subscribe({ error: () => {} });
		cleanups.push(() => sub.unsubscribe());
		await Bun.sleep(200);
		aborted$.next();
		await Bun.sleep(200);
		stopProcessor(draining);
		startProcessor(executor, router);
		await Bun.sleep(300);
		expect(backend.calls).toBe(0);
	});
});

/** A namespace placeholder whose model list has not loaded yet. */
function loadingRouter(): { router: ModelRouter; load: (backend: TextBackend) => void } {
	let settled = false;
	const placeholder = new TextBackend();
	placeholder.readiness = {
		isReady: () => settled,
		isSettled: () => settled,
		start: () => {},
		dispose: () => {},
	};
	const router = new ModelRouter(new Map([["ns", placeholder as LLMBackend]]), "ns");
	return {
		router,
		load: (backend) => {
			router.addDynamicBackend("test-model", backend, backend.capabilities());
			settled = true;
		},
	};
}

describe("relay to a host whose model list is still loading (#1075)", () => {
	it("serves the request once the model list loads instead of answering 'not available'", async () => {
		const caller = makeHost(CALLER);
		const executor = makeHost("exec-site");
		link(caller, executor, WAITING_VERSION);
		const { router, load } = loadingRouter();
		startProcessor(executor, router);
		const backend = new TextBackend();

		const result = lastValueFrom(
			request(caller, [eligible(executor.site)], { firstTokenTimeoutMs: 3_000 }).pipe(toArray()),
		);
		await Bun.sleep(300);
		load(backend);

		expect(textOf(await result)).toBe("hi");
		expect(backend.calls).toBe(1);
	});

	it("hands the request to the next daemon when it stops while the list loads", async () => {
		const caller = makeHost(CALLER);
		const executor = makeHost("exec-site");
		link(caller, executor, WAITING_VERSION);
		const loading = startProcessor(executor, loadingRouter().router);
		const backend = new TextBackend();

		const result = lastValueFrom(
			request(caller, [eligible(executor.site)], { firstTokenTimeoutMs: 3_000 }).pipe(toArray()),
		);
		await Bun.sleep(250);
		stopProcessor(loading);
		await Bun.sleep(200);
		startProcessor(executor, new ModelRouter(new Map([["test-model", backend]]), "test-model"));

		expect(textOf(await result)).toBe("hi");
		expect(backend.calls).toBe(1);
	});

	it("does not run the model for a caller that gave up while the list loaded", async () => {
		const caller = makeHost(CALLER);
		const executor = makeHost("exec-site");
		link(caller, executor, WAITING_VERSION);
		const { router, load } = loadingRouter();
		startProcessor(executor, router);
		const backend = new TextBackend();
		const aborted$ = new Subject<void>();

		const sub = request(caller, [eligible(executor.site)], {
			firstTokenTimeoutMs: 3_000,
			aborted$,
		}).subscribe({ error: () => {} });
		cleanups.push(() => sub.unsubscribe());
		await Bun.sleep(150);
		aborted$.next();
		await Bun.sleep(150);
		load(backend);
		await Bun.sleep(500);

		expect(backend.calls).toBe(0);
	});
});
