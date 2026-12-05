import { describe, expect, test } from "bun:test";
import { createClusterFs } from "../cluster-fs";
import { createSandbox, type SandboxConfig } from "../sandbox-factory";
import { checkUnkernelSupport } from "../unkernel/executor";

const hostSupported = checkUnkernelSupport().supported;

describe("Sandbox Factory", () => {
	test("exposes the unkernel executor as the only shell", async () => {
		const sandbox = await createSandbox({
			clusterFs: createClusterFs({ hostName: "localhost", syncEnabled: false }),
			unkernel: { memoryMiB: 128 },
		});
		try {
			expect(sandbox.executor.kind).toBe("unkernel");
			expect(sandbox.executor.memoryMiB).toBe(128);
			expect(sandbox.executor.network).toBe("deny");
			expect(sandbox.executor.warm).toBe(false);
			expect("bash" in sandbox).toBe(false);
		} finally {
			await sandbox.dispose();
		}
	});

	test("forwards commandDefinitions only together with a commandContext", async () => {
		const def = {
			name: "probe",
			description: "probe",
			args: [],
			handler: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
		};
		const clusterFs = createClusterFs({ hostName: "localhost", syncEnabled: false });
		const withCtx = await createSandbox({
			clusterFs,
			commandDefinitions: [def],
			commandContext: {} as never,
		});
		const withoutCtx = await createSandbox({ clusterFs, commandDefinitions: [def] });
		try {
			expect(withCtx.executor.commandNames).toEqual(["probe"]);
			expect(withoutCtx.executor.commandNames).toEqual([]);
		} finally {
			await withCtx.dispose();
			await withoutCtx.dispose();
		}
	});

	test.skipIf(!hostSupported)("runs a shell command in the guest", async () => {
		const sandbox = await createSandbox({
			clusterFs: createClusterFs({ hostName: "localhost", syncEnabled: false }),
		});
		try {
			const result = await sandbox.executor.exec("echo 'hello world' | grep world");
			expect(result.stdout).toBe("hello world\n");
			expect(result.exitCode).toBe(0);
		} finally {
			await sandbox.dispose();
		}
	});

	test("checkMemoryThreshold returns correct initial state", async () => {
		const config: SandboxConfig = {
			clusterFs: createClusterFs({ hostName: "localhost", syncEnabled: true }),
			memoryThresholdBytes: 1024,
		};
		const sandbox = await createSandbox(config);
		const result = sandbox.checkMemoryThreshold();
		expect(result.overThreshold).toBe(false);
		expect(result.usageBytes).toBe(0);
		expect(result.thresholdBytes).toBe(1024);
	});

	test("memory tracker updates on file writes via sandbox", async () => {
		const fs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		const sandbox = await createSandbox({ clusterFs: fs, memoryThresholdBytes: 100 });
		await fs.writeFile("/home/user/test.txt", "hello world");
		const result = sandbox.checkMemoryThreshold();
		expect(result.usageBytes).toBe(Buffer.byteLength("hello world"));
		expect(result.overThreshold).toBe(false);
	});

	test("memory tracker detects when threshold is exceeded", async () => {
		const fs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		const sandbox = await createSandbox({ clusterFs: fs, memoryThresholdBytes: 10 });
		await fs.writeFile("/home/user/test.txt", "this is more than 10 bytes");
		const result = sandbox.checkMemoryThreshold();
		expect(result.overThreshold).toBe(true);
		expect(result.usageBytes).toBeGreaterThan(10);
	});

	test("the URL filter follows allowedUrlPrefixes", async () => {
		const sandbox = await createSandbox({
			clusterFs: createClusterFs({ hostName: "localhost", syncEnabled: false }),
			allowedUrlPrefixes: ["https://ok.example/"],
		});
		expect(sandbox.urlFilter.isAllowed("https://ok.example/x")).toBe(true);
		expect(sandbox.urlFilter.isAllowed("https://other.example/")).toBe(false);
	});
});
