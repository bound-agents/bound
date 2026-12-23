import { expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { createClusterFs } from "../cluster-fs";
import { checkUnkernelSupport, createUnkernelExecutor } from "../unkernel/executor";

// #817 acceptance: install bun and node once, reboot the guest, and both run
// without network. Downloads both runtimes.
// Run with BOUND_LIVE_SANDBOX_NET=1 bun test packages/sandbox/src/__tests__/unkernel-runtime-persistence.integration.test.ts
const live = process.env.BOUND_LIVE_SANDBOX_NET === "1";
const support = checkUnkernelSupport();

test(
	"bun and node installed once survive a reboot and run offline (#817)",
	{ skip: !live || !support.supported, timeout: 900_000 },
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "unkernel-runtime-"));
		const executor = createUnkernelExecutor({
			clusterFs: createClusterFs({ hostName: "test", syncEnabled: false }),
			distro: { kind: "named", name: "alpine" },
			dataDisk: { path: join(dir, "root.kwdata") },
			network: "allow",
			timeoutMs: 600_000,
			memoryMiB: 512,
		});
		try {
			// No implicit download: the shims are off PATH.
			const absent = await executor.exec("command -v bun || echo none");
			expect(absent.stdout.trim()).toBe("none");

			const install = await executor.exec(
				"/usr/lib/kw/bin/bun --version && /usr/lib/kw/bin/node --version",
			);
			expect(install.exitCode, install.stderr).toBe(0);

			// Reboot with no network device at all.
			await executor.setNetwork("deny");
			await executor.dispose();
			const after = await executor.exec("bun --version && node --version && df -h /");
			expect(after.exitCode, after.stderr).toBe(0);
			expect(after.stdout).toMatch(/^\d+\.\d+\.\d+\nv\d+\.\d+\.\d+\n/);
			expect(executor.bootCount).toBe(2);
			console.info(after.stdout);
		} finally {
			await executor.dispose();
			cleanupTmpDirSync(dir);
		}
	},
);
