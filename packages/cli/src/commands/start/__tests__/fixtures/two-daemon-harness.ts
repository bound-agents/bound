/** Boots a hub and a spoke as separate Bound processes over real sync and WebSocket transport. */
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { encodeKeyringPublicKey, ensureKeypair } from "@bound/sync";
import { writeConfigSection } from "../../../../__tests__/helpers/unified-config.js";
import { runInit } from "../../../init.js";

export async function waitFor(check: () => boolean, reason: string, timeoutMs = 15_000) {
	const deadline = performance.now() + timeoutMs;
	while (!check()) {
		if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${reason}`);
		await Bun.sleep(20);
	}
}

export interface LoopEvent {
	type: "loop";
	message: string;
	details: { threadId: string; taskId: string | null } & Record<string, unknown>;
}
interface Ready {
	type: "ready";
	webUrl: string;
	syncPort: number;
}
interface Notified {
	type: "notified";
	delivery: "local" | "relayed";
}

function launchNode(configDir: string) {
	let ready: Ready | undefined;
	const loops: LoopEvent[] = [];
	const notified: Notified[] = [];
	const child = Bun.spawn(
		[process.execPath, join(import.meta.dir, "relay-acceptance-node.ts"), configDir],
		{
			stdout: "ignore",
			stderr: "inherit",
			ipc(message: Ready | LoopEvent | Notified) {
				if (message.type === "ready") ready = message;
				else if (message.type === "loop") loops.push(message);
				else if (message.type === "notified") notified.push(message);
			},
		},
	);
	/** Route a notify wakeup for `threadId` from this daemon, as the notify tool does. */
	async function notify(threadId: string, content: string): Promise<Notified["delivery"]> {
		const before = notified.length;
		child.send({ type: "notify", threadId, content });
		await waitFor(() => notified.length > before, "notify routed");
		return (notified[before] as Notified).delivery;
	}
	return {
		async connect(dataDir: string) {
			await waitFor(
				() => child.exitCode !== null || child.signalCode !== null || ready !== undefined,
				"fixture daemon readiness",
				30_000,
			);
			if (!ready)
				throw new Error(
					`Fixture daemon exited before ready: ${child.exitCode ?? child.signalCode}`,
				);
			return {
				...ready,
				db: new Database(join(dataDir, "bound.db"), { readonly: true }),
				loops,
				notify,
			};
		},
		async stop() {
			if (child.killed || child.exitCode !== null || child.signalCode !== null) {
				await child.exited;
				return;
			}
			try {
				child.send("stop");
				await Promise.race([child.exited, Bun.sleep(2_000)]);
			} finally {
				if (child.exitCode === null && child.signalCode === null) child.kill();
				await child.exited;
			}
		},
		/** Abrupt death: no graceful shutdown, no final sync, the peer just goes silent. */
		kill() {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		},
	};
}

export type FixtureNode = Awaited<ReturnType<ReturnType<typeof launchNode>["connect"]>>;

/** The data dir startNode derives for a given configDir (sibling `data`). */
function dataDirFor(configDir: string): string {
	return join(dirname(resolve(configDir)), "data");
}

export interface DaemonPair {
	hub: FixtureNode;
	spoke: FixtureNode;
	hubSiteId: string;
	spokeSiteId: string;
	/** SIGKILL the hub mid-test: the spoke sees its peer go silent. */
	killHub(): void;
	stop(): Promise<void>;
}

/**
 * Boot the hub first on ephemeral ports, then a spoke that dials it. `models`
 * sections are written into each node's unified config before boot.
 */
export async function bootHubAndSpoke(models: {
	hub: unknown;
	spoke: unknown;
	/** Extra spoke `sync` fields (e.g. `relay` timeouts) merged beside the hub URL. */
	spokeSync?: Record<string, unknown>;
}): Promise<DaemonPair> {
	const hubTemp = mkdtempSync(join(tmpdir(), "bound-boot-hub-"));
	const spokeTemp = mkdtempSync(join(tmpdir(), "bound-boot-spoke-"));
	const hubConfigDir = join(hubTemp, "config");
	const spokeConfigDir = join(spokeTemp, "config");
	let hubProcess: ReturnType<typeof launchNode> | undefined;
	let spokeProcess: ReturnType<typeof launchNode> | undefined;
	let hub: FixtureNode | undefined;
	let spoke: FixtureNode | undefined;
	const stop = async () => {
		spoke?.db.close();
		hub?.db.close();
		await spokeProcess?.stop();
		await hubProcess?.stop();
		cleanupTmpDirSync(spokeTemp);
		cleanupTmpDirSync(hubTemp);
	};
	try {
		await runInit({ ollama: true, name: "operator", configDir: hubConfigDir });
		await runInit({ ollama: true, name: "operator", configDir: spokeConfigDir });

		// Pre-generate both keypairs so the shared keyring carries both public keys
		// before either node boots. startNode's ensureKeypair call reuses them.
		const hubData = dataDirFor(hubConfigDir);
		const spokeData = dataDirFor(spokeConfigDir);
		mkdirSync(hubData, { recursive: true });
		mkdirSync(spokeData, { recursive: true });
		const hubKp = await ensureKeypair(hubData);
		const spokeKp = await ensureKeypair(spokeData);
		const hubPub = encodeKeyringPublicKey(hubKp);
		const spokePub = encodeKeyringPublicKey(spokeKp);

		writeConfigSection(hubConfigDir, "models", models.hub);
		writeConfigSection(spokeConfigDir, "models", models.spoke);

		const hubKeyring = {
			hosts: {
				[hubKp.siteId]: { public_keys: { "ml-dsa-87": hubPub }, url: "http://localhost:0" },
				[spokeKp.siteId]: { public_keys: { "ml-dsa-87": spokePub }, url: "http://localhost:0" },
			},
		};
		writeFileSync(join(hubConfigDir, "keyring.json"), `${JSON.stringify(hubKeyring, null, 2)}\n`);
		// No hub URL marks this node as the hub (isHub = !syncConfig.hub).
		writeFileSync(join(hubConfigDir, "sync.json"), `${JSON.stringify({}, null, 2)}\n`);

		hubProcess = launchNode(hubConfigDir);
		hub = await hubProcess.connect(hubData);

		const hubSyncUrl = `http://localhost:${hub.syncPort}`;
		const spokeKeyring = {
			hosts: {
				[hubKp.siteId]: { public_keys: { "ml-dsa-87": hubPub }, url: hubSyncUrl },
				[spokeKp.siteId]: { public_keys: { "ml-dsa-87": spokePub }, url: "http://localhost:0" },
			},
		};
		writeFileSync(
			join(spokeConfigDir, "keyring.json"),
			`${JSON.stringify(spokeKeyring, null, 2)}\n`,
		);
		writeFileSync(
			join(spokeConfigDir, "sync.json"),
			`${JSON.stringify({ ...models.spokeSync, hub: hubSyncUrl }, null, 2)}\n`,
		);

		spokeProcess = launchNode(spokeConfigDir);
		spoke = await spokeProcess.connect(spokeData);
		return {
			hub,
			spoke,
			hubSiteId: hubKp.siteId,
			spokeSiteId: spokeKp.siteId,
			killHub: () => hubProcess?.kill(),
			stop,
		};
	} catch (error) {
		await stop();
		throw error;
	}
}
