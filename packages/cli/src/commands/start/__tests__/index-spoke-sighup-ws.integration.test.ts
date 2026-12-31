/**
 * Targeted coverage for `startNode`'s composition-root branches the hub-only
 * boot fixtures never reach (index.ts):
 *
 *   - the `onWsConfigChanged` GUARDED body (290-300): on a HUB boot `wsClient`
 *     is null so the inner body is skipped (sibling sighup test). A SPOKE boot
 *     (sync.hub set + a reachable hub) builds a real `WsSyncClient` and assigns
 *     it to the `wsClient` reference the callback closes over, so firing SIGHUP
 *     with a ws-config change runs the three `wsClient.update*` calls (297-299)
 *     against the live client — the branch no hub boot can enter.
 *   - the spoke teardown path (369 `wsClient?.close()`): `NodeHandle.stop()` on a
 *     spoke closes the real ws client, which a hub-only stop never does.
 *
 * This boots a HUB (local fake model, keyring listing both peers, no hub URL)
 * and then a SPOKE (no local backend, sync.hub → the hub's real sync port) in
 * one process — mirroring boot-hub-spoke, but driving the spoke's SIGHUP
 * ws-reload callback rather than the sync handshake.
 *
 * Capture the SIGHUP listener for each node and invoke it directly so tests can
 * await one node's reload without signaling the process or reloading its peer.
 */

import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { beginDurableWorkTransfer, getDurableWork, insertDurableWork } from "@bound/core";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { encodeKeyringPublicKey, ensureKeypair, KeyManager, WsSyncClient } from "@bound/sync";
import { writeConfigSection } from "../../../__tests__/helpers/unified-config.js";
import { runInit } from "../../init.js";
import { type NodeHandle, startNode } from "../index.js";
import { waitFor } from "./fixtures/two-daemon-harness.js";

/** Minimal OpenAI-compatible server on port 0 — the hub's router points here. */
function startFakeOpenAiServer() {
	const server = Bun.serve({
		port: 0,
		hostname: "localhost",
		fetch() {
			return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
		},
	});
	return { baseUrl: `http://localhost:${server.port}/v1`, stop: () => server.stop(true) };
}

function dataDirFor(configDir: string): string {
	return join(dirname(resolve(configDir)), "data");
}

function writeHubBackend(configDir: string, baseUrl: string): void {
	writeConfigSection(configDir, "models", {
		backends: [
			{
				id: "fake",
				provider: "openai-compatible",
				model: "fake-model",
				context_window: 8192,
				base_url: baseUrl,
				api_key: "test-key",
			},
		],
		default: "fake",
	});
}

describe("startNode — spoke SIGHUP ws-config reload (non-null wsClient)", () => {
	let hubTemp: string;
	let spokeTemp: string;
	let hubConfigDir: string;
	let spokeConfigDir: string;
	let fake: ReturnType<typeof startFakeOpenAiServer>;
	let hub: NodeHandle | undefined;
	let spoke: NodeHandle | undefined;
	let reloadHub: () => Promise<void>;
	let reloadSpoke: () => Promise<void>;

	function newListener(before: ReadonlySet<unknown>): () => Promise<void> {
		const added = process.listeners("SIGHUP").filter((listener) => !before.has(listener));
		expect(added).toHaveLength(1);
		return added[0] as unknown as () => Promise<void>;
	}

	beforeAll(async () => {
		hubTemp = mkdtempSync(join(tmpdir(), "bound-idx-ws-hub-"));
		spokeTemp = mkdtempSync(join(tmpdir(), "bound-idx-ws-spoke-"));
		hubConfigDir = join(hubTemp, "config");
		spokeConfigDir = join(spokeTemp, "config");
		fake = startFakeOpenAiServer();

		await runInit({ ollama: true, name: "idx-hub-operator", configDir: hubConfigDir });
		await runInit({ ollama: true, name: "idx-spoke-operator", configDir: spokeConfigDir });
		writeHubBackend(hubConfigDir, fake.baseUrl);
		// Spoke has NO local backend: it relays inference to the hub. Empty
		// backends is valid hub-only/spoke mode (default must be "").
		writeConfigSection(spokeConfigDir, "models", { backends: [], default: "" });

		// Keypairs so both sides have real identities for the keyring.
		const hubData = dataDirFor(hubConfigDir);
		const spokeData = dataDirFor(spokeConfigDir);
		mkdirSync(hubData, { recursive: true });
		mkdirSync(spokeData, { recursive: true });
		const hubKp = await ensureKeypair(hubData);
		const spokeKp = await ensureKeypair(spokeData);
		const hubPub = encodeKeyringPublicKey(hubKp);
		const spokePub = encodeKeyringPublicKey(spokeKp);

		// Hub keyring lists both peers; hub sync.json has no hub URL → it IS the hub.
		// The hub never dials the spoke, so the spoke's entry carries no url.
		writeFileSync(
			join(hubConfigDir, "keyring.json"),
			`${JSON.stringify(
				{
					hosts: {
						[hubKp.siteId]: { public_keys: { "ml-dsa-87": hubPub }, url: "http://localhost:0" },
						[spokeKp.siteId]: { public_keys: { "ml-dsa-87": spokePub } },
					},
				},
				null,
				2,
			)}\n`,
		);
		writeFileSync(join(hubConfigDir, "sync.json"), `${JSON.stringify({}, null, 2)}\n`);

		const beforeHub = new Set(process.listeners("SIGHUP"));
		hub = await startNode(
			{ configDir: hubConfigDir },
			{ webPort: 0, syncPort: 0, webHost: "localhost", syncHost: "localhost" },
		);
		reloadHub = newListener(beforeHub);
		expect(hub.syncPort).toBeGreaterThan(0);
		const hubSyncUrl = `http://localhost:${hub.syncPort}`;

		// Spoke keyring + sync.json pointing at the hub's REAL sync port so the
		// spoke dials it and initSync builds a live WsSyncClient (the wsClient ref).
		writeFileSync(
			join(spokeConfigDir, "keyring.json"),
			`${JSON.stringify(
				{
					hosts: {
						[hubKp.siteId]: { public_keys: { "ml-dsa-87": hubPub }, url: hubSyncUrl },
						[spokeKp.siteId]: { public_keys: { "ml-dsa-87": spokePub }, url: "http://localhost:0" },
					},
				},
				null,
				2,
			)}\n`,
		);
		writeFileSync(
			join(spokeConfigDir, "sync.json"),
			`${JSON.stringify({ hub: hubSyncUrl }, null, 2)}\n`,
		);

		const beforeSpoke = new Set(process.listeners("SIGHUP"));
		spoke = await startNode(
			{ configDir: spokeConfigDir },
			{ webPort: 0, syncPort: 0, webHost: "localhost", syncHost: "localhost" },
		);
		reloadSpoke = newListener(beforeSpoke);
	}, 60_000);

	afterAll(async () => {
		await spoke?.stop();
		await hub?.stop();
		fake?.stop();
		cleanupTmpDirSync(spokeTemp);
		cleanupTmpDirSync(hubTemp);
	});

	it("built a spoke with a web server and a live ws client to the hub", () => {
		// The spoke boots both servers and dials the hub over a live wsClient; the
		// ports come back as real OS-assigned values.
		expect(spoke?.webPort).toBeGreaterThan(0);
		expect(spoke?.syncPort).toBeGreaterThan(0);
	});

	it("authenticates and syncs a spoke whose hub keyring entry has no url", async () => {
		if (!hub || !spoke) throw new Error("expected both nodes to boot");
		const hubNode = hub;
		const spokeId = spoke.appContext.siteId;
		const keyring = hubNode.appContext.optionalConfig.keyring;
		if (!keyring?.ok) throw new Error("expected hub keyring");
		expect(keyring.value.hosts[spokeId]).toBeDefined();
		expect(keyring.value.hosts[spokeId]).not.toHaveProperty("url");
		await waitFor(
			() => !!hubNode.appContext.db.query("SELECT 1 FROM hosts WHERE site_id = ?").get(spokeId),
			"the spoke's host row to reach the hub",
			5_000,
		);
	}, 10_000);

	it("runs the guarded onWsConfigChanged body against the live wsClient (290-300)", async () => {
		// Change the spoke's sync.ws block so reloadConfigs detects a sync diff and
		// invokes onWsConfigChanged. Unlike the hub boot (wsClient null → body
		// skipped), the spoke's wsClient is non-null, so the three update* calls
		// run. The callback must complete without throwing.
		writeFileSync(
			join(spokeConfigDir, "sync.json"),
			`${JSON.stringify(
				{
					hub: (spoke?.appContext.optionalConfig.sync as { value?: { hub?: string } })?.value?.hub,
					ws: { reconnect_max_interval: 54321, backpressure_limit: 999, backfill_interval: 7 },
				},
				null,
				2,
			)}\n`,
		);
		await expect(reloadSpoke()).resolves.toBeUndefined();
	}, 20_000);

	it("keeps the spoke's hub session when a different peer is removed from its keyring", async () => {
		if (!hub || !spoke) throw new Error("expected both nodes to boot");
		const spokeNode = spoke;
		const hubId = hub.appContext.siteId;
		const keyring = spokeNode.appContext.optionalConfig.keyring;
		if (!keyring?.ok) throw new Error("expected spoke keyring");
		const other = await ensureKeypair(join(spokeTemp, "other-peer"));
		writeConfigSection(spokeConfigDir, "keyring", {
			hosts: {
				...keyring.value.hosts,
				[other.siteId]: {
					public_keys: { "ml-dsa-87": encodeKeyringPublicKey(other) },
					url: "http://localhost:0",
				},
			},
		});
		await reloadSpoke();
		const withOther = spokeNode.appContext.optionalConfig.keyring;
		expect(withOther?.ok && withOther.value.hosts[other.siteId]).toBeDefined();
		await waitFor(
			() =>
				!!spokeNode.appContext.db
					.query("SELECT 1 FROM sync_state WHERE peer_site_id = ?")
					.get(hubId),
			"spoke sync with the hub",
			3_000,
		);

		// Cycling is synchronous at the reload callback; assert at that boundary
		// rather than sleeping or mistaking a fast reconnect for an intact session.
		const cycle = spyOn(WsSyncClient.prototype, "reconnectAfterCredentialChange");
		try {
			writeConfigSection(spokeConfigDir, "keyring", keyring.value);
			await reloadSpoke();
			expect(spokeNode.appContext.optionalConfig.keyring).toEqual(keyring);
			expect(cycle).not.toHaveBeenCalled();
		} finally {
			cycle.mockRestore();
		}
	}, 10_000);

	it("rejects an invalid keyring and disconnects only the spoke that loses trust in its hub", async () => {
		if (!hub || !spoke) throw new Error("expected both nodes to boot");
		const hubNode = hub;
		const spokeNode = spoke;
		const keyring = spokeNode.appContext.optionalConfig.keyring;
		if (!keyring?.ok) throw new Error("expected spoke keyring");
		const hubId = hubNode.appContext.siteId;
		const spokeId = spokeNode.appContext.siteId;
		const cursor = () =>
			spokeNode.appContext.db
				.query("SELECT sync_errors FROM sync_state WHERE peer_site_id = ?")
				.get(hubId) as { sync_errors: number } | null;
		await waitFor(() => cursor()?.sync_errors === 0, "spoke sync", 3_000);

		const badKey = Buffer.alloc(2614).toString("base64");
		writeConfigSection(spokeConfigDir, "keyring", {
			hosts: {
				...keyring.value.hosts,
				[hubId]: { ...keyring.value.hosts[hubId], public_keys: { "ml-dsa-87": badKey } },
			},
		});
		await reloadSpoke();
		expect(spokeNode.appContext.optionalConfig.keyring === keyring).toBe(true);
		expect(cursor()?.sync_errors).toBe(0);

		writeConfigSection(spokeConfigDir, "keyring", {
			hosts: { [spokeId]: keyring.value.hosts[spokeId] },
		});
		await reloadSpoke();
		await waitFor(
			() => (cursor()?.sync_errors ?? 0) > 0,
			"spoke to reject hub on reconnect",
			3_000,
		);
	}, 10_000);

	it.each(["remove", "replace key", "add PSK"] as const)(
		"disconnects only the affected hub-side session: %s",
		async (change) => {
			if (!hub || !spoke) throw new Error("expected both nodes to boot");
			const hubNode = hub;
			const keyring = hubNode.appContext.optionalConfig.keyring;
			if (!keyring?.ok) throw new Error("expected hub keyring");
			const hubId = hubNode.appContext.siteId;
			const kp = await ensureKeypair(join(spokeTemp, "affected-peer"));
			const spare = await ensureKeypair(join(spokeTemp, "unaffected-peer"));
			const hubUrl = `http://localhost:${hubNode.syncPort}`;
			const entry = (identity: typeof kp) => ({
				public_keys: { "ml-dsa-87": encodeKeyringPublicKey(identity) },
				url: hubUrl,
			});
			const trusted = {
				hosts: { ...keyring.value.hosts, [kp.siteId]: entry(kp), [spare.siteId]: entry(spare) },
			};
			writeConfigSection(hubConfigDir, "keyring", trusted);
			await reloadHub();

			async function client(identity: typeof kp) {
				const keyManager = new KeyManager(identity, identity.siteId);
				await keyManager.init(trusted);
				const ws = new WsSyncClient({
					hubUrl,
					hubSiteId: hubId,
					siteId: identity.siteId,
					privateKey: identity.privateKey,
					keyManager,
				});
				return ws;
			}
			const [revoked, unaffected] = await Promise.all([client(kp), client(spare)]);
			let ready = 0;
			let revokedClosed = 0;
			let unaffectedClosed = 0;
			revoked.onConnected = unaffected.onConnected = () => {
				ready++;
			};
			revoked.onDisconnected = () => {
				revokedClosed++;
			};
			unaffected.onDisconnected = () => {
				unaffectedClosed++;
			};
			try {
				await Promise.all([revoked.connect(), unaffected.connect()]);
				await waitFor(() => ready === 2, "both authenticated sockets", 3_000);
				// This client has no work transport, so it cannot acknowledge delivery.
				// A disconnect must not be mistaken for a durable-work ACK.
				const db = hubNode.appContext.db;
				const workId = crypto.randomUUID();
				insertDurableWork(db, {
					id: workId,
					target_site_id: kp.siteId,
					kind: "tool_call",
					payload: "{}",
					idempotency_key: workId,
					expires_at: new Date(Date.now() + 60_000).toISOString(),
					ref_id: null,
					source_site: null,
					received_at: null,
					stream_id: null,
					trace_context: null,
				});
				// Seed an unacknowledged transfer without relying on the event bus shared
				// by both in-process daemons to dispatch it.
				const claimToken = beginDurableWorkTransfer(db, workId);
				expect(claimToken).toBeString();
				const candidate = { hosts: { ...trusted.hosts } };
				if (change === "remove") delete candidate.hosts[kp.siteId];
				if (change === "replace key") {
					candidate.hosts[kp.siteId] = entry(
						await ensureKeypair(join(spokeTemp, "replacement-peer")),
					);
				}
				writeConfigSection(hubConfigDir, "keyring", candidate);
				writeConfigSection(hubConfigDir, "psk", { peers: { [kp.siteId]: "invalid" } });
				await reloadHub();
				const result = hubNode.appContext.optionalConfig.keyring;
				expect(result?.ok && result.value.hosts[kp.siteId]).toEqual(trusted.hosts[kp.siteId]);
				expect(revokedClosed).toBe(0);

				const psk = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
				writeConfigSection(hubConfigDir, "psk", {
					peers: change === "add PSK" ? { [kp.siteId]: psk } : {},
				});
				await reloadHub();
				await waitFor(
					() => revokedClosed >= 2,
					"revoked socket close and rejected reconnect",
					5_000,
				);
				expect(ready).toBe(2);
				expect(unaffectedClosed).toBe(0);
				expect(unaffected.connected).toBe(true);
				expect(getDurableWork(db, workId)).toMatchObject({
					id: workId,
					target_site_id: kp.siteId,
					payload: "{}",
					claim_state: "transferring",
					claim_token: claimToken,
				});
			} finally {
				revoked.close();
				unaffected.close();
			}
		},
		10_000,
	);
});
