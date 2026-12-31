import Database from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { applySchema } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { MemoryFs, wispBackend } from "unkernel";
import { createClusterFs, snapshotWorkspace } from "../cluster-fs";
import { persistWorkspaceChanges } from "../fs-persist";
import { createSandbox } from "../sandbox-factory";
import {
	isCompiledUnkernelRuntime,
	loadUnkernelKernel,
	UNKERNEL_DEFAULT_RELEASE_URL,
	UNKERNEL_VERSION,
	UNKERNEL_WASM_PATH,
} from "../unkernel/assets";
import {
	checkUnkernelSupport,
	createUnkernelExecutor,
	metadataBlockedNotice,
	UNKERNEL_TIMEOUT_EXIT_CODE,
	UnkernelUnsupportedError,
} from "../unkernel/executor";
import {
	readGuestTree,
	stageTreeIntoGuest,
	syncHostTreeIntoGuest,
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

describe("createSandbox executor", () => {
	test("createSandbox builds the unkernel executor with the given tuning", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const sandbox = await createSandbox({ clusterFs: fs, unkernel: { memoryMiB: 128 } });
		try {
			expect(sandbox.executor.kind).toBe("unkernel");
			expect(sandbox.executor.memoryMiB).toBe(128);
		} finally {
			await sandbox.dispose();
		}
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

	test("exposes package version, release URL, and compiled-runtime detection", () => {
		expect(UNKERNEL_VERSION.length).toBeGreaterThan(0);
		expect(UNKERNEL_DEFAULT_RELEASE_URL).toBe(
			`https://github.com/pithings/unkernel/releases/download/v${UNKERNEL_VERSION}/`,
		);
		expect(isCompiledUnkernelRuntime(UNKERNEL_WASM_PATH)).toBe(false);
		expect(isCompiledUnkernelRuntime("/$bunfs/root/unkernel-abc.wasm")).toBe(true);
		expect(isCompiledUnkernelRuntime("B:/~BUN/root/unkernel-abc.wasm")).toBe(true);
		expect(isCompiledUnkernelRuntime("B:\\~BUN\\root\\unkernel-abc.wasm")).toBe(true);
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
		expect(summary).toMatchObject({ written: [], removed: [] });
		expect(result.getMutationVersion()).toBe(version);
	});

	test("a host sync touches only the paths the host changed", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		await fs.writeFile("/home/user/same.txt", "same");
		await fs.writeFile("/home/user/edit.txt", "old");
		await fs.writeFile("/home/user/gone/x.txt", "x");
		await fs.writeFile("/home/user/t.txt", "t");
		await fs.symlink("t.txt", "/home/user/link");
		await fs.writeFile("/home/user/kind", "file");
		const guest = new MemoryFs();
		const synced = await stageTreeIntoGuest(fs, "/home/user", guest);

		const untouched = await syncHostTreeIntoGuest(fs, "/home/user", guest, synced);
		expect(untouched.applied).toBe(0);

		const writes: string[] = [];
		const original = guest.writeFile.bind(guest);
		guest.writeFile = (path, content, opts) => {
			writes.push(path);
			original(path, content, opts);
		};
		await fs.writeFile("/home/user/edit.txt", "new");
		await fs.rm("/home/user/gone", { recursive: true });
		await fs.writeFile("/home/user/made/deep.txt", "deep");
		await fs.rm("/home/user/link");
		await fs.symlink("same.txt", "/home/user/link");
		await fs.rm("/home/user/kind");
		await fs.mkdir("/home/user/kind");
		const changed = await syncHostTreeIntoGuest(fs, "/home/user", guest, untouched.synced);
		expect(changed.applied).toBeGreaterThan(0);
		expect(writes.sort()).toEqual(["/edit.txt", "/made/deep.txt"]);
		expect(guest.readText("/edit.txt")).toBe("new");
		expect(guest.exists("/gone")).toBe(false);
		expect(guest.readlink("/link")).toBe("same.txt");
		expect(guest.stat("/kind")?.type).toBe("dir");

		// A guest-side symlink retarget writes back over the existing link.
		guest.rm("/link");
		guest.writeLink("/link", "edit.txt");
		await writeGuestTreeBack(fs, "/home/user", changed.synced, readGuestTree(guest));
		expect(await fs.readlink("/home/user/link")).toBe("edit.txt");
	});

	test("staging and host syncs carry file mtimes into the guest (#675)", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const old = new Date("2026-01-02T03:04:05.000Z");
		await fs.writeFile("/home/user/old.txt", "old");
		await fs.utimes("/home/user/old.txt", old, old);

		const guest = new MemoryFs();
		const synced = await stageTreeIntoGuest(fs, "/home/user", guest);
		expect(guest.stat("/old.txt")?.mtimeMs).toBe(old.getTime());

		const later = new Date("2026-02-03T04:05:06.000Z");
		await fs.writeFile("/home/user/new.txt", "new");
		await fs.utimes("/home/user/new.txt", later, later);
		await syncHostTreeIntoGuest(fs, "/home/user", guest, synced);
		expect(guest.stat("/new.txt")?.mtimeMs).toBe(later.getTime());
		expect(guest.stat("/old.txt")?.mtimeMs).toBe(old.getTime());
	});

	test("a host root that is missing stages and syncs as an empty tree", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const guest = new MemoryFs();
		const synced = await stageTreeIntoGuest(fs, "/nope", guest);
		expect(synced.size).toBe(0);
		await fs.writeFile("/nope/a.txt", "a");
		const sync = await syncHostTreeIntoGuest(fs, "/nope", guest, synced);
		expect(sync.applied).toBe(1);
		expect(guest.readText("/a.txt")).toBe("a");
	});
});

describe("unkernel executor lifecycle (host-independent)", () => {
	type FakeKernelOpts = {
		mounts: Record<string, { fs: MemoryFs }>;
	};
	type FakeExec = (
		cmd: string,
		args: string[],
		opts?: Record<string, unknown>,
	) => Promise<{ stdout: string; stderr: string; exitCode: number | null }>;
	type FakeKernel = {
		exec: FakeExec;
		stop: () => void;
		exited: Promise<{ reason: string }>;
	};

	function fakeLoader(createKernel: (opts: FakeKernelOpts) => Promise<FakeKernel>) {
		return async () =>
			({
				MemoryFs,
				createKernel,
			}) as unknown as typeof import("unkernel");
	}

	/** A fake VM whose `exited` settles on stop() or crash(). */
	function fakeVm(exec: FakeExec) {
		let resolveExit!: (r: { reason: string }) => void;
		const state = { stops: 0 };
		const vm: FakeKernel = {
			exec,
			stop: () => {
				state.stops++;
				resolveExit({ reason: "stopped" });
			},
			exited: new Promise((r) => {
				resolveExit = r;
			}),
		};
		return { vm, state, crash: (reason: string) => resolveExit({ reason }) };
	}

	const ok = async () => ({ stdout: "ok\n", stderr: "", exitCode: 0 });

	/** Write through the 9p-facing Fs methods, as a guest does (fires onChange). */
	async function guestWrite(guest: MemoryFs | undefined, path: string, text: string) {
		if (!guest) throw new Error("no mount");
		const file = await guest.create(path, 0o644);
		await file.write?.(0, new TextEncoder().encode(text));
		await file.close?.();
	}
	const base = { platform: "linux", arch: "arm64" } as const;
	/** Network policies apply to distro images; the base system never gets a NIC (#728). */
	const imageRoot = { kind: "file", path: UNKERNEL_WASM_PATH } as const;

	test("returns aborted immediately when AbortSignal is already aborted", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		let called = false;
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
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

	test("a signal aborted while the command is queued never runs it", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		let release!: () => void;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const ran: string[] = [];
		const fake = fakeVm(async (_c, args) => {
			ran.push(String(args[3]));
			if (args[3] === "first") await gate;
			return { stdout: "", stderr: "", exitCode: 0 };
		});
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			loadModule: fakeLoader(async () => fake.vm),
		});
		const first = executor.exec("first");
		const controller = new AbortController();
		const second = executor.exec("second", { signal: controller.signal });
		controller.abort();
		release();
		expect((await first).exitCode).toBe(0);
		expect((await second).stderr).toBe("unkernel: aborted before start\n");
		expect(ran).toEqual(["first"]);
		await executor.dispose();
	});

	test("network defaults to deny and boots with no net device; allow boots over the guarded wisp relay", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const bootNets: unknown[] = [];
		const boot = (network?: "allow" | "deny") =>
			createUnkernelExecutor({
				clusterFs: fs,
				...base,
				distro: imageRoot,
				...(network ? { network } : {}),
				loadModule: fakeLoader(async (opts) => {
					bootNets.push((opts as unknown as { net?: unknown }).net);
					return fakeVm(ok).vm;
				}),
			});
		const jailed = boot();
		expect(jailed.network).toBe("deny");
		await jailed.exec("true");
		await jailed.dispose();
		const open = boot("allow");
		expect(open.network).toBe("allow");
		await open.exec("true");
		await open.dispose();
		expect(bootNets[0]).toBeUndefined();
		expect((bootNets[1] as { backend: { kind: string } }).backend.kind).toBe("wisp");
		expect(() =>
			createUnkernelExecutor({ clusterFs: fs, network: "open" as unknown as "allow" }),
		).toThrow(TypeError);
	});

	test("an allowedHosts policy boots over wisp to a per-VM relay that closes with the VM (#551)", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const bootNets: Array<{ kind: string; backend: { kind: string; servers?: string } }> = [];
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			distro: imageRoot,
			network: { allowedHosts: ["api.github.com"] },
			loadModule: fakeLoader(async (opts) => {
				bootNets.push((opts as unknown as { net: (typeof bootNets)[number] }).net);
				return fakeVm(ok).vm;
			}),
		});
		expect(executor.network).toEqual({ allowedHosts: ["api.github.com"] });
		await executor.exec("true");
		const net = bootNets[0];
		expect(net?.kind).toBe("net");
		expect(net?.backend.kind).toBe("wisp");
		const url = net?.backend.servers as string;
		expect(url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/[0-9a-f-]+$/);
		const httpUrl = url.replace(/^ws/, "http");
		expect((await fetch(httpUrl)).status).toBe(426);

		// The same list in another order keeps the warm VM; a new list reboots it.
		await executor.setNetwork({ allowedHosts: ["api.github.com", "api.github.com"] });
		expect(executor.warm).toBe(true);
		await executor.setNetwork({ allowedHosts: ["example.com"] });
		expect(executor.warm).toBe(false);
		await expect(fetch(httpUrl)).rejects.toThrow();

		expect(() => executor.setNetwork({ allowedHosts: [] })).toThrow(TypeError);
		expect(() =>
			createUnkernelExecutor({
				clusterFs: fs,
				network: { allowedHosts: [1] } as unknown as { allowedHosts: string[] },
			}),
		).toThrow(TypeError);
		await executor.dispose();
	});

	test("a cloud metadata connect is refused under allow and reported on that command's stderr only", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		let relayUrl = "";
		const reported: string[] = [];
		const connectFromGuest = (host: string) =>
			new Promise<string>((resolve) => {
				const backend = wispBackend(relayUrl);
				backend.connect(
					{ host, port: 80 },
					{
						onConnect: () => {},
						onData: () => {},
						onEnd: () => {},
						onDrain: () => {},
						onClose: (e: Error | null) => {
							backend.close();
							resolve(e?.message ?? "");
						},
					},
				);
			});
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			distro: imageRoot,
			network: "allow",
			onNetworkBlocked: (host, port, reason) => reported.push(`${host}:${port}:${reason}`),
			loadModule: fakeLoader(async (opts) => {
				relayUrl = (opts as unknown as { net: { backend: { servers: string } } }).net.backend
					.servers;
				return fakeVm(async (_c, args) => {
					if (String(args[3]).includes("imds")) {
						const message = await connectFromGuest("::ffff:169.254.169.254");
						return { stdout: "", stderr: `curl: ${message}\n`, exitCode: 7 };
					}
					return { stdout: "ok\n", stderr: "", exitCode: 0 };
				}).vm;
			}),
		});
		const blocked = await executor.exec("curl imds");
		expect(blocked.exitCode).toBe(7);
		expect(blocked.stderr).toContain("blocked by the proxy");
		expect(blocked.stderr).toContain(metadataBlockedNotice("::ffff:169.254.169.254", 80));
		expect(blocked.stderr).toContain("blocked by policy");
		expect(reported).toEqual(["::ffff:169.254.169.254:80:metadata"]);
		const next = await executor.exec("true");
		expect(next.stderr).toBe("");
		await executor.dispose();
	});

	/** Ask the relay at `backend` for `host:port`; resolves with the close message. */
	const refusedFromGuest = (backend: ReturnType<typeof wispBackend>, host: string, port: number) =>
		new Promise<string>((resolve) => {
			backend.connect(
				{ host, port },
				{
					onConnect: () => {},
					onData: () => {},
					onEnd: () => {},
					onDrain: () => {},
					onClose: (e: Error | null) => resolve(e?.message ?? ""),
				},
			);
		});
	/** Spellings of one endpoint, then five other endpoints: six distinct addresses. */
	const FLOOD_HOSTS = [
		"169.254.169.254",
		"::ffff:169.254.169.254",
		"::FFFF:A9FE:A9FE",
		"0:0:0:0:0:ffff:a9fe:a9fe",
		"64:ff9b::a9fe:a9fe",
		"fd00:ec2::254",
		"169.254.170.2",
		"100.100.100.200",
		"fd20:ce::254",
		"169.254.170.23",
	];
	const FLOOD_PORTS = Array.from({ length: 8 }, (_, i) => 80 + i);
	async function flood(url: string): Promise<number> {
		const backend = wispBackend(url);
		let refused = 0;
		for (const host of FLOOD_HOSTS) {
			for (const port of FLOOD_PORTS) {
				if ((await refusedFromGuest(backend, host, port)).includes("blocked")) refused++;
			}
		}
		backend.close();
		return refused;
	}
	const relayUrlOf = (opts: unknown) =>
		(opts as { net: { backend: { servers: string } } }).net.backend.servers;

	test("metadata refusals from a spawned program with no exec in flight leave no notices behind", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		let relayUrl = "";
		const reasons: string[] = [];
		const ends: Array<(e: { type: string; code?: number }) => void> = [];
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			distro: imageRoot,
			network: "allow",
			onNetworkBlocked: (_host, _port, reason) => reasons.push(reason),
			loadModule: fakeLoader(async (opts) => {
				relayUrl = relayUrlOf(opts);
				return Object.assign(fakeVm(ok).vm, {
					spawn: async () => {
						let end!: (e: { type: string; code?: number }) => void;
						const ended = new Promise<{ type: string; code?: number }>((r) => {
							end = r;
						});
						ends.push(end);
						return {
							pid: 9,
							stdin: new WritableStream(),
							stdout: new ReadableStream(),
							stderr: new ReadableStream(),
							kill: () => end({ type: "signal" }),
							close: async () => end({ type: "closed" }),
							ended,
						};
					},
				});
			}),
		});
		const proc = await executor.spawn("server");
		const refused = await flood(relayUrl);
		expect(refused).toBe(FLOOD_HOSTS.length * FLOOD_PORTS.length);
		// Every refusal still reaches the owner's callback...
		expect(reasons).toEqual(Array.from({ length: refused }, () => "metadata"));
		// ...but none is held for a command's stderr while no exec runs.
		expect(executor.pendingNetworkNotices).toBe(0);
		const next = await executor.exec("true");
		expect(next.stderr).toBe("");
		ends[0]?.({ type: "exit", code: 0 });
		await proc.ended;
		await executor.dispose();
	});

	test("metadata notices during an exec are one per address, capped, with a count of the rest", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		let relayUrl = "";
		let refused = 0;
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			distro: imageRoot,
			network: "allow",
			loadModule: fakeLoader(async (opts) => {
				relayUrl = relayUrlOf(opts);
				return fakeVm(async (_c, args) => {
					if (String(args[3]).includes("flood")) {
						refused = await flood(relayUrl);
						return { stdout: "", stderr: "curl: refused", exitCode: 7 };
					}
					return { stdout: "", stderr: "", exitCode: 0 };
				}).vm;
			}),
		});
		const res = await executor.exec("flood");
		expect(refused).toBe(FLOOD_HOSTS.length * FLOOD_PORTS.length);
		const lines = res.stderr.split("\n");
		expect(lines[0]).toBe("curl: refused");
		const notices = lines.filter((l) => l.includes("cloud instance metadata addresses"));
		// One line per distinct endpoint, in first-seen order, up to the cap.
		expect(notices).toEqual([
			metadataBlockedNotice("169.254.169.254", 80),
			metadataBlockedNotice("fd00:ec2::254", 80),
			metadataBlockedNotice("169.254.170.2", 80),
			metadataBlockedNotice("100.100.100.200", 80),
		]);
		expect(res.stderr).toContain(
			`unkernel: ${refused - notices.length} more cloud metadata connects blocked by policy`,
		);
		expect(res.stderr.length).toBeLessThan(2048);
		expect(executor.pendingNetworkNotices).toBe(0);
		expect((await executor.exec("true")).stderr).toBe("");
		await executor.dispose();
	});

	test("a notice escapes control characters and bounds the host it shows", () => {
		const notice = metadataBlockedNotice(`evil\n\u001b[31m\u202e${"a".repeat(4000)}`, 80);
		expect([...notice].some((c) => /\p{Cc}/u.test(c) || c === "\u202e")).toBe(false);
		expect(notice).toContain("evil\\x0a\\x1b[31m\\u202e");
		expect(notice.length).toBeLessThan(400);
	});

	test("internalRoutes boot every policy over the relay and reach bound:80 even under deny (#615)", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const target = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response("internal"),
		});
		const bootNets: Array<
			{ kind: string; backend: { kind: string; servers?: string } } | undefined
		> = [];
		const boot = (network: "allow" | "deny" | { allowedHosts: string[] }) =>
			createUnkernelExecutor({
				clusterFs: fs,
				...base,
				network,
				internalRoutes: () => [
					{ host: "bound", port: 80, target: { host: "127.0.0.1", port: target.port as number } },
				],
				loadModule: fakeLoader(async (opts) => {
					bootNets.push((opts as unknown as { net?: (typeof bootNets)[number] }).net);
					return fakeVm(ok).vm;
				}),
			});
		try {
			for (const policy of ["deny", "allow", { allowedHosts: ["api.github.com"] }] as const) {
				const executor = boot(policy as "deny");
				await executor.exec("true");
				const net = bootNets.at(-1);
				expect(net?.backend.kind).toBe("wisp");
				const backend = wispBackend(net?.backend.servers as string);
				const body = await new Promise<string>((resolve, reject) => {
					let data = "";
					const conn = backend.connect(
						{ host: "bound", port: 80 },
						{
							onConnect: () => {},
							onData: (d: Uint8Array) => {
								data += new TextDecoder().decode(d);
								if (data.includes("internal")) {
									conn.destroy();
									resolve(data);
								}
							},
							onEnd: () => {},
							onDrain: () => {},
							onClose: (e: Error | null) => (e ? reject(e) : resolve(data)),
						},
					);
					conn.write(
						new TextEncoder().encode(
							"GET /v1/models HTTP/1.1\r\nHost: bound\r\nConnection: close\r\n\r\n",
						),
					);
				});
				expect(body).toContain("internal");
				if (policy === "deny") {
					// The jail still refuses every external name.
					const refused = await new Promise<Error | null>((resolve) => {
						backend.connect(
							{ host: "example.com", port: 443 },
							{
								onConnect: () => {},
								onData: () => {},
								onEnd: () => {},
								onDrain: () => {},
								onClose: (e: Error | null) => resolve(e),
							},
						);
					});
					expect(refused?.message).toContain("blocked by the proxy");
				}
				backend.close();
				await executor.dispose();
			}
			// Without routes, deny still boots with no net device.
			const plain = createUnkernelExecutor({
				clusterFs: fs,
				...base,
				internalRoutes: () => [],
				loadModule: fakeLoader(async (opts) => {
					bootNets.push((opts as unknown as { net?: (typeof bootNets)[number] }).net);
					return fakeVm(ok).vm;
				}),
			});
			await plain.exec("true");
			expect(bootNets.at(-1)).toBeUndefined();
			await plain.dispose();
		} finally {
			target.stop(true);
		}
	});

	test("setNetwork stops a warm VM booted under the old policy; the next exec boots under the new one", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const bootNets: unknown[] = [];
		const stopped: number[] = [];
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			distro: imageRoot,
			network: "allow",
			loadModule: fakeLoader(async (opts) => {
				bootNets.push((opts as unknown as { net?: unknown }).net);
				const index = bootNets.length;
				const fake = fakeVm(ok);
				const stop = fake.vm.stop.bind(fake.vm);
				fake.vm.stop = (() => {
					stopped.push(index);
					return stop();
				}) as typeof fake.vm.stop;
				return fake.vm;
			}),
		});
		await executor.exec("true");
		expect(executor.warm).toBe(true);

		// Same policy: the warm VM stays up.
		await executor.setNetwork("allow");
		expect(executor.warm).toBe(true);
		expect(stopped).toEqual([]);

		await executor.setNetwork("deny");
		expect(executor.network).toBe("deny");
		expect(executor.warm).toBe(false);
		expect(stopped).toEqual([1]);

		await executor.exec("true");
		expect(executor.bootCount).toBe(2);
		expect((bootNets[0] as { backend: { kind: string } }).backend.kind).toBe("wisp");
		expect(bootNets[1]).toBeUndefined();
		expect(() => executor.setNetwork("open" as unknown as "allow")).toThrow(TypeError);
		await executor.dispose();
	});

	test("boots once and reuses the warm VM across commands, syncing both ways", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		await fs.writeFile("/home/user/in.txt", "hi");
		let boots = 0;
		let home: MemoryFs | undefined;
		const seen: string[] = [];
		const fake = fakeVm(async (_cmd, args) => {
			seen.push(`${args[3]}|${args[5]}|${home?.readText("/in.txt")}`);
			if (args[3] === "write") await guestWrite(home, "/out.txt", "written");
			return { stdout: "ok\n", stderr: "", exitCode: 0 };
		});
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			guestTools: () => ({ tools: [], missing: [] }),
			loadModule: fakeLoader(async ({ mounts }) => {
				boots++;
				home = mounts["/home/user"]?.fs;
				expect(Object.keys(mounts).sort()).toEqual(["/home/user", "/run/bound/tmp"]);
				return fake.vm;
			}),
		});
		expect(executor.warm).toBe(false);
		const r1 = await executor.exec("write");
		expect(r1).toEqual({
			stdout: "ok\n",
			stderr: "",
			exitCode: 0,
			timedOut: false,
			aborted: false,
		});
		expect(await fs.readFile("/home/user/out.txt")).toBe("written");
		expect(executor.warm).toBe(true);

		await fs.writeFile("/home/user/in.txt", "updated");
		await executor.exec("read");
		await executor.exec("again");
		expect(boots).toBe(1);
		expect(executor.bootCount).toBe(1);
		expect(fake.state.stops).toBe(0);
		// The host's change reached the guest before the second command, which
		// was told to drop the guest's caches; the third had nothing to sync.
		expect(seen).toEqual(["write|0|hi", "read|1|updated", "again|0|updated"]);

		await executor.dispose();
		expect(fake.state.stops).toBe(1);
		expect(executor.warm).toBe(false);
		await executor.dispose();
		expect(fake.state.stops).toBe(1);
	});

	test("distro guests give apt a config that lets it work with the /tmp mount", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		let prelude = "";
		const fake = fakeVm(async (_cmd, args) => {
			prelude = String(args[1]);
			return { stdout: "", stderr: "", exitCode: 0 };
		});
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			guestTools: () => ({ tools: [], missing: [] }),
			loadModule: fakeLoader(async () => fake.vm),
		});
		await executor.exec("true");
		// Written under /run, which the guest root layer never replicates.
		expect(prelude).toContain("/run/bound/apt.conf");
		expect(prelude).toContain('APT::Sandbox::User "root";');
		expect(prelude).toContain("export APT_CONFIG=/run/bound/apt.conf");
		// An APT_CONFIG the command sets itself wins.
		expect(prelude).toContain('[ -n "$APT_CONFIG" ]');
		expect(await fs.exists("/tmp")).toBe(false);
		await executor.dispose();

		// Where /run/bound cannot be written, the apt line stays silent.
		const aptLine = prelude.split("\n").find((l) => l.includes("APT_CONFIG")) ?? "";
		const run = Bun.spawnSync([
			"sh",
			"-c",
			`unset APT_CONFIG; ${aptLine.replaceAll("/run/bound/", "/nonexistent-p6/dir/")}; true`,
		]);
		expect(run.stderr.toString()).toBe("");
		expect(run.exitCode).toBe(0);
	});

	test("concurrent exec calls run one at a time on the same VM", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		let active = 0;
		let maxActive = 0;
		const fake = fakeVm(async (_c, args) => {
			active++;
			maxActive = Math.max(maxActive, active);
			await new Promise((r) => setTimeout(r, 5));
			active--;
			return { stdout: String(args[3]), stderr: "", exitCode: 0 };
		});
		let boots = 0;
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			loadModule: fakeLoader(async () => {
				boots++;
				return fake.vm;
			}),
		});
		const results = await Promise.all(["a", "b", "c"].map((c) => executor.exec(c)));
		expect(results.map((r) => r.stdout)).toEqual(["a", "b", "c"]);
		expect(maxActive).toBe(1);
		expect(boots).toBe(1);
		await executor.dispose();
	});

	test("the idle timer stops a warm VM and the next exec boots a fresh one", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const vms: ReturnType<typeof fakeVm>[] = [];
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			idleTimeoutMs: 20,
			loadModule: fakeLoader(async () => {
				const fake = fakeVm(ok);
				vms.push(fake);
				return fake.vm;
			}),
		});
		expect(executor.idleTimeoutMs).toBe(20);
		await executor.exec("one");
		await executor.exec("two");
		expect(vms.length).toBe(1);
		await new Promise((r) => setTimeout(r, 60));
		expect(vms[0]?.state.stops).toBe(1);
		expect(executor.warm).toBe(false);
		await executor.exec("three");
		expect(vms.length).toBe(2);
		expect(executor.bootCount).toBe(2);
		await executor.dispose();
		expect(vms[1]?.state.stops).toBe(1);
	});

	test("idleTimeoutMs 0 stops the VM after every command", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const vms: ReturnType<typeof fakeVm>[] = [];
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			idleTimeoutMs: 0,
			loadModule: fakeLoader(async ({ mounts }) => {
				const fake = fakeVm(async () => {
					await guestWrite(mounts["/home/user"]?.fs, "/cold.txt", "cold");
					return { stdout: "", stderr: "", exitCode: 0 };
				});
				vms.push(fake);
				return fake.vm;
			}),
		});
		await executor.exec("one");
		await executor.exec("two");
		expect(vms.map((v) => v.state.stops)).toEqual([1, 1]);
		expect(await fs.readFile("/home/user/cold.txt")).toBe("cold");
		expect(() => createUnkernelExecutor({ clusterFs: fs, idleTimeoutMs: -1 })).toThrow(RangeError);
	});

	test("a VM that exits on its own is replaced on the next exec", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const vms: ReturnType<typeof fakeVm>[] = [];
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			loadModule: fakeLoader(async ({ mounts }) => {
				const fake = fakeVm(async (_c, args) => {
					if (args[3] === "crash-now") {
						await guestWrite(mounts["/home/user"]?.fs, "/last.txt", "last");
						fake.crash("fatal");
						return new Promise(() => {});
					}
					return { stdout: "ok\n", stderr: "", exitCode: 0 };
				});
				vms.push(fake);
				return fake.vm;
			}),
		});
		// Dies while idle.
		await executor.exec("one");
		vms[0]?.crash("fatal");
		await new Promise((r) => setTimeout(r, 1));
		expect(executor.warm).toBe(false);
		expect((await executor.exec("two")).stdout).toBe("ok\n");
		expect(vms.length).toBe(2);

		// Dies mid-command: the command fails, its writes are kept, and the
		// next exec boots fresh.
		const died = await executor.exec("crash-now");
		expect(died.exitCode).toBe(126);
		expect(died.stderr).toBe("unkernel: the VM exited unexpectedly (fatal)\n");
		expect(await fs.readFile("/home/user/last.txt")).toBe("last");
		expect((await executor.exec("three")).stdout).toBe("ok\n");
		expect(vms.length).toBe(3);
		await executor.dispose();
	});

	test("surfaces boot failure and exec failure as exit code 126", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const bootFail = createUnkernelExecutor({
			clusterFs: fs,
			...base,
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
		expect(bootFail.warm).toBe(false);

		const fake = fakeVm(async () => {
			throw "boom-exec";
		});
		const execFail = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			loadModule: fakeLoader(async () => fake.vm),
		});
		const r2 = await execFail.exec("echo hi");
		expect(r2).toEqual({
			stdout: "",
			stderr: "unkernel: boom-exec\n",
			exitCode: 126,
			timedOut: false,
			aborted: false,
		});
		// A failed exec is never reused.
		expect(fake.state.stops).toBe(1);
		expect(execFail.warm).toBe(false);

		const loadFail = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			loadModule: async () => {
				throw new Error("no module");
			},
		});
		expect((await loadFail.exec("echo hi")).stderr).toBe("unkernel: no module\n");
	});

	test("a VM whose stop() throws is still released", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			loadModule: fakeLoader(async () => ({
				exec: ok,
				stop: () => {
					throw new Error("already gone");
				},
				exited: Promise.reject(new Error("never started")).catch(
					() => new Promise<{ reason: string }>(() => {}),
				),
			})),
		});
		await executor.exec("one");
		expect(executor.warm).toBe(true);
		const stopping = executor.dispose();
		expect(executor.warm).toBe(true);
		await new Promise((r) => setTimeout(r, 1));
		expect(executor.warm).toBe(false);
		void stopping;
	});

	test("a stop() that returns a rejected promise is tolerated", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		let resolveExit!: (r: { reason: string }) => void;
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			loadModule: fakeLoader(async () => ({
				exec: ok,
				stop: (() => {
					resolveExit({ reason: "stopped" });
					return Promise.reject(new Error("worker gone"));
				}) as unknown as () => void,
				exited: new Promise((r) => {
					resolveExit = r;
				}),
			})),
		});
		await executor.exec("one");
		await executor.dispose();
		expect(executor.warm).toBe(false);
	});

	test("a VM whose exited promise rejects counts as dead", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		let rejectExit!: (e: unknown) => void;
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			loadModule: fakeLoader(async () => ({
				exec: () => {
					rejectExit(new Error("worker died"));
					return new Promise(() => {});
				},
				stop: () => {},
				exited: new Promise((_r, reject) => {
					rejectExit = reject;
				}),
			})),
		});
		const res = await executor.exec("one");
		expect(res.stderr).toBe("unkernel: the VM exited unexpectedly (worker died)\n");
		expect(executor.warm).toBe(false);
	});

	test("watchdog reclaims a late-booting VM and the next exec boots clean", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const late = fakeVm(ok);
		let resolveBoot!: (vm: FakeKernel) => void;
		let boots = 0;
		const slowBoot = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			loadModule: fakeLoader(() => {
				boots++;
				if (boots > 1) return Promise.resolve(fakeVm(ok).vm);
				return new Promise<FakeKernel>((resolve) => {
					resolveBoot = resolve;
				});
			}),
		});
		const rBoot = await slowBoot.exec("echo hi", { timeoutMs: 25 });
		expect(rBoot.timedOut).toBe(true);
		expect(rBoot.exitCode).toBe(UNKERNEL_TIMEOUT_EXIT_CODE);
		expect(rBoot.stderr).toContain("25 ms wall-clock limit");
		resolveBoot(late.vm);
		await new Promise((r) => setTimeout(r, 10));
		expect(late.state.stops).toBe(1);
		expect((await slowBoot.exec("echo hi")).stdout).toBe("ok\n");
		expect(boots).toBe(2);
		await slowBoot.dispose();
	});

	test("a timed-out or aborted command tears the warm VM down; the next exec boots fresh", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const vms: ReturnType<typeof fakeVm>[] = [];
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			loadModule: fakeLoader(async ({ mounts }) => {
				const fake = fakeVm(async (_c, args) => {
					if (args[3] === "hang") {
						// Each VM stages the previous partial write, so name the file per VM.
						await guestWrite(mounts["/home/user"]?.fs, `/partial-${vms.length}.txt`, "partial");
						return new Promise(() => {});
					}
					return { stdout: "ok\n", stderr: "", exitCode: 0 };
				});
				vms.push(fake);
				return fake.vm;
			}),
		});
		await executor.exec("warm-up");
		const spin = await executor.exec("hang", { timeoutMs: 20 });
		expect(spin.timedOut).toBe(true);
		expect(vms[0]?.state.stops).toBe(1);
		expect(await fs.readFile("/home/user/partial-1.txt")).toBe("partial");
		expect(executor.warm).toBe(false);

		expect((await executor.exec("next")).stdout).toBe("ok\n");
		expect(vms.length).toBe(2);
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 20);
		const rAbort = await executor.exec("hang", { signal: controller.signal });
		expect(rAbort.aborted).toBe(true);
		expect(rAbort.exitCode).toBe(130);
		expect(rAbort.stderr).toBe("unkernel: aborted; the VM was torn down\n");
		expect(vms[1]?.state.stops).toBe(1);

		expect((await executor.exec("after")).stdout).toBe("ok\n");
		expect(vms.length).toBe(3);
		await executor.dispose();
	});

	test("an abort during boot reclaims the VM once it comes up", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const late = fakeVm(ok);
		let resolveBoot!: (vm: FakeKernel) => void;
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			loadModule: fakeLoader(
				() =>
					new Promise<FakeKernel>((resolve) => {
						resolveBoot = resolve;
					}),
			),
		});
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 10);
		const res = await executor.exec("echo hi", { signal: controller.signal });
		expect(res.aborted).toBe(true);
		resolveBoot(late.vm);
		await new Promise((r) => setTimeout(r, 5));
		expect(late.state.stops).toBe(1);
		expect(executor.warm).toBe(false);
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

	/** Every live test disposes its executor: a running VM keeps the process alive. */
	async function withExecutor<T>(
		executor: ReturnType<typeof createUnkernelExecutor>,
		fn: () => Promise<T>,
	): Promise<T> {
		try {
			return await fn();
		} finally {
			await executor.dispose();
		}
	}

	test("runs a command and round-trips /home/user and /tmp with OCC persistence", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		await fs.writeFile("/home/user/in.txt", "from-cluster\n");
		await fs.writeFile("/home/user/old.txt", "old\n");
		await fs.mkdir("/tmp", { recursive: true });
		await fs.writeFile("/tmp/seed.txt", "seed\n");
		const pre = await snapshotWorkspace(fs);

		const executor = createUnkernelExecutor({ clusterFs: fs });
		await withExecutor(executor, async () => {
			const result = await executor.exec(
				"cat in.txt /tmp/seed.txt; uname -m; pwd; echo guest > out.txt; rm old.txt; printf '\\000\\377' > bin.dat; echo t > /tmp/new.txt; rm /tmp/seed.txt",
			);
			expect(result).toMatchObject({ exitCode: 0, timedOut: false, aborted: false, stderr: "" });
			expect(result.stdout).toBe("from-cluster\nseed\naarch64\n/home/user\n");
		});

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

	test("streams UTF-8 from both pipes before completion, without changing the result", async () => {
		const executor = createUnkernelExecutor({
			clusterFs: createClusterFs({ hostName: "t", syncEnabled: false }),
		});
		await withExecutor(executor, async () => {
			const output = { stdout: "", stderr: "" };
			const first = Promise.withResolvers<void>();
			let completed = false;
			const run = executor
				.exec("printf '\\360\\237'; sleep 1; printf '\\224\\245'; printf 'err' >&2", {
					onOutput(stream, chunk) {
						output[stream] += chunk;
						first.resolve();
					},
				})
				.finally(() => {
					completed = true;
				});
			await Promise.race([first.promise, run]);
			expect(completed).toBe(false);
			expect(await run).toMatchObject({ stdout: "🔥", stderr: "err", exitCode: 0 });
			expect(output).toEqual({ stdout: "🔥", stderr: "err" });
		});
	}, 60_000);

	test("consecutive commands reuse one warm VM and see host writes made between them", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		await fs.writeFile("/home/user/note.txt", "one\n");
		await fs.writeFile("/home/user/drop.txt", "drop\n");
		await fs.mkdir("/tmp", { recursive: true });
		await fs.writeFile("/tmp/t.txt", "t1\n");
		const executor = createUnkernelExecutor({ clusterFs: fs });
		await withExecutor(executor, async () => {
			const bootId = "cat /proc/sys/kernel/random/boot_id";
			const first = await executor.exec(`${bootId}; cat note.txt /tmp/t.txt; ls`);
			expect(first.exitCode).toBe(0);
			const [id1, ...rest1] = first.stdout.trim().split("\n");
			expect(rest1).toEqual(["one", "t1", "drop.txt", "note.txt"]);

			// Host writes between two warm commands: a longer replacement, a
			// shorter one, a new file and a removal, all inside the guest mount's
			// one-second metadata cache window.
			await fs.writeFile("/home/user/note.txt", "two-and-longer\n");
			await fs.writeFile("/tmp/t.txt", "2\n");
			await fs.writeFile("/home/user/new.txt", "new\n");
			await fs.rm("/home/user/drop.txt");
			const started = performance.now();
			const second = await executor.exec(`${bootId}; cat note.txt /tmp/t.txt; ls`);
			const warmMs = performance.now() - started;
			const [id2, ...rest2] = second.stdout.trim().split("\n");
			expect(rest2).toEqual(["two-and-longer", "2", "new.txt", "note.txt"]);
			expect(id2).toBe(id1);
			expect(executor.bootCount).toBe(1);
			expect(warmMs).toBeLessThan(5_000);

			// Guest writes on the warm VM reach the ClusterFs after each command.
			await executor.exec("echo guest > g.txt; rm new.txt");
			expect(await fs.readFile("/home/user/g.txt")).toBe("guest\n");
			expect(await fs.exists("/home/user/new.txt")).toBe(false);
			const third = await executor.exec("cat g.txt; cat /proc/sys/kernel/random/boot_id");
			expect(third.stdout).toBe(`guest\n${id1}\n`);
		});
		expect(executor.warm).toBe(false);
	}, 60_000);

	test("warm guest writes flow through snapshotWorkspace and OCC persistence", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const executor = createUnkernelExecutor({ clusterFs: fs });
		await withExecutor(executor, async () => {
			await executor.exec("echo first > a.txt");
			const pre = await snapshotWorkspace(fs);
			await executor.exec("echo second > a.txt; echo b > b.txt");
			const post = await snapshotWorkspace(fs);
			const persisted = await persistWorkspaceChanges(
				db,
				"site",
				pre,
				post,
				eventBus,
				undefined,
				fs,
			);
			expect(persisted.ok).toBe(true);
			const rows = db.query("SELECT path, content FROM files ORDER BY path").all() as Array<{
				path: string;
				content: string;
			}>;
			expect(rows.find((r) => r.path === "/home/user/a.txt")?.content).toBe("second\n");
			expect(rows.find((r) => r.path === "/home/user/b.txt")?.content).toBe("b\n");
			expect(executor.bootCount).toBe(1);
		});
	}, 60_000);

	test("idle teardown stops the warm VM and the next command boots a new one", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const executor = createUnkernelExecutor({ clusterFs: fs, idleTimeoutMs: 200 });
		await withExecutor(executor, async () => {
			const first = await executor.exec("cat /proc/sys/kernel/random/boot_id");
			expect(executor.warm).toBe(true);
			await new Promise((r) => setTimeout(r, 1_000));
			expect(executor.warm).toBe(false);
			const second = await executor.exec("cat /proc/sys/kernel/random/boot_id");
			expect(second.stdout).not.toBe(first.stdout);
			expect(executor.bootCount).toBe(2);
		});
	}, 60_000);

	test("honours cwd under the synced /tmp and passes env and stdin", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		await fs.mkdir("/tmp/work", { recursive: true });
		await fs.writeFile("/tmp/work/f.txt", "f\n");
		const executor = createUnkernelExecutor({ clusterFs: fs });
		await withExecutor(executor, async () => {
			const result = await executor.exec('pwd; cat f.txt; echo "$GREETING"; cat', {
				cwd: "/tmp/work",
				env: { GREETING: "hi" },
				stdin: "piped\n",
			});
			expect(result.stdout).toBe("/tmp/work\nf\nhi\npiped\n");
			// A second command on the warm VM keeps exactly one /tmp bind.
			const again = await executor.exec("grep -c ' /tmp 9p ' /proc/mounts", { cwd: "/tmp/work" });
			expect(again.stdout).toBe("1\n");
		});
	}, 60_000);

	test("the guest has no network device beyond loopback", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const executor = createUnkernelExecutor({ clusterFs: fs });
		await withExecutor(executor, async () => {
			const result = await executor.exec("ls /sys/class/net");
			expect(result.stdout.trim()).toBe("lo");
		});
	}, 60_000);

	test("the watchdog tears down a spinning warm guest and the next exec boots clean", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const executor = createUnkernelExecutor({ clusterFs: fs });
		await withExecutor(executor, async () => {
			const warmUp = await executor.exec("cat /proc/sys/kernel/random/boot_id");
			const started = performance.now();
			const spin = await executor.exec("echo partial > /home/user/p.txt; while :; do :; done", {
				timeoutMs: 1_500,
			});
			expect(spin.timedOut).toBe(true);
			expect(spin.exitCode).toBe(UNKERNEL_TIMEOUT_EXIT_CODE);
			expect(performance.now() - started).toBeLessThan(10_000);
			expect(await fs.readFile("/home/user/p.txt")).toBe("partial\n");
			expect(executor.warm).toBe(false);

			const next = await executor.exec("echo alive; cat /proc/sys/kernel/random/boot_id");
			expect(next.stdout.startsWith("alive\n")).toBe(true);
			expect(next.stdout).not.toContain(warmUp.stdout.trim());
			expect(executor.bootCount).toBe(2);
		});
	}, 60_000);

	test("an AbortSignal cancels the command, tears the VM down, and the next exec boots", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const executor = createUnkernelExecutor({ clusterFs: fs });
		await withExecutor(executor, async () => {
			const controller = new AbortController();
			setTimeout(() => controller.abort(), 500);
			const result = await executor.exec("sleep 30", { signal: controller.signal });
			expect(result.aborted).toBe(true);
			expect(result.exitCode).toBe(130);
			expect(executor.warm).toBe(false);
			expect((await executor.exec("echo back")).stdout).toBe("back\n");
			expect(executor.bootCount).toBe(2);
		});
	}, 60_000);

	test("guest memory is fixed at the configured size", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const executor = createUnkernelExecutor({ clusterFs: fs, memoryMiB: 128 });
		await withExecutor(executor, async () => {
			const result = await executor.exec("head -1 /proc/meminfo");
			const kib = Number(/MemTotal:\s+(\d+)/.exec(result.stdout)?.[1]);
			expect(kib).toBeGreaterThan(64 * 1024);
			expect(kib).toBeLessThanOrEqual(128 * 1024);
		});
	}, 60_000);
});
