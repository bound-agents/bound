import { afterAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { createClusterFs } from "../cluster-fs";
import { checkUnkernelSupport, createUnkernelExecutor } from "../unkernel/executor";
import { GuestLayerStore } from "../unkernel/guest-layer/store";
import { type GuestLayerRow, GuestLayerSync } from "../unkernel/guest-layer/sync";

// Opt-in: boots real alpine guests through the live executor wiring (#817 slice 6).
const live = process.env.BOUND_LIVE_SANDBOX_NET === "1";
const support = checkUnkernelSupport();
const dir = mkdtempSync(join(tmpdir(), "guest-layer-exec-live-"));
afterAll(() => cleanupTmpDirSync(dir));

test(
	"a package installed on one executor's disk runs on another executor's fresh disk, offline (#817)",
	{ skip: !live || !support.supported, timeout: 600_000 },
	async () => {
		// Each host has its own store and state; B gets A's objects as a fetch would.
		let row: GuestLayerRow | null = null;
		const executorFor = (name: string, network: "allow" | "deny") => {
			const store = new GuestLayerStore(join(dir, `store-${name}`));
			const stagingDir = join(dir, `staging-${name}`);
			mkdirSync(stagingDir);
			const sync = new GuestLayerSync({
				store,
				stagingDir,
				siteId: name,
				readRow: () => row,
				publishRow: (_d, r) => {
					row = r;
				},
			});
			return createUnkernelExecutor({
				clusterFs: createClusterFs({ hostName: name, syncEnabled: false }),
				distro: { kind: "named", name: "alpine", offlineFallback: false },
				dataDisk: { path: join(dir, `${name}.kwdata`) },
				network,
				timeoutMs: 300_000,
				guestLayer: { sync, stagingDir },
			});
		};

		const a = executorFor("a", "allow");
		const installed = await a.exec("apk add --no-cache jq >/dev/null && jq --version", {
			cwd: "/",
		});
		expect(installed.exitCode, installed.stderr).toBe(0);
		await a.dispose();
		expect(row).not.toBeNull();
		expect((row as unknown as GuestLayerRow).origin).toBe("a");

		cpSync(join(dir, "store-a", "objects"), join(dir, "store-b", "objects"), { recursive: true });
		const b = executorFor("b", "deny");
		const ran = await b.exec("jq --version", { cwd: "/" });
		await b.dispose();
		expect(ran.stderr).not.toContain("failed");
		expect(ran.exitCode, ran.stderr).toBe(0);
		expect(ran.stdout).toContain("jq-");
	},
);
