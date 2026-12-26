import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema, setSyncCryptoStatus } from "@bound/core";
import type { ToolContext } from "../../types.js";
import { createClusterinfoTool } from "../clusterinfo.js";

describe("clusterinfo tool", () => {
	let db: Database;
	let siteId: string;

	beforeEach(() => {
		siteId = "test-site";
		db = new Database(":memory:");
		applySchema(db);

		// Insert minimal host_meta
		db.exec(`INSERT INTO host_meta (key, value) VALUES ('site_id', '${siteId}')`);
	});

	it("returns 'No hosts registered' when hosts table is empty", async () => {
		const toolCtx: ToolContext = {
			db,
			siteId,
			eventBus: { emit: () => {} } as any,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		};

		const tool = createClusterinfoTool(toolCtx);
		const result = await tool.execute({});

		expect(typeof result).toBe("string");
		expect(result).toContain("No hosts registered");
	});

	it("shows the local transfer stop reason without a local obligation", async () => {
		db.run(
			"INSERT INTO sync_recovery_transfer (peer_site_id, status, first_missed_hlc, pruned_through_hlc) VALUES ('hub', 'resident-row-too-large', 'first', 'last')",
		);
		const tool = createClusterinfoTool({
			db,
			siteId,
			eventBus: { emit: () => {} } as any,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		});
		const result = await tool.execute({});
		expect(result).toContain(
			"hub: recovery transfer stopped (resident-row-too-large); inspect the named row on this spoke",
		);
		expect(result).toContain("boundctl sync-reconnect");
	});

	it("includes host names in report when hosts are registered", async () => {
		// Insert a host
		db.prepare(
			`INSERT INTO hosts (site_id, host_name, version, sync_url, modified_at, deleted, mcp_servers, mcp_tools, models, platforms)
			 VALUES (?, 'test-host', '1.0.0', 'ws://localhost:3000', datetime('now'), 0, '[]', '[]', '[]', '{}')`,
		).run(siteId);

		const toolCtx: ToolContext = {
			db,
			siteId,
			eventBus: { emit: () => {} } as any,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		};

		const tool = createClusterinfoTool(toolCtx);
		const result = await tool.execute({});

		expect(typeof result).toBe("string");
		expect(result).toContain("test-host");
	});

	it("shows cluster size and online status", async () => {
		// Insert two hosts
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, mcp_servers, mcp_tools, models, platforms)
			 VALUES (?, 'host-1', '1.0.0', ?, 0, '[]', '[]', '[]', '{}')`,
		).run("site-1", now);

		db.prepare(
			`INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, mcp_servers, mcp_tools, models, platforms)
			 VALUES (?, 'host-2', '1.0.0', ?, 0, '[]', '[]', '[]', '{}')`,
		).run("site-2", now);

		const toolCtx: ToolContext = {
			db,
			siteId,
			eventBus: { emit: () => {} } as any,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		};

		const tool = createClusterinfoTool(toolCtx);
		const result = await tool.execute({});

		expect(typeof result).toBe("string");
		expect(result).toContain("2 nodes");
		expect(result).toContain("online");
	});

	it("renders the commit hash for a node when present (#120)", async () => {
		db.prepare(
			`INSERT INTO hosts (site_id, host_name, version, commit_hash, modified_at, deleted, mcp_servers, mcp_tools, models, platforms)
			 VALUES (?, 'commit-host', '1.0.0', 'a1b2c3d', datetime('now'), 0, '[]', '[]', '[]', '{}')`,
		).run(siteId);

		const toolCtx: ToolContext = {
			db,
			siteId,
			eventBus: { emit: () => {} } as any,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		};

		const tool = createClusterinfoTool(toolCtx);
		const result = await tool.execute({});

		expect(result).toContain("commit:");
		expect(result).toContain("a1b2c3d");
	});

	it("omits the commit line when commit_hash is null (#120)", async () => {
		db.prepare(
			`INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, mcp_servers, mcp_tools, models, platforms)
			 VALUES (?, 'no-commit-host', '1.0.0', datetime('now'), 0, '[]', '[]', '[]', '{}')`,
		).run(siteId);

		const toolCtx: ToolContext = {
			db,
			siteId,
			eventBus: { emit: () => {} } as any,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		};

		const tool = createClusterinfoTool(toolCtx);
		const result = await tool.execute({});

		expect(result).not.toContain("commit:");
	});

	it("renders live and stale client sessions (#96)", async () => {
		const now = new Date().toISOString();
		const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString();
		// Fresh host holding a live session; stale host holding a stale session.
		db.prepare(
			`INSERT INTO hosts (site_id, host_name, version, modified_at, online_at, deleted, mcp_servers, mcp_tools, models, platforms)
			 VALUES (?, 'fresh-host', '1.0.0', ?, ?, 0, '[]', '[]', '[]', '{}')`,
		).run("fresh-site", now, now);
		db.prepare(
			`INSERT INTO hosts (site_id, host_name, version, modified_at, online_at, deleted, mcp_servers, mcp_tools, models, platforms)
			 VALUES (?, 'stale-host', '1.0.0', ?, ?, 0, '[]', '[]', '[]', '{}')`,
		).run("stale-site", stale, stale);
		db.prepare(
			`INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted)
			 VALUES ('bl-live', 'u', 'boundless', 'fresh-site', ?, ?, ?, 0)`,
		).run(now, now, now);
		db.prepare(
			`INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted)
			 VALUES ('bl-stale', 'u', 'boundless', 'stale-site', ?, ?, ?, 0)`,
		).run(now, now, now);
		db.prepare(
			`INSERT INTO client_sessions (id, connection_id, thread_id, site_id, created_at, modified_at, deleted)
			 VALUES ('c1::bl-live', 'c1', 'bl-live', 'fresh-site', ?, ?, 0)`,
		).run(now, now);
		db.prepare(
			`INSERT INTO client_sessions (id, connection_id, thread_id, site_id, created_at, modified_at, deleted)
			 VALUES ('c2::bl-stale', 'c2', 'bl-stale', 'stale-site', ?, ?, 0)`,
		).run(now, now);

		const toolCtx: ToolContext = {
			db,
			siteId,
			eventBus: { emit: () => {} } as any,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		};

		const tool = createClusterinfoTool(toolCtx);
		const result = await tool.execute({});

		expect(result).toContain("Client Sessions:");
		expect(result).toContain("bl-live → boundless @ fresh-host (live)");
		expect(result).toContain("bl-stale → boundless @ stale-host (stale)");
	});

	it("omits the Client Sessions section when there are none", async () => {
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, mcp_servers, mcp_tools, models, platforms)
			 VALUES (?, 'solo-host', '1.0.0', ?, 0, '[]', '[]', '[]', '{}')`,
		).run(siteId, now);

		const toolCtx: ToolContext = {
			db,
			siteId,
			eventBus: { emit: () => {} } as any,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		};

		const tool = createClusterinfoTool(toolCtx);
		const result = await tool.execute({});

		expect(result).not.toContain("Client Sessions:");
	});

	it("sync-mesh line surfaces inbound-received staleness, not just last activity", async () => {
		// Reproduces the hub-stall case: outbound sends keep last_sync_at fresh,
		// but the inbound channel (last_received) is frozen ~1h. The line must make
		// the inbound stall visible rather than reading "fresh" off our own sends.
		const now = new Date().toISOString();
		const peerSite = "peer-site";
		db.prepare(
			`INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, mcp_servers, mcp_tools, models, platforms)
			 VALUES (?, 'local-host', '1.0.0', ?, 0, '[]', '[]', '[]', '{}')`,
		).run(siteId, now);
		db.prepare(
			`INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, mcp_servers, mcp_tools, models, platforms)
			 VALUES (?, 'peer-host', '1.0.0', ?, 0, '[]', '[]', '[]', '{}')`,
		).run(peerSite, now);

		const oldIso = new Date(Date.now() - 90 * 60 * 1000).toISOString(); // 90m ago
		const lastReceived = `${oldIso}_0000_${peerSite}`;
		const lastSent = `${now}_0000_${siteId}`;
		db.prepare(
			`INSERT INTO sync_state (peer_site_id, last_received, last_sent, last_sync_at, sync_errors)
			 VALUES (?, ?, ?, ?, 0)`,
		).run(peerSite, lastReceived, lastSent, now);

		const toolCtx: ToolContext = {
			db,
			siteId,
			eventBus: { emit: () => {} } as any,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		};

		const tool = createClusterinfoTool(toolCtx);
		const result = await tool.execute({});

		expect(result).toContain("Sync Mesh:");
		// inbound age reflects last_received (~1h ago), NOT last_sync_at (just now)
		expect(result).toContain("inbound 1h ago");
	});

	it("sync-mesh inbound shows 'never' when nothing has been received from a peer", async () => {
		const now = new Date().toISOString();
		const peerSite = "peer-zero";
		db.prepare(
			`INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, mcp_servers, mcp_tools, models, platforms)
			 VALUES (?, 'local-host', '1.0.0', ?, 0, '[]', '[]', '[]', '{}')`,
		).run(siteId, now);
		db.prepare(
			`INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, mcp_servers, mcp_tools, models, platforms)
			 VALUES (?, 'peer-host', '1.0.0', ?, 0, '[]', '[]', '[]', '{}')`,
		).run(peerSite, now);
		// last_received left at HLC_ZERO (default) — never received anything
		db.prepare(
			`INSERT INTO sync_state (peer_site_id, last_sent, last_sync_at, sync_errors)
			 VALUES (?, ?, ?, 0)`,
		).run(peerSite, `${now}_0000_${siteId}`, now);

		const toolCtx: ToolContext = {
			db,
			siteId,
			eventBus: { emit: () => {} } as any,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		};

		const tool = createClusterinfoTool(toolCtx);
		const result = await tool.execute({});

		expect(result).toContain("inbound never");
	});

	it("marks the hub node on a spoke (sync_state peer) and names it in the header", async () => {
		const now = new Date().toISOString();
		// Local node is this spoke; the hub is the peer it syncs to.
		db.prepare(
			`INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, mcp_servers, mcp_tools, models, platforms)
			 VALUES (?, 'this-spoke', '1.0.0', ?, 0, '[]', '[]', '[]', '{}')`,
		).run(siteId, now);
		db.prepare(
			`INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, mcp_servers, mcp_tools, models, platforms)
			 VALUES (?, 'the-hub', '1.0.0', ?, 0, '[]', '[]', '[]', '{}')`,
		).run("hub-site", now);
		db.prepare(
			"INSERT INTO sync_state (peer_site_id, last_received, last_sent, sync_errors, last_sync_at) VALUES (?, ?, ?, 0, ?)",
		).run("hub-site", now, now, now);

		const toolCtx: ToolContext = {
			db,
			siteId,
			eventBus: { emit: () => {} } as any,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			topologyRole: "spoke",
		};
		const tool = createClusterinfoTool(toolCtx);
		const result = (await tool.execute({})) as string;

		expect(result).toContain("Hub: the-hub (hub-site)");
		// The hub node carries the (hub) tag; the local spoke does not.
		expect(result).toMatch(/Host: the-hub \(hub\)/);
		expect(result).toMatch(/Host: this-spoke \(local\)/);
	});

	it("does not misidentify a spoke peer as the hub when this node IS the hub", async () => {
		const now = new Date().toISOString();
		// Local node is the hub; sync_state holds a cursor row per connected spoke.
		db.prepare(
			`INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, mcp_servers, mcp_tools, models, platforms)
			 VALUES (?, 'this-hub', '1.0.0', ?, 0, '[]', '[]', '[]', '{}')`,
		).run(siteId, now);
		db.prepare(
			`INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, mcp_servers, mcp_tools, models, platforms)
			 VALUES (?, 'a-spoke', '1.0.0', ?, 0, '[]', '[]', '[]', '{}')`,
		).run("spoke-site", now);
		db.prepare(
			"INSERT INTO sync_state (peer_site_id, last_received, last_sent, sync_errors, last_sync_at) VALUES (?, ?, ?, 0, ?)",
		).run("spoke-site", now, now, now);

		const toolCtx: ToolContext = {
			db,
			siteId,
			eventBus: { emit: () => {} } as any,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			topologyRole: "hub",
		};
		const tool = createClusterinfoTool(toolCtx);
		const result = (await tool.execute({})) as string;

		// The local hub is the hub — NOT the spoke peer.
		expect(result).toContain("Hub: this-hub");
		expect(result).toMatch(/Host: this-hub \(local, hub\)/);
		expect(result).not.toMatch(/Host: a-spoke \([^)]*hub/);
	});

	describe("sync crypto visibility (#427)", () => {
		function seedMesh(): void {
			const now = new Date().toISOString();
			for (const [id, name] of [
				[siteId, "local-node"],
				["peer-on", "peer-protected"],
				["peer-off", "peer-plain"],
			]) {
				db.prepare(
					`INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, mcp_servers, mcp_tools, models, platforms)
					 VALUES (?, ?, '1.0.0', ?, 0, '[]', '[]', '[]', '{}')`,
				).run(id, name, now);
			}
			for (const peer of ["peer-on", "peer-off"]) {
				db.prepare(
					"INSERT INTO sync_state (peer_site_id, last_received, last_sent, sync_errors, last_sync_at) VALUES (?, ?, ?, 0, ?)",
				).run(peer, now, now, now);
			}
		}

		async function run(): Promise<string> {
			const toolCtx: ToolContext = {
				db,
				siteId,
				eventBus: { emit: () => {} } as any,
				logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
				topologyRole: "hub",
			};
			return (await createClusterinfoTool(toolCtx).execute({})) as string;
		}

		it("shows the booted suite and per-peer PSK status for a mixed mesh", async () => {
			seedMesh();
			setSyncCryptoStatus(db, { suite: "mlkem1024-mldsa87", pskPeers: ["peer-on"] });
			const result = await run();

			expect(result).toContain("Sync crypto: mlkem1024-mldsa87");
			expect(result).toContain("  crypto:      mlkem1024-mldsa87");
			expect(result).toMatch(/local-node ↔ peer-protected \([^)]*psk on\)/);
			expect(result).toMatch(/local-node ↔ peer-plain \([^)]*psk off\)/);
			expect(result).toMatch(/Host: peer-protected[\s\S]*?sync: .*psk on/);
			expect(result).toMatch(/Host: peer-plain[\s\S]*?sync: .*psk off/);
		});

		it("marks every peer psk off when no PSKs are configured", async () => {
			seedMesh();
			setSyncCryptoStatus(db, { suite: "mlkem1024-mldsa87", pskPeers: [] });
			const result = await run();

			expect(result).not.toContain("psk on");
			expect(result).toMatch(/peer-protected \([^)]*psk off\)/);
			expect(result).toMatch(/peer-plain \([^)]*psk off\)/);
		});

		function advertise(site: string, suite: string, pskPeers: string[]): void {
			db.prepare("UPDATE hosts SET sync_crypto = ? WHERE site_id = ?").run(
				JSON.stringify({ suite, pskPeers }),
				site,
			);
		}

		it("renders remote hosts' advertised suite and PSK peers (#430)", async () => {
			seedMesh();
			setSyncCryptoStatus(db, { suite: "mlkem1024-mldsa87", pskPeers: ["peer-on"] });
			advertise("peer-on", "mlkem1024-mldsa87", [siteId]);
			const result = await run();

			expect(result).toMatch(
				/Host: peer-protected[\s\S]*?crypto: {6}mlkem1024-mldsa87\n {2}psk peers: {3}local-node/,
			);
			expect(result).toMatch(/Host: local-node[\s\S]*?psk peers: {3}peer-protected/);
			// peer-plain advertises nothing: no crypto line in its block.
			const plainBlock = (result.split("Host: peer-plain")[1] ?? "").split("Host: ")[0];
			expect(plainBlock).not.toContain("crypto:");
			expect(result).not.toContain("mismatches");
			expect(result).not.toContain("fix:");
		});

		it("falls back to the local hosts-row advertisement when host_meta has none", async () => {
			seedMesh();
			advertise(siteId, "mlkem1024-mldsa87", []);
			const result = await run();

			expect(result).toContain("Sync crypto: mlkem1024-mldsa87");
			expect(result).toMatch(/peer-plain \([^)]*psk off\)/);
			expect(result).toMatch(/Host: local-node[\s\S]*?psk peers: {3}none/);
		});

		it("flags a one-sided PSK pair, which cannot complete a handshake", async () => {
			seedMesh();
			setSyncCryptoStatus(db, { suite: "mlkem1024-mldsa87", pskPeers: ["peer-on"] });
			advertise("peer-on", "mlkem1024-mldsa87", []);
			const result = await run();

			expect(result).toContain("⚠ Sync crypto mismatches:");
			expect(result).toContain("psk: local-node has a PSK for peer-protected, but not the reverse");
			expect(result).toContain(
				"fix: a PSK pair fails its handshake until both ends hold the same key",
			);
			expect(result).toContain("boundctl config reload psk");
		});

		it("never renders key material from the advertisement", async () => {
			seedMesh();
			db.prepare("UPDATE hosts SET sync_crypto = ? WHERE site_id = ?").run(
				JSON.stringify({ suite: "mlkem1024-mldsa87", pskPeers: [], psk: "SECRET-KEY" }),
				"peer-on",
			);
			const result = await run();
			expect(result).not.toContain("SECRET-KEY");
		});

		it("reports unknown when the daemon has not recorded its crypto status", async () => {
			seedMesh();
			const result = await run();

			expect(result).toContain("Sync crypto: unknown");
			expect(result).toContain("psk unknown");
			expect(result).not.toContain("  crypto:      ");
		});
	});
});
