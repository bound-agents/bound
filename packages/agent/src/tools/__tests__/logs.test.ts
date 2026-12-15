import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema } from "@bound/core";
import type { Logger, TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import type { MCPClient } from "../../mcp-client.js";
import { RelayProcessor } from "../../relay-processor.js";
import type { ToolContext } from "../../types.js";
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

function addHost(siteId: string, name: string): void {
	const now = new Date().toISOString();
	db.run(
		`INSERT INTO hosts (site_id, host_name, version, online_at, modified_at, work_spool_capable, deleted)
		 VALUES (?, ?, '0', ?, ?, 1, 0)`,
		[siteId, name, now, now],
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

	it("rejects invalid search parameters before routing", async () => {
		const out = await createLogsTool(ctx()).execute({ pattern: "(", regex: true, host: PEER });
		expect(out).toStartWith(
			'Error: invalid parameters for "logs": pattern: invalid regular expression',
		);
		expect((db.query("SELECT COUNT(*) AS n FROM durable_work").get() as { n: number }).n).toBe(0);
	});
});

describe("RelayProcessor log_search", () => {
	it("answers an invalid payload with an error response", async () => {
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
				JSON.stringify({ pattern: "x", write: true }),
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
