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

/** Runs `fn` with WebAssembly JSPI removed, restoring it afterwards. */
function withoutJspi<T>(fn: () => T): T {
	const wasm = WebAssembly as unknown as Record<string, unknown>;
	const origSuspending = wasm.Suspending;
	try {
		wasm.Suspending = undefined;
		return fn();
	} finally {
		wasm.Suspending = origSuspending;
	}
}

describe("unkernel support gate", () => {
	test.skipIf(!hostSupported)(
		"every host OS and architecture is supported when JSPI is present",
		() => {
			for (const [platform, arch] of [
				["linux", "x64"],
				["win32", "x64"],
				["darwin", "x64"],
				["darwin", "arm64"],
				["linux", "arm64"],
			] as const) {
				expect(checkUnkernelSupport(platform, arch)).toEqual({
					supported: true,
					target: `${platform}-${arch}`,
				});
			}
		},
	);

	test("target defaults to the current platform and arch", () => {
		expect(checkUnkernelSupport().target).toBe(`${process.platform}-${process.arch}`);
	});

	test("reports unsupported when WebAssembly JSPI is missing", () => {
		expect(withoutJspi(() => checkUnkernelSupport("linux", "x64"))).toEqual({
			supported: false,
			target: "linux-x64",
			reason: "the runtime lacks WebAssembly JSPI",
		});
	});

	test("exec without JSPI rejects with an explicit UnkernelUnsupportedError", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const executor = withoutJspi(() =>
			createUnkernelExecutor({ clusterFs: fs, platform: "win32", arch: "x64" }),
		);
		expect(executor.support.supported).toBe(false);
		const error = await executor.exec("echo hi").then(
			() => null,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(UnkernelUnsupportedError);
		expect((error as UnkernelUnsupportedError).code).toBe("UNKERNEL_UNSUPPORTED");
		expect((error as UnkernelUnsupportedError).target).toBe("win32-x64");
		expect((error as Error).message).toContain("win32-x64");
		expect((error as Error).message).toContain("WebAssembly JSPI");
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

	test("stages and writes back symlinks alongside files", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		await fs.writeFile("/home/user/target.txt", "hello");
		await fs.symlink("target.txt", "/home/user/link.txt");

		const guest = new MemoryFs();
		const before = await stageTreeIntoGuest(fs, "/home/user", guest);
		expect(guest.readlink("/link.txt")).toBe("target.txt");

		guest.writeLink("/guest-link.txt", "target.txt");
		const summary = await writeGuestTreeBack(fs, "/home/user", before, readGuestTree(guest));
		expect(summary.written).toEqual(["/home/user/guest-link.txt"]);
		expect(await fs.readlink("/home/user/guest-link.txt")).toBe("target.txt");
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

describe("unkernel executor lifecycle (host-independent)", () => {
	type FakeKernelOpts = {
		mounts: Record<string, { fs: MemoryFs }>;
	};
	type FakeKernel = {
		exec: (
			cmd: string,
			args: string[],
			opts?: Record<string, unknown>,
		) => Promise<{ stdout: string; stderr: string; exitCode: number | null }>;
		stop: () => void;
		exited: Promise<void>;
	};

	function fakeLoader(createKernel: (opts: FakeKernelOpts) => Promise<FakeKernel>) {
		return async () =>
			({
				MemoryFs,
				createKernel,
			}) as unknown as typeof import("unkernel");
	}

	test("returns aborted immediately when AbortSignal is already aborted", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		let called = false;
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			platform: "linux",
			arch: "arm64",
			loadModule: fakeLoader(async () => {
				called = true;
				throw new Error("should not boot");
			}),
		});
		const controller = new AbortController();
		controller.abort();
		const res = await executor.exec("echo hi", { signal: controller.signal });
		expect(called).toBe(false);
		expect(res).toEqual({
			stdout: "",
			stderr: "unkernel: aborted before start\n",
			exitCode: 130,
			timedOut: false,
			aborted: true,
		});
	});

	test("runs a command, syncs mounts back, and tears down cleanly", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		await fs.writeFile("/home/user/in.txt", "hi");
		let stopped = false;
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			platform: "linux",
			arch: "arm64",
			loadModule: fakeLoader(async ({ mounts }) => {
				let resolveExit!: () => void;
				const exited = new Promise<void>((r) => {
					resolveExit = r;
				});
				return {
					exec: async (_cmd, args) => {
						expect(args[3]).toBe("echo ok");
						mounts["/home/user"]?.fs.writeFile("/out.txt", "written");
						return { stdout: "ok\n", stderr: "", exitCode: 0 };
					},
					stop: () => {
						stopped = true;
						resolveExit();
					},
					exited,
				};
			}),
		});
		const res = await executor.exec("echo ok");
		expect(stopped).toBe(true);
		expect(res).toEqual({
			stdout: "ok\n",
			stderr: "",
			exitCode: 0,
			timedOut: false,
			aborted: false,
		});
		expect(await fs.readFile("/home/user/out.txt")).toBe("written");
	});

	test("surfaces boot failure and exec failure as exit code 126", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const bootFail = createUnkernelExecutor({
			clusterFs: fs,
			platform: "linux",
			arch: "arm64",
			loadModule: fakeLoader(async () => {
				throw new Error("boom-boot");
			}),
		});
		const r1 = await bootFail.exec("echo hi");
		expect(r1).toEqual({
			stdout: "",
			stderr: "unkernel: boot failed: boom-boot\n",
			exitCode: 126,
			timedOut: false,
			aborted: false,
		});

		const execFail = createUnkernelExecutor({
			clusterFs: fs,
			platform: "linux",
			arch: "arm64",
			loadModule: fakeLoader(async () => ({
				exec: async () => {
					throw "boom-exec";
				},
				stop: () => {},
				exited: Promise.resolve(),
			})),
		});
		const r2 = await execFail.exec("echo hi");
		expect(r2).toEqual({
			stdout: "",
			stderr: "unkernel: boom-exec\n",
			exitCode: 126,
			timedOut: false,
			aborted: false,
		});
	});

	test("watchdog reclaims a late-booting VM and an active exec", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		let lateStopped = false;
		let resolveBoot!: (vm: FakeKernel) => void;
		const slowBoot = createUnkernelExecutor({
			clusterFs: fs,
			platform: "linux",
			arch: "arm64",
			loadModule: fakeLoader(
				() =>
					new Promise<FakeKernel>((resolve) => {
						resolveBoot = resolve;
					}),
			),
		});
		const rBoot = await slowBoot.exec("echo hi", { timeoutMs: 25 });
		expect(rBoot.timedOut).toBe(true);
		expect(rBoot.exitCode).toBe(UNKERNEL_TIMEOUT_EXIT_CODE);
		resolveBoot({
			exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
			stop: () => {
				lateStopped = true;
			},
			exited: Promise.resolve(),
		});
		await new Promise((r) => setTimeout(r, 10));
		expect(lateStopped).toBe(true);

		let execStopped = false;
		const slowExec = createUnkernelExecutor({
			clusterFs: fs,
			platform: "linux",
			arch: "arm64",
			loadModule: fakeLoader(async () => ({
				exec: () => new Promise(() => {}),
				stop: () => {
					execStopped = true;
				},
				exited: Promise.resolve(),
			})),
		});
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 20);
		const rAbort = await slowExec.exec("sleep 30", { signal: controller.signal });
		expect(execStopped).toBe(true);
		expect(rAbort.aborted).toBe(true);
		expect(rAbort.exitCode).toBe(130);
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
