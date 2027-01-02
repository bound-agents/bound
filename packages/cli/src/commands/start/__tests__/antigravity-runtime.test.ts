/**
 * The host's Antigravity runtime (2026-12-29-antigravity-external-turns.md
 * R-ET41, R-ET57, R-ET59, R-ET67, R-ET134, R-ET143). Live hosts stay
 * unchanged: no configuration can name an `antigravity` backend yet.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgyGuestExecutor } from "@bound/agent";
import {
	applyMetricsSchema,
	applySchema,
	insertRow,
	setChangelogEventBus,
	updateRow,
} from "@bound/core";
import type { UnkernelExecResult, UnkernelExecutorOptions } from "@bound/sandbox";
import { createLogger, TypedEventEmitter } from "@bound/shared";
import {
	type AntigravityRuntime,
	type AntigravityRuntimeDeps,
	createAntigravityRuntime,
	createBridgeFront,
	isAntigravityCandidate,
} from "../antigravity-runtime";

const SITE = "site-a";
const KEY = { keyId: `vk_${"a".repeat(32)}`, key: new Uint8Array(randomBytes(32)) };
const ok = (stdout = ""): UnkernelExecResult => ({
	stdout,
	stderr: "",
	exitCode: 0,
	timedOut: false,
	aborted: false,
});

let runtimes: AntigravityRuntime[] = [];
const cleanups: Array<() => void> = [];
afterEach(async () => {
	for (const rt of runtimes) await rt.stop();
	runtimes = [];
	for (const c of cleanups.splice(0)) c();
});

const tempDir = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "agy-runtime-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
};

const settle = () => new Promise((r) => setTimeout(r, 20));

/** A `provider:antigravity:login` row tombstoned by a peer's sign-out. */
function tombstoneLogin(db: Database): void {
	const now = new Date().toISOString();
	db.run(
		`INSERT INTO credentials (id, kind, scope_type, scope_id, ciphertext, nonce, key_id, updated_by, created_at, modified_at, deleted)
		 VALUES ('provider:antigravity:login', 'secret', 'provider', 'antigravity', 'c', 'n', 'k', 'peer', ?, ?, 1)`,
		[now, now],
	);
}

function setup(
	backends: Array<{ id: string; provider: string }> = [],
	opts: {
		dataDiskPath?: string;
		beforeCreate?: (db: Database) => void;
		/** Awaited before each guest command runs. */
		beforeExec?: (command: string) => Promise<void>;
	} = {},
) {
	const db = new Database(":memory:");
	applySchema(db);
	opts.beforeCreate?.(db);
	const executor = {
		created: 0,
		disposed: 0,
		execs: [] as string[],
		/** Guest commands run after a dispose: each would boot a fresh VM. */
		execsAfterDispose: [] as string[],
		options: null as UnkernelExecutorOptions | null,
	};
	const createExecutor = (options: UnkernelExecutorOptions): AgyGuestExecutor => {
		executor.created++;
		executor.options = options;
		return {
			network: options.network ?? "deny",
			bootCount: 1,
			warm: true,
			setNetwork: async () => {},
			exec: async (command) => {
				await opts.beforeExec?.(command);
				if (executor.disposed > 0) executor.execsAfterDispose.push(command);
				executor.execs.push(command);
				return ok();
			},
			spawn: async () => {
				throw new Error("not in this test");
			},
			syncWorkspace: async () => {},
			dispose: async () => {
				executor.disposed++;
			},
		};
	};
	const relay = { provider: undefined as unknown };
	const elections: {
		candidate: () => boolean;
		reconciled: boolean[];
		stopped: boolean;
	}[] = [];
	const config = { backends };
	const bus = new TypedEventEmitter();
	const deps: AntigravityRuntimeDeps = {
		appContext: {
			db,
			siteId: SITE,
			eventBus: bus,
			logger: createLogger("@bound/cli", "test"),
		},
		getModelBackends: () => config,
		vaultKeyRing: {
			getKey: (id) => (id === KEY.keyId ? KEY.key : null),
			activeSealingKey: () => KEY,
		},
		relayProcessor: {
			setExternalTurnProvider: (p) => {
				relay.provider = p;
			},
		},
		guestOptions: {
			clusterFs: {} as never,
			distro: { kind: "builtin" },
			bmsBashNetwork: () => "deny",
			dataDiskPath: opts.dataDiskPath ?? join(tempDir(), "antigravity.kwdata"),
		},
		createExecutor,
		verifyBinary: async () => ({ available: true }),
		createElection: (_service, config_, options) => {
			const e = { candidate: options.isCandidate, reconciled: [] as boolean[], stopped: false };
			elections.push(e);
			return {
				start: async () => {},
				stop: () => {
					e.stopped = true;
				},
				isLeader: () => false,
				failoverThresholdMs: config_.failover_threshold_ms,
				reconcileCandidacy: async () => {
					e.reconciled.push(options.isCandidate());
				},
			};
		},
	};
	const rt = createAntigravityRuntime(deps);
	runtimes.push(rt);
	return { db, rt, relay, executor, elections, config, bus };
}

describe("isAntigravityCandidate (R-ET57)", () => {
	it("is false for every backend today's schema accepts, true for an `antigravity` one", () => {
		expect(isAntigravityCandidate({ backends: [] })).toBe(false);
		expect(isAntigravityCandidate({ backends: [{ provider: "anthropic" }] as never })).toBe(false);
		expect(isAntigravityCandidate({ backends: [{ provider: "antigravity" }] as never })).toBe(true);
	});
});

describe("createAntigravityRuntime", () => {
	it("on a non-candidate host boots no guest, still serves sign-in, and stops cleanly", async () => {
		const s = setup();
		await s.rt.start();
		expect(s.executor.created).toBe(0);
		expect(s.elections.map((e) => e.candidate())).toEqual([false]);
		expect(s.rt.oauthDeps.siteId).toBe(SITE);
		expect(s.rt.oauthDeps.isSignedIn()).toBe(false);
		expect(s.relay.provider).not.toBeNull();
		expect(s.relay.provider).toBeDefined();

		await s.rt.stop();
		expect(s.relay.provider).toBeNull();
		expect(s.elections[0]?.stopped).toBe(true);
		expect(s.executor.created).toBe(0);
		expect(s.executor.disposed).toBe(0);
	});

	it("hands the relay a provider over the wake handler, which serves stops and steering", async () => {
		const s = setup();
		await s.rt.start();
		const provider = s.relay.provider as NonNullable<
			Parameters<AntigravityRuntimeDeps["relayProcessor"]["setExternalTurnProvider"]>[0]
		>;
		expect(await provider.stop({ wakeId: "w1", turnId: "t1" })).toBe(false);
		expect(await provider.steer?.("thread-1", { messageId: "m1", text: "hi", model: "m" })).toEqual(
			{
				accepted: false,
				reason: "not-running",
			},
		);
		// No running model known: refused, so the relay holds it for the turn.
		expect(await provider.steer?.("thread-1", { messageId: "m1", text: "hi" })).toEqual({
			accepted: false,
			reason: "model-unknown",
		});
		expect(s.rt.wakeHandler.activeCount()).toBe(0);
	});

	it("reads candidacy from the live config and reconciles it after a reload (R-ET59)", async () => {
		const s = setup();
		await s.rt.start();
		expect(s.rt.isCandidate()).toBe(false);
		s.config.backends.push({ id: "agy", provider: "antigravity" });
		expect(s.rt.isCandidate()).toBe(true);
		await s.rt.reconcileCandidacy();
		expect(s.elections[0]?.reconciled).toEqual([true]);
		expect(s.executor.created).toBe(0);
	});

	it("creates the guest once, at the first command that needs it, and disposes it at stop", async () => {
		const s = setup();
		await s.rt.start();
		await s.rt.oauthDeps.signOut();
		expect(s.executor.created).toBe(1);
		expect(s.executor.execs.length).toBeGreaterThan(0);
		await s.rt.oauthDeps.signOut();
		expect(s.executor.created).toBe(1);
		expect(s.executor.options?.dataDisk?.path).toEndWith("antigravity.kwdata");
		await s.rt.stop();
		expect(s.executor.disposed).toBe(1);
	});

	it("routes the guest's bound:80 to one loopback front that refuses an unknown token (R-ET134)", async () => {
		const s = setup();
		await s.rt.start();
		await s.rt.oauthDeps.signOut();
		const routes = s.executor.options?.internalRoutes?.() ?? [];
		expect(routes).toHaveLength(1);
		const route = routes[0];
		expect(route?.host).toBe("bound");
		expect(route?.port).toBe(80);
		expect(route?.target.host).toBe("127.0.0.1");
		const res = await fetch(`http://127.0.0.1:${route?.target.port}/mcp`, {
			headers: { authorization: "Bearer nope" },
		});
		expect(res.status).toBe(401);
		expect(s.executor.options?.internalRoutes?.()).toEqual(routes);
	});

	it("boots no guest for a tombstone at start when no guest or data disk ever existed here", async () => {
		const s = setup([], { beforeCreate: tombstoneLogin });
		await s.rt.start();
		await settle();
		expect(s.executor.created).toBe(0);
		// A later credentials write does not retry it either.
		s.db.run("UPDATE credentials SET modified_at = ? WHERE id = 'provider:antigravity:login'", [
			new Date().toISOString(),
		]);
		await settle();
		expect(s.executor.created).toBe(0);
	});

	it("sweeps for a tombstone at start when the data disk exists on this host", async () => {
		const disk = join(tempDir(), "antigravity.kwdata");
		writeFileSync(disk, "");
		const s = setup([], { dataDiskPath: disk, beforeCreate: tombstoneLogin });
		await s.rt.start();
		await settle();
		expect(s.executor.created).toBe(1);
		expect(s.executor.execs.length).toBeGreaterThan(0);
	});

	describe("erasures (R-ET112)", () => {
		const NOW = "2027-01-02T00:00:00.000Z";
		/** A session turn on this host and a redaction of its thread's message, announced on the bus. */
		function redact(s: ReturnType<typeof setup>): void {
			setChangelogEventBus(s.bus);
			cleanups.push(() => setChangelogEventBus(null));
			applyMetricsSchema(s.db);
			insertRow(
				s.db,
				"messages",
				{
					id: "m-1",
					thread_id: "t-1",
					role: "user",
					content: "hello",
					created_at: NOW,
					modified_at: NOW,
					host_origin: SITE,
					deleted: 0,
				} as never,
				SITE,
			);
			s.db.run(
				"INSERT INTO turns (id, thread_id, model_id, tokens_in, tokens_out, created_at, host_origin, session_id, deleted) VALUES ('turn-1', 't-1', 'm', 0, 0, ?, ?, 's-1', 0)",
				[NOW, SITE],
			);
			updateRow(s.db, "messages", "m-1", { content: "[redacted]" } as never, SITE);
		}

		it("boots no guest for an erasure when no guest or data disk ever existed here", async () => {
			const s = setup();
			await s.rt.start();
			redact(s);
			await settle();
			expect(s.executor.created).toBe(0);
		});

		it("starts the guest and lists the thread's ledgers when the data disk exists", async () => {
			const disk = join(tempDir(), "antigravity.kwdata");
			writeFileSync(disk, "");
			const s = setup([], { dataDiskPath: disk });
			await s.rt.start();
			redact(s);
			await settle();
			expect(s.executor.created).toBe(1);
			expect(s.executor.execs.some((c) => c.includes("/t-1/ledgers"))).toBe(true);
		});

		it("stops listening at stop", async () => {
			const disk = join(tempDir(), "antigravity.kwdata");
			writeFileSync(disk, "");
			const s = setup([], { dataDiskPath: disk });
			await s.rt.start();
			await s.rt.stop();
			redact(s);
			await settle();
			expect(s.executor.created).toBe(0);
		});

		it("a stop during an erasure runs no guest command after the guest is disposed", async () => {
			const disk = join(tempDir(), "antigravity.kwdata");
			writeFileSync(disk, "");
			let release = () => {};
			const gate = new Promise<void>((r) => (release = r));
			let reached = false;
			const s = setup([], {
				dataDiskPath: disk,
				beforeExec: async () => {
					reached = true;
					await gate;
				},
			});
			await s.rt.start();
			redact(s);
			await settle();
			// The erasure is starting the guest, its first command held.
			expect(reached).toBe(true);
			const stopping = s.rt.stop();
			await settle();
			release();
			await stopping;
			await settle();
			expect(s.executor.disposed).toBe(1);
			expect(s.executor.created).toBe(1);
			expect(s.executor.execsAfterDispose).toEqual([]);
			expect(s.executor.execs.some((c) => c.includes("/t-1/ledgers"))).toBe(false);
		});
	});
});

describe("createBridgeFront (R-ET134)", () => {
	it("forwards a request with a registered token to its bridge, with the bridge's own host", async () => {
		const seen: Array<{ path: string; auth: string | null; host: string | null; body: string }> =
			[];
		const upstream = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: async (req) => {
				seen.push({
					path: new URL(req.url).pathname + new URL(req.url).search,
					auth: req.headers.get("authorization"),
					host: req.headers.get("host"),
					body: await req.text(),
				});
				return new Response("bridged", { status: 200 });
			},
		});
		const front = createBridgeFront();
		cleanups.push(() => front.stop());
		try {
			const unregister = front.register("tok", upstream.port as number);
			const res = await fetch(`http://127.0.0.1:${front.port()}/mcp?x=1`, {
				method: "POST",
				headers: { authorization: "Bearer tok", connection: "keep-alive" },
				body: "{}",
			});
			expect(res.status).toBe(200);
			expect(await res.text()).toBe("bridged");
			expect(seen).toEqual([
				{ path: "/mcp?x=1", auth: "Bearer tok", host: `127.0.0.1:${upstream.port}`, body: "{}" },
			]);

			// The bridge closed while its token is still registered: 502, not a throw.
			upstream.stop(true);
			const gone = await fetch(`http://127.0.0.1:${front.port()}/mcp`, {
				headers: { authorization: "Bearer tok" },
			});
			expect(gone.status).toBe(502);
			expect(await gone.text()).toBe("bridge unavailable");

			unregister();
			const after = await fetch(`http://127.0.0.1:${front.port()}/mcp`, {
				headers: { authorization: "Bearer tok" },
			});
			expect(after.status).toBe(401);
		} finally {
			upstream.stop(true);
		}
	});
});
