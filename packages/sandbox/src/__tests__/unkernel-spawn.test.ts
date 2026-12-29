import { describe, expect, test } from "bun:test";
import { MemoryFs } from "unkernel";
import { createClusterFs } from "../cluster-fs";
import { createUnkernelExecutor, UNKERNEL_BUILTIN_PATH } from "../unkernel/executor";

type End = { type: string; code?: number; signal?: number };

/** A fake VM with `exec` (prelude) and `spawn` (pipes), enough for the spawn seam. */
function fakeVm(
	options: {
		preludeExit?: number;
		spawnError?: Error;
		spawnHang?: boolean;
	} = {},
) {
	let resolveExit!: (r: { reason: string }) => void;
	const state = {
		stops: 0,
		spawns: [] as Array<{ file: string; args: readonly string[]; opts: unknown }>,
	};
	const procs: Array<{ end: (e: End) => void; closed: boolean }> = [];
	const vm = {
		exec: async (_cmd: string, args: string[]) => ({
			stdout: "",
			stderr: options.preludeExit ? `cd: ${args[4]}: No such file\n` : "",
			exitCode: options.preludeExit ?? 0,
		}),
		spawn: async (file: string, args: readonly string[], opts: unknown) => {
			state.spawns.push({ file, args, opts });
			if (options.spawnError) throw options.spawnError;
			if (options.spawnHang) await new Promise(() => {});
			let endIt!: (e: End) => void;
			const ended = new Promise<End>((r) => {
				endIt = r;
			});
			const record = { end: endIt, closed: false };
			procs.push(record);
			return {
				pid: 7,
				stdin: new WritableStream(),
				stdout: new ReadableStream(),
				stderr: new ReadableStream(),
				kill: () => endIt({ type: "signal", signal: 15 }),
				close: async () => {
					record.closed = true;
					endIt({ type: "closed" });
				},
				ended,
			};
		},
		stop: () => {
			state.stops++;
			resolveExit({ reason: "stopped" });
		},
		exited: new Promise<{ reason: string }>((r) => {
			resolveExit = r;
		}),
	};
	return { vm, state, procs };
}

const loader = (createKernel: () => Promise<unknown>) => async () =>
	({ MemoryFs, createKernel }) as unknown as typeof import("unkernel");

const base = { platform: "linux", arch: "arm64" } as const;

describe("unkernel executor spawn (#467)", () => {
	test("boots, spawns on pipes in cwd, and pins the VM until the program ends", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const fake = fakeVm();
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			idleTimeoutMs: 0,
			loadModule: loader(async () => fake.vm),
		});
		const proc = await executor.spawn("node", ["s.js"], {
			cwd: "/home/user/mcp-servers/x",
			env: { A: "1" },
		});
		expect(proc.pid).toBe(7);
		expect(fake.state.spawns[0]).toEqual({
			file: "node",
			args: ["s.js"],
			opts: {
				pty: false,
				cwd: "/home/user/mcp-servers/x",
				env: { PATH: UNKERNEL_BUILTIN_PATH, A: "1" },
			},
		});
		expect(executor.subprocessCount).toBe(1);
		expect(executor.bootCount).toBe(1);

		// A bms_bash-style exec with idleTimeoutMs 0 must not tear down under a live program.
		await executor.exec("true");
		expect(executor.warm).toBe(true);
		expect(fake.state.stops).toBe(0);

		fake.procs[0]?.end({ type: "exit", code: 3 });
		expect(await proc.ended).toEqual({ kind: "exit", exitCode: 3 });
		await Bun.sleep(5);
		expect(executor.subprocessCount).toBe(0);
		await executor.syncWorkspace();
		await executor.dispose();
		expect(fake.state.stops).toBe(1);
	});

	test("maps signal, closed, and lost endings", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const fake = fakeVm();
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			loadModule: loader(async () => fake.vm),
		});
		const a = await executor.spawn("a");
		a.kill();
		expect(await a.ended).toEqual({ kind: "signal", exitCode: null, signal: 15 });
		const b = await executor.spawn("b");
		await b.close();
		expect(await b.ended).toEqual({ kind: "closed", exitCode: null });
		const c = await executor.spawn("c");
		fake.procs[2]?.end({ type: "lost" });
		expect(await c.ended).toEqual({ kind: "lost", exitCode: null });
		await executor.dispose();
	});

	test("rejects a missing cwd but keeps a healthy VM warm", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const fake = fakeVm({ preludeExit: 1 });
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			loadModule: loader(async () => fake.vm),
		});
		await expect(executor.spawn("node", [], { cwd: "/home/user/none" })).rejects.toThrow(
			"cannot enter /home/user/none",
		);
		expect(executor.warm).toBe(true);
		await executor.dispose();
	});

	test("rejects a program that fails to start", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const fake = fakeVm({ spawnError: new Error("exec failed: ENOENT") });
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			loadModule: loader(async () => fake.vm),
		});
		await expect(executor.spawn("nope")).rejects.toThrow("exec failed: ENOENT");
		await executor.dispose();
	});

	test("a hung spawn hits the boot limit and tears the VM down", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const fake = fakeVm({ spawnHang: true });
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			loadModule: loader(async () => fake.vm),
		});
		await expect(executor.spawn("x", [], { timeoutMs: 20 })).rejects.toThrow("20 ms boot limit");
		expect(fake.state.stops).toBe(1);
	});

	test("a failed boot, a pre-aborted signal, bad input, and no JSPI all reject", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const failing = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			loadModule: loader(async () => {
				throw new Error("no kernel");
			}),
		});
		await expect(failing.spawn("x")).rejects.toThrow("boot failed: no kernel");
		const controller = new AbortController();
		controller.abort();
		await expect(failing.spawn("x", [], { signal: controller.signal })).rejects.toThrow("aborted");
		await expect(failing.spawn("")).rejects.toThrow("needs a program");
		await expect(failing.spawn("x", [], { timeoutMs: 0 })).rejects.toThrow(RangeError);

		const wasm = WebAssembly as unknown as Record<string, unknown>;
		const saved = wasm.Suspending;
		wasm.Suspending = undefined;
		try {
			const unsupported = createUnkernelExecutor({ clusterFs: fs, ...base });
			await expect(unsupported.spawn("x")).rejects.toThrow("unavailable");
		} finally {
			wasm.Suspending = saved;
		}
	});

	test("an abort during boot rejects and leaves no VM", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const fake = fakeVm();
		const controller = new AbortController();
		const executor = createUnkernelExecutor({
			clusterFs: fs,
			...base,
			loadModule: loader(async () => {
				controller.abort();
				return fake.vm;
			}),
		});
		await expect(executor.spawn("x", [], { signal: controller.signal })).rejects.toThrow("aborted");
		expect(executor.warm).toBe(false);
	});
});
