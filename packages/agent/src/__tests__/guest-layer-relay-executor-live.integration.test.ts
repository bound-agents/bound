import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema, getClusterGuestLayer, publishClusterGuestLayer } from "@bound/core";
import {
	checkUnkernelSupport,
	createClusterFs,
	createUnkernelExecutor,
	GuestLayerPrefetcher,
	GuestLayerStore,
	GuestLayerSync,
} from "@bound/sandbox";
import { type Logger, TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { createGuestLayerRelayReader } from "../guest-layer-relay.js";
import type { MCPClient } from "../mcp-client.js";
import { RelayProcessor } from "../relay-processor.js";

// Opt-in: boots real alpine guests (throwaway disks under tmpdir) and moves the
// layer between them over the real guest_layer_read relay (#817).
const live = process.env.BOUND_LIVE_SANDBOX_NET === "1";
const support = checkUnkernelSupport();
const dir = mkdtempSync(join(tmpdir(), "guest-layer-relay-exec-live-"));
afterAll(() => cleanupTmpDirSync(dir));

const ORIGIN = "site-origin";
const RECEIVER = "site-receiver";
const DISTRO = "alpine";
const logger: Logger = {
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {},
	isLevelEnabled: () => false,
};

test(
	"a layer captured by one executor reaches another over the relay, resuming after the origin stops mid-transfer (#817)",
	{ skip: !live || !support.supported, timeout: 600_000 },
	async () => {
		// One database stands in for the replicated state both hosts see.
		const db = new Database(":memory:");
		applySchema(db);
		const now = new Date().toISOString();
		for (const [site, name] of [
			[ORIGIN, "origin"],
			[RECEIVER, "receiver"],
		]) {
			db.run(
				`INSERT INTO hosts (site_id, host_name, version, online_at, modified_at, work_spool_capable, deleted)
				 VALUES (?, ?, '0.0.342', ?, ?, 1, 0)`,
				[site, name, now, now],
			);
		}

		const host = (
			siteId: string,
			prefetcher: GuestLayerPrefetcher | null,
			store: GuestLayerStore,
		) => {
			const stagingDir = join(dir, `staging-${siteId}`);
			mkdirSync(stagingDir);
			const sync = new GuestLayerSync({
				store,
				stagingDir,
				siteId,
				prefetcher,
				readRow: (d) => {
					const s = getClusterGuestLayer(db, d);
					return s.status === "ok" ? s.layer : null;
				},
				publishRow: (d, row) => {
					publishClusterGuestLayer(db, d, row, siteId);
				},
			});
			const executor = createUnkernelExecutor({
				clusterFs: createClusterFs({ hostName: siteId, syncEnabled: false }),
				distro: { kind: "named", name: DISTRO, offlineFallback: false },
				dataDisk: { path: join(dir, `${siteId}.kwdata`) },
				network: "deny",
				timeoutMs: 300_000,
				guestLayer: { sync, stagingDir },
			});
			return { sync, executor };
		};

		// Origin: write a program and a 1.5 MB blob into the guest root, stop the VM.
		const originStore = new GuestLayerStore(join(dir, "store-origin"));
		const a = host(ORIGIN, null, originStore);
		const made = await a.executor.exec(
			"printf '#!/bin/sh\\necho layer-ok\\n' > /usr/local/bin/hello && chmod 755 /usr/local/bin/hello && dd if=/dev/urandom of=/usr/local/bin/blob bs=1024 count=1500 2>/dev/null && sha256sum /usr/local/bin/blob",
			{ cwd: "/" },
		);
		expect(made.exitCode, made.stderr).toBe(0);
		const blobSum = made.stdout.trim().split(/\s+/)[0];
		await a.executor.dispose();
		const published = getClusterGuestLayer(db, DISTRO);
		expect(published.status).toBe("ok");
		if (published.status !== "ok") return;
		expect(published.layer.origin).toBe(ORIGIN);

		// The origin daemon answers guest_layer_read; it goes away after three answers.
		const startOrigin = () => {
			const p = new RelayProcessor(
				db,
				ORIGIN,
				new Map<string, MCPClient>(),
				null,
				logger,
				new TypedEventEmitter(),
			);
			p.setGuestLayerStore(originStore);
			return p.start(10);
		};
		let origin = startOrigin();
		let answers = 0;
		let cut = true;
		const receiverStore = new GuestLayerStore(join(dir, "store-receiver"));
		const prefetcher = new GuestLayerPrefetcher({
			store: receiverStore,
			concurrency: 1,
			bytesPerSecond: Number.POSITIVE_INFINITY,
			retryMinMs: 200,
			readerFor: (from) => {
				const relay = createGuestLayerRelayReader(
					{ db, siteId: RECEIVER, topologyRole: "hub", timeoutMs: 1_000, pollIntervalMs: 10 },
					from,
				);
				return async (req) => {
					const r = await relay(req);
					if (cut && ++answers === 3) origin.stop();
					return r;
				};
			},
		});
		const b = host(RECEIVER, prefetcher, receiverStore);
		try {
			b.sync.refresh(DISTRO);
			await prefetcher.idle(DISTRO);
			expect(prefetcher.status(DISTRO)?.state).toBe("offline");
			expect(readdirSync(receiverStore.objectsDir).some((n) => n.endsWith(".part"))).toBe(true);

			// Origin back; the scheduled retry (not a repeated request) resumes from the part file.
			cut = false;
			origin = startOrigin();
			b.sync.refresh(DISTRO);
			const until = Date.now() + 30_000;
			while (prefetcher.status(DISTRO)?.state !== "complete" && Date.now() < until) {
				await Bun.sleep(50);
				await prefetcher.idle(DISTRO);
			}
			const done = prefetcher.status(DISTRO);
			expect(done?.state, done?.error).toBe("complete");
			expect(done?.bytes ?? 0).toBeLessThan(1500 * 1024);

			const ran = await b.executor.exec("hello && sha256sum /usr/local/bin/blob", { cwd: "/" });
			expect(ran.stderr).not.toContain("failed");
			expect(ran.exitCode, ran.stderr).toBe(0);
			expect(ran.stdout).toContain("layer-ok");
			expect(ran.stdout).toContain(blobSum ?? "missing");
		} finally {
			origin.stop();
			prefetcher.stop();
			await b.executor.dispose();
			db.close();
		}
	},
);
