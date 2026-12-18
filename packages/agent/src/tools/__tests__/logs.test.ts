import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema } from "@bound/core";
import { resolveToolAnnotations, shouldRetryRelayCall } from "@bound/loop";
import type { Logger, RelayKind, TypedEventEmitter } from "@bound/shared";
import { errorPayloadSchema } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { z } from "zod";
import type { MCPClient } from "../../mcp-client.js";
import { awaitPlatformRequestResponse } from "../../relay-await-helpers.js";
import { RelayProcessor } from "../../relay-processor.js";
import { routeRelayRequest } from "../../relay-router.js";
import type { ToolContext } from "../../types.js";
import { createAgentTools } from "../index.js";
import { createLogsTool } from "../logs.js";

const LOCAL = "site-a";
const PEER = "site-b";
const T0 = Date.parse("2026-12-15T07:00:00.000Z");
const logger: Logger = {
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {},
	isLevelEnabled: () => false,
};
const eventBus = (): TypedEventEmitter => new (require("@bound/shared").TypedEventEmitter)();

let db: Database;
let localDir: string;
let peerDir: string;

function addHost(siteId: string, name: string, version = "0"): void {
	const now = new Date().toISOString();
	db.run(
		`INSERT OR REPLACE INTO hosts (site_id, host_name, version, online_at, modified_at, work_spool_capable, deleted)
		 VALUES (?, ?, ?, ?, ?, 1, 0)`,
		[siteId, name, version, now, now],
	);
}

function ctx(extra: Partial<ToolContext> = {}): ToolContext {
	return {
		db,
		siteId: LOCAL,
		eventBus: eventBus(),
		logger,
		topologyRole: "hub",
		logDir: localDir,
		...extra,
	};
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	addHost(LOCAL, "mac");
	addHost(PEER, "winbox");
	localDir = mkdtempSync(join(tmpdir(), "bound-logs-a-"));
	peerDir = mkdtempSync(join(tmpdir(), "bound-logs-b-"));
	writeFileSync(
		join(localDir, "bound.log"),
		`${JSON.stringify({ time: T0, msg: "local stream 22026b6b" })}\n`,
	);
	writeFileSync(
		join(peerDir, "bound.log.1"),
		`${JSON.stringify({ time: T0, msg: "peer relay timeout 22026b6b" })}\n`,
	);
	writeFileSync(
		join(peerDir, "bound.log"),
		`${JSON.stringify({ time: T0 + 5, msg: "peer stream_end 22026b6b" })}\n`,
	);
});

afterEach(() => {
	db.close();
	cleanupTmpDirSync(localDir);
	cleanupTmpDirSync(peerDir);
});

describe("logs tool", () => {
	it.each([{ pattern: "x" }, { pattern: "x", host: PEER }])(
		"declares registered local and peer searches retry-safe (%j)",
		(args) => {
			const registry = new Map(
				createAgentTools(ctx()).map((tool) => [tool.toolDefinition.function.name, tool]),
			);
			const annotations = resolveToolAnnotations(registry, "logs", args);
			expect(annotations).toEqual({ readOnly: true, idempotent: true });
			const retry = {
				waitResult: { content: "transient failure", retriable: true },
				attempt: 0,
				maxAttempts: 2,
				aborted: false,
			};
			expect(shouldRetryRelayCall({ ...retry, annotations })).toBe(true);
			expect(shouldRetryRelayCall({ ...retry, annotations, attempt: 2 })).toBe(false);
			// Read-only alone was already sufficient for this policy.
			expect(shouldRetryRelayCall({ ...retry, annotations: { readOnly: true } })).toBe(true);
		},
	);

	it("searches this host's own log dir in-process by default", async () => {
		const out = await createLogsTool(ctx()).execute({ pattern: "22026b6b" });
		expect(out).toContain("host: mac (site-a)");
		expect(out).toContain(`${new Date(T0).toISOString()} bound.log:1`);
		expect(out).toContain("local stream 22026b6b");
		expect(out).not.toContain("peer");
		// No durable_work row: the local target never touches the relay.
		expect((db.query("SELECT COUNT(*) AS n FROM durable_work").get() as { n: number }).n).toBe(0);
	});

	it("relays to a peer by host name and returns the peer's current and rotated matches", async () => {
		const peer = new RelayProcessor(
			db,
			PEER,
			new Map<string, MCPClient>(),
			null,
			logger,
			eventBus(),
		);
		peer.setLogDir(peerDir);
		const handle = peer.start(10);
		try {
			const out = await createLogsTool(ctx({ logSearchTimeoutMs: 5_000 })).execute({
				pattern: "22026b6b",
				host: "winbox",
			});
			expect(out).toContain("host: winbox (site-b)");
			expect(out).toContain("bound.log.1:1");
			expect(out).toContain("peer relay timeout 22026b6b");
			expect(out).toContain(`${new Date(T0 + 5).toISOString()} bound.log:1`);
			expect(out).not.toContain("local stream");
			expect(out).toContain("matches: 2 total, 2 shown");
		} finally {
			handle.stop();
		}
		const request = db
			.query("SELECT target_site_id, source_site FROM durable_work WHERE kind = 'log_search'")
			.get() as { target_site_id: string; source_site: string } | null;
		// The request row is consumed by the peer; if it remains, it was addressed to the peer.
		if (request) expect(request).toEqual({ target_site_id: PEER, source_site: LOCAL });
	});

	it("searches only allowlisted service events and excludes untimed events with time bounds", async () => {
		writeFileSync(
			join(localDir, "service.log"),
			[
				"[supervise] supervisor started (pid 42, commit abc1234, capabilities env-reread,reexec)",
				`[${new Date(T0).toISOString()}] [bound-service] spawned supervisor pid 42`,
				"[supervise] daemon started (pid 43)",
				"child stderr: Authorization: Bearer test-secret",
				JSON.stringify({
					time: T0,
					msg: "[supervise] daemon started (pid 99)",
					token: "json-secret",
				}),
				"[supervise] failed to spawn /bin/bound: spawn-secret",
				"[supervise] supervisor started (pid 42, commit abc1234, capabilities invalid-secret)",
				"[supervise] daemon started (pid 99999999999999)",
				"[supervise] daemon started (pid 99) trailing-secret",
				"[2026-02-31T07:00:00.000Z] [bound-service] spawned supervisor pid 99",
				"[supervise] daemon exited with SIGsecret",
				"[supervise] daemon exited with SIGTERM",
			].join("\n"),
		);
		const logs = createLogsTool(ctx({ serviceLogDir: localDir }));
		const broad = await logs.execute({ source: "supervisor", pattern: ".", regex: true });
		expect(broad).toContain("matches: 5 total, 5 shown");
		expect(broad).toContain("- service.log:1 [supervise] supervisor started");
		expect(broad).toContain("- service.log:6 [supervise] failed to spawn daemon");
		expect(broad).toContain("- service.log:12 [supervise] daemon exited with SIGTERM");
		expect(broad).not.toContain("secret");
		expect(broad).not.toContain("bound.log");
		const omitted = await logs.execute({
			source: "supervisor",
			pattern: ".",
			regex: true,
			max_lines: 1,
		});
		expect(omitted).toContain("matches: 5 total, 1 shown, 4 older omitted");
		const filtered = await logs.execute({ source: "supervisor", pattern: "secret" });
		expect(filtered).toContain("matches: 0 total, 0 shown");
		const window = await logs.execute({
			source: "supervisor",
			pattern: "supervisor",
			since: new Date(T0).toISOString(),
		});
		expect(window).toContain("matches: 1 total, 1 shown");
		expect(window).toContain(`${new Date(T0).toISOString()} service.log:2`);
	});

	it("resolves the supervisor source on the peer and names a missing file", async () => {
		const peer = new RelayProcessor(db, PEER, new Map(), null, logger, eventBus());
		peer.setServiceLogDir(peerDir);
		const handle = peer.start(10);
		try {
			const logs = createLogsTool(ctx({ serviceLogDir: localDir, logSearchTimeoutMs: 5000 }));
			const request = { source: "supervisor", host: PEER, pattern: ".", regex: true };
			expect(await logs.execute(request)).toContain(`not found: ${join(peerDir, "service.log")}`);
			writeFileSync(join(localDir, "service.log"), "[supervise] daemon started (pid 42)\n");
			writeFileSync(
				join(peerDir, "service.log"),
				[
					"[supervise] daemon started (pid 43)",
					"child stdout: relay-secret-token",
					"[supervise] daemon exited with code 1; re-executing relay-secret-argv",
				].join("\n"),
			);
			const out = await logs.execute(request);
			expect(out).toContain("- service.log:1 [supervise] daemon started (pid 43)");
			expect(out).toContain("matches: 1 total, 1 shown");
			expect(out).not.toContain("pid 42");
			expect(out).not.toContain("relay-secret");
			const payloads = db.query("SELECT payload FROM durable_work WHERE kind = 'result'").all();
			const requests = db.query("SELECT payload FROM durable_work WHERE kind = 'log_search'").all();
			expect(JSON.stringify(requests)).toContain("supervisor_events");
			const persisted = JSON.stringify(payloads);
			expect(persisted).toContain("daemon started (pid 43)");
			expect(persisted).not.toContain("relay-secret");
		} finally {
			handle.stop();
		}
	});

	it("notes truncation when matches exceed max_lines", async () => {
		writeFileSync(
			join(localDir, "bound.log"),
			Array.from({ length: 5 }, (_, i) => JSON.stringify({ time: T0 + i, msg: `hit ${i}` })).join(
				"\n",
			),
		);
		const out = await createLogsTool(ctx()).execute({ pattern: "hit", max_lines: 2 });
		expect(out).toContain("matches: 5 total, 2 shown, 3 older omitted (truncated: max_lines)");
		expect(out).toContain("[truncated: 3 older matches omitted");
		expect(out).toContain("hit 4");
		expect(out).not.toContain("hit 2");
	});

	it("rejects an unknown host and lists the known ones", async () => {
		const out = await createLogsTool(ctx()).execute({ pattern: "x", host: "ghost" });
		expect(out).toBe('Error: unknown host "ghost"; known hosts: mac, winbox');
	});

	it("reports a peer that never answers as a timeout error", async () => {
		const out = await createLogsTool(ctx({ logSearchTimeoutMs: 200 })).execute({
			pattern: "x",
			host: PEER,
		});
		expect(out).toStartWith("Error: log search on winbox failed: Timeout waiting");
	});

	it("fails fast against a peer whose release predates log_search, without relaying", async () => {
		addHost(PEER, "winbox", "0.0.308");
		const started = Date.now();
		const out = await createLogsTool(ctx({ logSearchTimeoutMs: 5_000 })).execute({
			pattern: "x",
			host: "winbox",
		});
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(out).toBe(
			"Error: host winbox does not support log search (version 0.0.308; needs 0.0.309 or later); upgrade it",
		);
		expect((db.query("SELECT COUNT(*) AS n FROM durable_work").get() as { n: number }).n).toBe(0);
	});

	it("relays to a peer on a supporting or dev release", async () => {
		for (const version of ["0.0.309", "v0.1.0", "dev"]) {
			addHost(PEER, "winbox", version);
			const out = await createLogsTool(ctx({ logSearchTimeoutMs: 50 })).execute({
				pattern: "x",
				host: "winbox",
			});
			// No peer processor runs, so a relayed request times out; the gate let it through.
			expect(out).toStartWith("Error: log search on winbox failed: Timeout waiting");
		}
	});

	it("reports a peer's unsupported-kind reply promptly instead of timing out", async () => {
		const peer = new RelayProcessor(
			db,
			PEER,
			new Map<string, MCPClient>(),
			null,
			logger,
			eventBus(),
		);
		const handle = peer.start(10);
		// The peer's registry lacks the kind: simulate with a kind no build knows.
		const routed = routeRelayRequest(db, {
			targetSiteId: PEER,
			sourceSiteId: LOCAL,
			kind: "future_kind" as RelayKind,
			payload: "{}",
			timeoutMs: 30_000,
			topologyRole: "hub",
		});
		if (routed.path === "error") throw new Error(routed.reason);
		const started = Date.now();
		try {
			await expect(
				awaitPlatformRequestResponse({ db, siteId: LOCAL }, routed.id, {
					deadline: Date.now() + 5_000,
					targetSiteId: PEER,
					pollIntervalMs: 10,
				}),
			).rejects.toThrow("host winbox does not support relay kind future_kind (version 0)");
		} finally {
			handle.stop();
		}
		expect(Date.now() - started).toBeLessThan(2_000);
		const request = db
			.query("SELECT claim_state, attempt_count, last_error FROM durable_work WHERE id = ?")
			.get(routed.id) as { claim_state: string; attempt_count: number; last_error: string };
		// Terminal on the first claim: no retry cycle.
		expect(request.claim_state).toBe("dead_letter");
		expect(request.attempt_count).toBe(1);
		expect(request.last_error).toContain("does not support relay kind future_kind");
		// #756: a requester on an older build decodes errors with a code enum that
		// predates unsupported_relay_kind; the reply must still parse there.
		const reply = db
			.query("SELECT payload FROM durable_work WHERE kind = 'error' AND target_site_id = ?")
			.get(LOCAL) as { payload: string } | null;
		const legacyErrorSchema = z.object({
			error: z.string(),
			retriable: z.boolean(),
			code: z.enum(["inference_modality_mismatch"]).optional(),
		});
		const legacy = legacyErrorSchema.safeParse(JSON.parse(reply?.payload ?? "null"));
		expect(legacy.success).toBe(true);
		if (legacy.success) {
			expect(legacy.data.retriable).toBe(false);
			expect(legacy.data.error).toContain("does not support relay kind future_kind");
		}
	});

	it("decodes an error reply carrying a code this build does not know (#756)", () => {
		const parsed = errorPayloadSchema.safeParse({
			error: "newer peer rejection",
			retriable: false,
			code: "some_future_code",
		});
		expect(parsed.success).toBe(true);
		if (parsed.success) {
			expect(parsed.data.retriable).toBe(false);
			expect(parsed.data.code).toBeUndefined();
		}
		expect(
			errorPayloadSchema.parse({
				error: "x",
				retriable: false,
				code: "inference_modality_mismatch",
			}).code,
		).toBe("inference_modality_mismatch");
	});

	it("rejects invalid search parameters before routing", async () => {
		const out = await createLogsTool(ctx()).execute({ pattern: "(", regex: true, host: PEER });
		expect(out).toStartWith(
			'Error: invalid parameters for "logs": pattern: invalid regular expression',
		);
		expect((db.query("SELECT COUNT(*) AS n FROM durable_work").get() as { n: number }).n).toBe(0);
	});
});

describe("RelayProcessor log_search", () => {
	it.each([
		{ pattern: "x", write: true },
		{ pattern: "x", source: "supervisor" },
	])("rejects an unsupported wire payload without a log result (%j)", async (payload) => {
		const peer = new RelayProcessor(
			db,
			PEER,
			new Map<string, MCPClient>(),
			null,
			logger,
			eventBus(),
		);
		peer.setLogDir(peerDir);
		const id = crypto.randomUUID();
		const now = new Date();
		db.run(
			`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, expires_at, source_site, received_at)
			 VALUES (?, ?, 'log_search', ?, ?, 'pending', 0, ?, ?, ?, ?)`,
			[
				id,
				PEER,
				JSON.stringify(payload),
				id,
				now.toISOString(),
				new Date(now.getTime() + 60_000).toISOString(),
				LOCAL,
				now.toISOString(),
			],
		);
		const handle = peer.start(10);
		await Bun.sleep(200);
		handle.stop();
		const response = db.query("SELECT kind FROM durable_work WHERE ref_id = ?").get(id) as {
			kind: string;
		} | null;
		expect(response?.kind).toBe("error");
	});
});
