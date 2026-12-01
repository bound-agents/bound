import { describe, expect, test } from "bun:test";
import { InMemoryFs } from "just-bash";

import { createClusterFs } from "../cluster-fs";
import { createSandbox, type SandboxConfig } from "../sandbox-factory";

describe("Sandbox Factory", () => {
	test("executes simple echo command and returns output", async () => {
		const config: SandboxConfig = {
			clusterFs: createClusterFs({ hostName: "localhost", syncEnabled: true }),
			commands: [],
		};

		const sandbox = await createSandbox(config);
		const result = await sandbox.bash.exec("echo hello");

		expect(result.stdout).toContain("hello");
		expect(result.exitCode).toBe(0);
	});

	test("executes command with pipes correctly", async () => {
		const config: SandboxConfig = {
			clusterFs: createClusterFs({ hostName: "localhost", syncEnabled: true }),
			commands: [],
		};

		const sandbox = await createSandbox(config);
		const result = await sandbox.bash.exec("echo 'hello world' | grep world");

		expect(result.stdout).toContain("world");
		expect(result.exitCode).toBe(0);
	});

	test("checkMemoryThreshold returns correct initial state", async () => {
		const config: SandboxConfig = {
			clusterFs: createClusterFs({ hostName: "localhost", syncEnabled: true }),
			commands: [],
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
		const config: SandboxConfig = {
			clusterFs: fs,
			commands: [],
			memoryThresholdBytes: 100,
		};

		const sandbox = await createSandbox(config);

		// Write file through the filesystem (which is tracked)
		await fs.writeFile("/home/user/test.txt", "hello world");
		const result = sandbox.checkMemoryThreshold();

		expect(result.usageBytes).toBe(Buffer.byteLength("hello world"));
		expect(result.overThreshold).toBe(false);
	});

	test("memory tracker detects when threshold is exceeded", async () => {
		const fs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		const config: SandboxConfig = {
			clusterFs: fs,
			commands: [],
			memoryThresholdBytes: 10, // Very low threshold
		};

		const sandbox = await createSandbox(config);

		// Write enough data to exceed threshold
		await fs.writeFile("/home/user/test.txt", "this is more than 10 bytes");
		const result = sandbox.checkMemoryThreshold();

		expect(result.overThreshold).toBe(true);
		expect(result.usageBytes).toBeGreaterThan(10);
	});
});

describe("Sandbox exec seam — read-only redirect targets", () => {
	test("a redirect into a read-only mount fails the command instead of rejecting exec", async () => {
		const clusterFs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		const readOnly = new InMemoryFs();
		await readOnly.writeFile("/a.txt", "a");
		const erofs = (op: string, path: string) =>
			Object.assign(new Error(`EROFS: read-only file system, ${op} '/ro${path}'`), {
				code: "EROFS",
			});
		readOnly.writeFile = async (path: string) => {
			throw erofs("write", path);
		};
		readOnly.appendFile = async (path: string) => {
			throw erofs("append", path);
		};
		clusterFs.mount("/ro", readOnly);
		const sandbox = await createSandbox({ clusterFs, commands: [] });

		for (const script of ["echo hi > /ro/x.txt", "echo hi >> /ro/a.txt", "echo hi &> /ro/x.txt"]) {
			const result = await sandbox.bash.exec(script);
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain("EROFS: read-only file system");
		}
		const nested = await sandbox.bash.exec("bash -c 'echo hi > /ro/x.txt'; echo after");
		expect(nested.stdout).toBe("after\n");

		const ok = await sandbox.bash.exec("cat /ro/a.txt");
		expect(ok.stdout).toBe("a");
	});

	test("errors other than write refusals still reject exec", async () => {
		const clusterFs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		const broken = new InMemoryFs();
		broken.writeFile = async () => {
			throw Object.assign(new Error("EIO: boom"), { code: "EIO" });
		};
		clusterFs.mount("/broken", broken);
		const sandbox = await createSandbox({ clusterFs, commands: [] });
		await expect(sandbox.bash.exec("echo hi > /broken/x")).rejects.toThrow("EIO: boom");
	});
});
