import Database from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { applySchema } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { MemoryFs } from "unkernel";
import { createClusterFs, snapshotWorkspace } from "../cluster-fs";
import { persistWorkspaceChanges } from "../fs-persist";
import { createSandbox } from "../sandbox-factory";
import { loadUnkernelKernel, UNKERNEL_WASM_PATH } from "../unkernel/assets";
import {
	checkUnkernelSupport,
	createUnkernelExecutor,
	UNKERNEL_TIMEOUT_EXIT_CODE,
	UnkernelUnsupportedError,
} from "../unkernel/executor";
import {
	readGuestTree,
	stageTreeIntoGuest,
	writeGuestTreeBack,
} from "../unkernel/workspace-bridge";

const hostSupported = checkUnkernelSupport().supported;

describe("unkernel support gate", () => {
	test("x64 and win32 targets are reported unsupported", () => {
		expect(checkUnkernelSupport("linux", "x64")).toMatchObject({
			supported: false,
			target: "linux-x64",
		});
		expect(checkUnkernelSupport("win32", "arm64")).toMatchObject({
			supported: false,
			target: "win32-arm64",
		});
		expect(checkUnkernelSupport("darwin", "x64").supported).toBe(false);
	});

	test("exec on an unsupported target rejects with an explicit UnkernelUnsupportedError", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const executor = createUnkernelExecutor({ clusterFs: fs, platform: "win32", arch: "x64" });
		expect(executor.support.supported).toBe(false);
		const error = await executor.exec("echo hi").then(
			() => null,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(UnkernelUnsupportedError);
		expect((error as UnkernelUnsupportedError).code).toBe("UNKERNEL_UNSUPPORTED");
		expect((error as Error).message).toContain("win32-x64");
	});

	test("memory and timeout bounds are validated", () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		expect(() => createUnkernelExecutor({ clusterFs: fs, memoryMiB: 16 })).toThrow(RangeError);
		expect(() => createUnkernelExecutor({ clusterFs: fs, memoryMiB: 1 << 20 })).toThrow(RangeError);
		expect(() => createUnkernelExecutor({ clusterFs: fs, timeoutMs: 0 })).toThrow(RangeError);
		const executor = createUnkernelExecutor({ clusterFs: fs });
		expect(executor.memoryMiB).toBe(256);
		expect(executor.network).toBe("deny");
	});
});

describe("createSandbox executor selection", () => {
	test("just-bash is the default and adds no Linux executor", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const sandbox = await createSandbox({ clusterFs: fs, commands: [] });
		expect(sandbox.linuxExecutor).toBeNull();
	});

	test('executor: "unkernel" opts in alongside just-bash', async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const sandbox = await createSandbox({
			clusterFs: fs,
			commands: [],
			executor: "unkernel",
			unkernel: { memoryMiB: 128 },
		});
		expect(sandbox.linuxExecutor?.kind).toBe("unkernel");
		expect(sandbox.linuxExecutor?.memoryMiB).toBe(128);
		expect((await sandbox.bash.exec("echo still-just-bash")).stdout).toBe("still-just-bash\n");
	});
});

describe("unkernel kernel asset", () => {
	test("the embedded asset resolves to a readable wasm module", () => {
		expect(UNKERNEL_WASM_PATH.endsWith(".wasm")).toBe(true);
		expect(existsSync(UNKERNEL_WASM_PATH)).toBe(true);
		const bytes = loadUnkernelKernel();
		expect([...bytes.subarray(0, 4)]).toEqual([0x00, 0x61, 0x73, 0x6d]);
	});

	test("each load returns an independent copy (worker boots transfer the buffer)", () => {
		const a = loadUnkernelKernel();
		const b = loadUnkernelKernel();
		expect(a.buffer).not.toBe(b.buffer);
		a[0] = 0xff;
		expect(loadUnkernelKernel()[0]).toBe(0x00);
	});
});

describe("ClusterFs ↔ guest workspace bridge", () => {
	test("stages a tree and writes back only the guest's changes", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		await fs.writeFile("/home/user/keep.txt", "keep");
		await fs.writeFile("/home/user/edit.txt", "old");
		await fs.writeFile("/home/user/gone/x.txt", "x");
		await fs.writeFile("/home/user/bin.dat", new Uint8Array([0, 255, 1]));

		const guest = new MemoryFs();
		const before = await stageTreeIntoGuest(fs, "/home/user", guest);
		expect(guest.readText("/keep.txt")).toBe("keep");
		expect([...guest.readFile("/bin.dat")]).toEqual([0, 255, 1]);

		guest.writeFile("/edit.txt", "new");
		guest.rm("/gone", { recursive: true });
		guest.writeFile("/made/deep.txt", "deep");

		const summary = await writeGuestTreeBack(fs, "/home/user", before, readGuestTree(guest));
		expect(summary.written.sort()).toEqual(["/home/user/edit.txt", "/home/user/made/deep.txt"]);
		expect(summary.removed).toEqual(["/home/user/gone"]);
		expect(await fs.readFile("/home/user/edit.txt")).toBe("new");
		expect(await fs.readFile("/home/user/made/deep.txt")).toBe("deep");
		expect(await fs.exists("/home/user/gone")).toBe(false);
		expect(await fs.readFile("/home/user/keep.txt")).toBe("keep");
	});

	test("an untouched guest tree causes no ClusterFs mutation", async () => {
		const result = createClusterFs({
			hostName: "t",
			syncEnabled: false,
			db: new Database(":memory:"),
			siteId: "s",
		});
		await result.fs.writeFile("/home/user/a.txt", "a");
		const guest = new MemoryFs();
		const before = await stageTreeIntoGuest(result.fs, "/home/user", guest);
		const version = result.getMutationVersion();
		const summary = await writeGuestTreeBack(result.fs, "/home/user", before, readGuestTree(guest));
		expect(summary).toEqual({ written: [], removed: [] });
		expect(result.getMutationVersion()).toBe(version);
	});
});

describe.skipIf(!hostSupported)("unkernel executor (live guest)", () => {
	let db: Database;
	let eventBus: TypedEventEmitter;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		eventBus = new TypedEventEmitter();
	});

	test("runs a command and round-trips /home/user and /tmp with OCC persistence", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		await fs.writeFile("/home/user/in.txt", "from-cluster\n");
		await fs.writeFile("/home/user/old.txt", "old\n");
		await fs.mkdir("/tmp", { recursive: true });
		await fs.writeFile("/tmp/seed.txt", "seed\n");
		const pre = await snapshotWorkspace(fs);

		const executor = createUnkernelExecutor({ clusterFs: fs });
		const result = await executor.exec(
			"cat in.txt /tmp/seed.txt; uname -m; pwd; echo guest > out.txt; rm old.txt; printf '\\000\\377' > bin.dat; echo t > /tmp/new.txt; rm /tmp/seed.txt",
		);
		expect(result).toMatchObject({ exitCode: 0, timedOut: false, aborted: false, stderr: "" });
		expect(result.stdout).toBe("from-cluster\nseed\naarch64\n/home/user\n");

		expect(await fs.readFile("/home/user/out.txt")).toBe("guest\n");
		expect(await fs.exists("/home/user/old.txt")).toBe(false);
		expect([...(await fs.readFileBuffer("/home/user/bin.dat"))]).toEqual([0, 255]);
		expect(await fs.readFile("/tmp/new.txt")).toBe("t\n");
		expect(await fs.exists("/tmp/seed.txt")).toBe(false);

		// The guest's writes flow through the ordinary OCC persist path.
		const post = await snapshotWorkspace(fs);
		const persisted = await persistWorkspaceChanges(db, "site", pre, post, eventBus, undefined, fs);
		expect(persisted.ok).toBe(true);
		const rows = db.query("SELECT path, content, deleted FROM files ORDER BY path").all() as Array<{
			path: string;
			content: string;
			deleted: number;
		}>;
		expect(rows.find((r) => r.path === "/home/user/out.txt")?.content).toBe("guest\n");
	}, 60_000);

	test("honours cwd under the synced /tmp and passes env and stdin", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		await fs.mkdir("/tmp/work", { recursive: true });
		await fs.writeFile("/tmp/work/f.txt", "f\n");
		const executor = createUnkernelExecutor({ clusterFs: fs });
		const result = await executor.exec('pwd; cat f.txt; echo "$GREETING"; cat', {
			cwd: "/tmp/work",
			env: { GREETING: "hi" },
			stdin: "piped\n",
		});
		expect(result.stdout).toBe("/tmp/work\nf\nhi\npiped\n");
	}, 60_000);

	test("the guest has no network device beyond loopback", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const executor = createUnkernelExecutor({ clusterFs: fs });
		const result = await executor.exec("ls /sys/class/net");
		expect(result.stdout.trim()).toBe("lo");
	}, 60_000);

	test("the watchdog tears down a spinning guest and the next exec boots clean", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const executor = createUnkernelExecutor({ clusterFs: fs });
		const started = performance.now();
		const spin = await executor.exec("echo partial > /home/user/p.txt; while :; do :; done", {
			timeoutMs: 1_500,
		});
		expect(spin.timedOut).toBe(true);
		expect(spin.exitCode).toBe(UNKERNEL_TIMEOUT_EXIT_CODE);
		expect(performance.now() - started).toBeLessThan(10_000);
		expect(await fs.readFile("/home/user/p.txt")).toBe("partial\n");

		const next = await executor.exec("echo alive");
		expect(next.stdout).toBe("alive\n");
	}, 60_000);

	test("an AbortSignal cancels the command and tears the VM down", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const executor = createUnkernelExecutor({ clusterFs: fs });
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 500);
		const result = await executor.exec("sleep 30", { signal: controller.signal });
		expect(result.aborted).toBe(true);
		expect(result.exitCode).toBe(130);
	}, 60_000);

	test("guest memory is fixed at the configured size", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const executor = createUnkernelExecutor({ clusterFs: fs, memoryMiB: 128 });
		const result = await executor.exec("head -1 /proc/meminfo");
		const kib = Number(/MemTotal:\s+(\d+)/.exec(result.stdout)?.[1]);
		expect(kib).toBeGreaterThan(64 * 1024);
		expect(kib).toBeLessThanOrEqual(128 * 1024);
	}, 60_000);
});
