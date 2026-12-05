import Database from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { TypedEventEmitter } from "@bound/shared";
import { type FsStat, type IFileSystem, InMemoryFs } from "just-bash";
import type { HostCommand, HostCommandContext } from "unkernel";
import { MemoryFs } from "unkernel";
import { createClusterFs } from "../cluster-fs";
import {
	type CommandContext,
	type CommandDefinition,
	createDefineCommands,
	loopContextStorage,
} from "../commands";
import { createSandbox } from "../sandbox-factory";
import { checkUnkernelSupport, createUnkernelExecutor } from "../unkernel/executor";
import {
	bridgeCommandDefinition,
	bridgeCommandDefinitions,
	HOST_COMMAND_ABORT_EXIT_CODE,
	isValidHostCommandName,
} from "../unkernel/host-commands";
import { createReadOnlyFsMount, ReadOnlyMountError } from "../unkernel/readonly-fs-mount";

const hostSupported = checkUnkernelSupport().supported;

function commandContext(): CommandContext {
	return {
		db: new Database(":memory:"),
		siteId: "site",
		eventBus: new TypedEventEmitter(),
		logger: { debug() {}, info() {}, warn() {}, error() {} } as unknown as CommandContext["logger"],
	};
}

/** A fake guest process: stdin bytes in, collected stdout/stderr out. */
function fakeProcess(
	args: string[],
	opts: { stdin?: string | Uint8Array[]; tty?: boolean; failWrites?: boolean } = {},
) {
	const controller = new AbortController();
	const chunks =
		opts.stdin === undefined
			? []
			: typeof opts.stdin === "string"
				? [new TextEncoder().encode(opts.stdin)]
				: opts.stdin;
	let pulls = 0;
	const stdin = new ReadableStream<Uint8Array>(
		{
			pull(c) {
				pulls++;
				const next = chunks.shift();
				if (next) c.enqueue(next);
				else c.close();
			},
		},
		{ highWaterMark: 0 },
	);
	const out = { stdout: "", stderr: "" };
	const decoder = new TextDecoder();
	const sink = (key: "stdout" | "stderr") =>
		new WritableStream<Uint8Array | string>({
			write(chunk) {
				if (opts.failWrites) throw new Error("guest gone");
				out[key] += typeof chunk === "string" ? chunk : decoder.decode(chunk);
			},
		});
	const ctx: HostCommandContext = {
		name: "cmd",
		args,
		env: {},
		cwd: "/home/user",
		pid: 42,
		uid: 0,
		gid: 0,
		isTTY: { stdin: opts.tty ?? false, stdout: false, stderr: false },
		cols: 0,
		rows: 0,
		stdin,
		stdout: sink("stdout"),
		stderr: sink("stderr"),
		signal: controller.signal,
	};
	return { ctx, out, controller, pulls: () => pulls };
}

const echoDef: CommandDefinition = {
	name: "my-mcp-cmd",
	description: "echoes its arguments",
	preserveRepeatedFlags: true,
	args: [{ name: "subcommand", required: false, description: "tool" }],
	handler: async (args, ctx) => ({
		stdout: `${JSON.stringify(args)}|stdin=${ctx.stdin ?? "<none>"}\n`,
		stderr: "",
		exitCode: 0,
	}),
};

describe("host-command bridge (adapter)", () => {
	test("parses flags and repeated flags like just-bash and forwards piped stdin", async () => {
		const handler = bridgeCommandDefinition(echoDef, commandContext());
		const p = fakeProcess(["search", "--q", "x", "--tag", "a", "--tag", "b", "k=v"], {
			stdin: [new TextEncoder().encode("hel"), new TextEncoder().encode("lo")],
		});
		expect(await handler(p.ctx)).toEqual({ exitCode: 0 });
		expect(p.out.stdout).toBe(
			`${JSON.stringify({ subcommand: "search", q: "x", tag: '["a","b"]', k: "v" })}|stdin=hello\n`,
		);

		// The same argv through the just-bash adapter parses identically.
		const [jb] = createDefineCommands([echoDef], commandContext());
		const viaJustBash = await jb.handler(["search", "--q", "x", "--tag", "a", "--tag", "b", "k=v"]);
		expect(viaJustBash.stdout.split("|")[0]).toBe(p.out.stdout.split("|")[0]);
	});

	test("--help prints generated usage without running the handler", async () => {
		let ran = false;
		const handler = bridgeCommandDefinition(
			{
				...echoDef,
				handler: async () => {
					ran = true;
					return { stdout: "", stderr: "", exitCode: 0 };
				},
			},
			commandContext(),
		);
		const p = fakeProcess(["--help"]);
		expect(await handler(p.ctx)).toEqual({ exitCode: 0 });
		expect(ran).toBe(false);
		expect(p.out.stdout).toContain("my-mcp-cmd — echoes its arguments");
		expect(p.out.stdout).toContain("subcommand (optional) — tool");
	});

	test("stderr and non-zero exit codes pass through; out-of-range codes are clamped", async () => {
		const ctx = commandContext();
		const failing = bridgeCommandDefinition(
			{ ...echoDef, handler: async () => ({ stdout: "partial\n", stderr: "bad\n", exitCode: 3 }) },
			ctx,
		);
		const p = fakeProcess([]);
		expect(await failing(p.ctx)).toEqual({ exitCode: 3 });
		expect(p.out).toEqual({ stdout: "partial\n", stderr: "bad\n" });

		for (const [code, expected] of [
			[999, 255],
			[-4, 0],
			[1.5, 1],
		] as const) {
			const h = bridgeCommandDefinition(
				{ ...echoDef, handler: async () => ({ stdout: "", stderr: "", exitCode: code }) },
				ctx,
			);
			expect(await h(fakeProcess([]).ctx)).toEqual({ exitCode: expected });
		}
	});

	test("a thrown handler error becomes stderr and exit 1", async () => {
		const handler = bridgeCommandDefinition(
			{
				...echoDef,
				handler: async () => {
					throw new Error("relay exploded");
				},
			},
			commandContext(),
		);
		const p = fakeProcess([]);
		expect(await handler(p.ctx)).toEqual({ exitCode: 1 });
		expect(p.out.stderr).toBe("relay exploded\n");
	});

	test("a missing required positional argument fails with usage guidance", async () => {
		const handler = bridgeCommandDefinition(
			{ ...echoDef, args: [{ name: "key", required: true }] },
			commandContext(),
		);
		const p = fakeProcess([]);
		expect(await handler(p.ctx)).toEqual({ exitCode: 1 });
		expect(p.out.stderr).toContain("Missing required argument: key");
	});

	test("stdin above the byte cap fails before the handler runs", async () => {
		let ran = false;
		const handler = bridgeCommandDefinition(
			{
				...echoDef,
				handler: async () => {
					ran = true;
					return { stdout: "", stderr: "", exitCode: 0 };
				},
			},
			commandContext(),
			{ maxStdinBytes: 4 },
		);
		const p = fakeProcess([], { stdin: "too long" });
		expect(await handler(p.ctx)).toEqual({ exitCode: 1 });
		expect(ran).toBe(false);
		expect(p.out.stderr).toBe("my-mcp-cmd: stdin exceeds the 4-byte limit\n");
	});

	test("a terminal stdin is never read", async () => {
		const handler = bridgeCommandDefinition(echoDef, commandContext());
		const p = fakeProcess([], { stdin: "typeahead", tty: true });
		expect(await handler(p.ctx)).toEqual({ exitCode: 0 });
		expect(p.pulls()).toBe(0);
		expect(p.out.stdout).toContain("|stdin=\n");
	});

	test("output above the byte cap is truncated with a note", async () => {
		const handler = bridgeCommandDefinition(
			{ ...echoDef, handler: async () => ({ stdout: "0123456789", stderr: "", exitCode: 0 }) },
			commandContext(),
			{ maxOutputBytes: 4 },
		);
		const p = fakeProcess([]);
		expect(await handler(p.ctx)).toEqual({ exitCode: 0 });
		expect(p.out.stdout).toBe("0123");
		expect(p.out.stderr).toBe("my-mcp-cmd: output truncated at 4 bytes\n");
	});

	test("the guest going away aborts the handler's signal and exits 130", async () => {
		let seen: AbortSignal | undefined;
		const handler = bridgeCommandDefinition(
			{
				...echoDef,
				handler: (_args, ctx) => {
					seen = ctx.signal;
					return new Promise(() => {});
				},
			},
			commandContext(),
		);
		const p = fakeProcess([]);
		const pending = handler(p.ctx);
		await Bun.sleep(5);
		p.controller.abort();
		expect(await pending).toEqual({ exitCode: HOST_COMMAND_ABORT_EXIT_CODE });
		expect(seen?.aborted).toBe(true);

		const pre = fakeProcess([]);
		pre.controller.abort();
		expect(await handler(pre.ctx)).toEqual({ exitCode: HOST_COMMAND_ABORT_EXIT_CODE });
	});

	test("the guest going away while stdin is still open ends the read and exits 130", async () => {
		let ran = false;
		const handler = bridgeCommandDefinition(
			{
				...echoDef,
				handler: async () => {
					ran = true;
					return { stdout: "", stderr: "", exitCode: 0 };
				},
			},
			commandContext(),
		);
		const p = fakeProcess([]);
		const endless = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) });
		const pending = handler({ ...p.ctx, stdin: endless });
		await Bun.sleep(5);
		p.controller.abort();
		expect(await pending).toEqual({ exitCode: HOST_COMMAND_ABORT_EXIT_CODE });
		expect(ran).toBe(false);
	});

	test("rejected guest writes never reject into unkernel", async () => {
		const handler = bridgeCommandDefinition(echoDef, commandContext());
		const p = fakeProcess([], { failWrites: true });
		expect(await handler(p.ctx)).toEqual({ exitCode: 0 });
	});

	test("an unexpected failure outside the handler is reported, not thrown", async () => {
		const handler = bridgeCommandDefinition(echoDef, commandContext(), {
			loopContext: () => {
				throw new Error("store lookup failed");
			},
		});
		const p = fakeProcess([]);
		expect(await handler(p.ctx)).toEqual({ exitCode: 1 });
		expect(p.out.stderr).toBe("my-mcp-cmd: store lookup failed\n");
	});

	test("handlers run inside the loop store the executor hands over", async () => {
		const store = { threadId: "thread-1", taskId: "task-1" };
		const handler = bridgeCommandDefinition(
			{
				...echoDef,
				handler: async (_a, ctx) => {
					const s = loopContextStorage.getStore();
					if (s) s.relayRequest = { via: "unkernel" };
					return { stdout: `${ctx.threadId}/${ctx.taskId}`, stderr: "", exitCode: 0 };
				},
			},
			commandContext(),
			{ loopContext: () => store },
		);
		const p = fakeProcess([]);
		await handler(p.ctx);
		expect(p.out.stdout).toBe("thread-1/task-1");
		expect((store as { relayRequest?: unknown }).relayRequest).toEqual({ via: "unkernel" });
	});

	test("names and limits are validated", () => {
		expect(isValidHostCommandName("github-bound")).toBe(true);
		expect(isValidHostCommandName("aws-knowledge")).toBe(true);
		expect(isValidHostCommandName("kwcmd")).toBe(false);
		expect(isValidHostCommandName("a/b")).toBe(false);
		expect(isValidHostCommandName("")).toBe(false);
		expect(() =>
			bridgeCommandDefinition({ ...echoDef, name: "bad name" }, commandContext()),
		).toThrow(RangeError);
		expect(() => bridgeCommandDefinition(echoDef, commandContext(), { maxStdinBytes: 0 })).toThrow(
			RangeError,
		);
		const map = bridgeCommandDefinitions(
			[echoDef, { ...echoDef, name: "other" }, echoDef],
			commandContext(),
		);
		expect([...map.keys()]).toEqual(["my-mcp-cmd", "other"]);
	});
});

describe("unkernel executor host commands (host-independent)", () => {
	type FakeVm = {
		exec: (
			cmd: string,
			args: string[],
		) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
		stop: () => void;
		exited: Promise<{ reason: string }>;
		addCommand: (name: string, handler: HostCommand) => Promise<void>;
		removeCommand: (name: string) => Promise<void>;
	};
	type BootOpts = { commands?: Record<string, HostCommand>; mounts: Record<string, unknown> };
	const base = { platform: "linux", arch: "arm64" } as const;

	function harness() {
		const boots: BootOpts[] = [];
		const vms: Array<{ vm: FakeVm; linked: Map<string, HostCommand>; crash: () => void }> = [];
		const loadModule = async () =>
			({
				MemoryFs,
				FsError: ReadOnlyMountError,
				createKernel: async (opts: BootOpts) => {
					boots.push(opts);
					let resolveExit!: (r: { reason: string }) => void;
					const linked = new Map(Object.entries(opts.commands ?? {}));
					const vm: FakeVm = {
						exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
						stop: () => resolveExit({ reason: "stopped" }),
						exited: new Promise((r) => {
							resolveExit = r;
						}),
						addCommand: async (name, handler) => {
							linked.set(name, handler);
						},
						removeCommand: async (name) => {
							linked.delete(name);
						},
					};
					vms.push({ vm, linked, crash: () => resolveExit({ reason: "crashed" }) });
					return vm;
				},
			}) as unknown as typeof import("unkernel");
		return { boots, vms, loadModule };
	}

	test("commandDefinitions are linked at boot; add/remove update a warm VM without rebooting", async () => {
		const h = harness();
		const ctx = commandContext();
		const executor = createUnkernelExecutor({
			clusterFs: createClusterFs({ hostName: "t", syncEnabled: false }),
			...base,
			loadModule: h.loadModule,
			commandDefinitions: [echoDef],
			commandContext: ctx,
		});
		expect(executor.commandNames).toEqual(["my-mcp-cmd"]);
		// Before any boot, registration only updates the set.
		await executor.addCommand({ ...echoDef, name: "early" }, ctx);
		await executor.exec("true");
		expect(Object.keys(h.boots[0].commands ?? {}).sort()).toEqual(["early", "my-mcp-cmd"]);

		const raw: HostCommand = () => "raw\n";
		await executor.addCommand("raw-cmd", raw);
		expect(h.vms[0].linked.get("raw-cmd")).toBe(raw);
		await executor.removeCommand("early");
		await executor.removeCommand("never-registered");
		expect([...h.vms[0].linked.keys()].sort()).toEqual(["my-mcp-cmd", "raw-cmd"]);
		await executor.exec("true");
		expect(executor.bootCount).toBe(1);

		// A reboot (crash, idle or watchdog teardown) re-links the current set.
		h.vms[0].crash();
		await Bun.sleep(1);
		await executor.exec("true");
		expect(executor.bootCount).toBe(2);
		expect(Object.keys(h.boots[1].commands ?? {}).sort()).toEqual(["my-mcp-cmd", "raw-cmd"]);

		// The bridged handler invoked through the VM link behaves like the adapter.
		const p = fakeProcess(["--x", "1"], { stdin: "in" });
		await h.vms[1].linked.get("my-mcp-cmd")?.(p.ctx);
		expect(p.out.stdout).toBe(`${JSON.stringify({ x: "1" })}|stdin=in\n`);

		await executor.syncCommands([{ ...echoDef, name: "fresh" }], ctx);
		expect(executor.commandNames).toEqual(["fresh"]);
		expect([...h.vms[1].linked.keys()]).toEqual(["fresh"]);
		await executor.dispose();
		// Registry changes with no warm VM never fail.
		await executor.addCommand("after-dispose", raw);
		expect(executor.commandNames).toEqual(["fresh", "after-dispose"]);
	});

	test("commands registered while the VM boots are reconciled onto it", async () => {
		const h = harness();
		let releaseBoot!: () => void;
		const gate = new Promise<void>((r) => {
			releaseBoot = r;
		});
		const inner = h.loadModule;
		const executor = createUnkernelExecutor({
			clusterFs: createClusterFs({ hostName: "t", syncEnabled: false }),
			...base,
			commands: { first: () => 0 },
			loadModule: async () => {
				const uk = await inner();
				return {
					...uk,
					createKernel: async (opts: BootOpts) => {
						const vm = await (uk.createKernel as unknown as (o: BootOpts) => Promise<FakeVm>)(opts);
						await gate;
						return vm;
					},
				} as unknown as typeof import("unkernel");
			},
		});
		const running = executor.exec("true");
		await Bun.sleep(5);
		await executor.addCommand("late", () => 0);
		await executor.removeCommand("first");
		releaseBoot();
		await running;
		expect(Object.keys(h.boots[0].commands ?? {})).toEqual(["first"]);
		expect([...h.vms[0].linked.keys()]).toEqual(["late"]);
		await executor.dispose();
	});

	test("bridged commands see the loop store of the exec() that runs them", async () => {
		const h = harness();
		const ctx = commandContext();
		let invoke!: () => Promise<string>;
		const executor = createUnkernelExecutor({
			clusterFs: createClusterFs({ hostName: "t", syncEnabled: false }),
			...base,
			commandDefinitions: [
				{
					...echoDef,
					handler: async (_a, c) => ({ stdout: String(c.threadId), stderr: "", exitCode: 0 }),
				},
			],
			commandContext: ctx,
			loadModule: async () => {
				const uk = await h.loadModule();
				return {
					...uk,
					createKernel: async (opts: BootOpts) => {
						const vm = await (uk.createKernel as unknown as (o: BootOpts) => Promise<FakeVm>)(opts);
						vm.exec = async () => ({ stdout: await invoke(), stderr: "", exitCode: 0 });
						return vm;
					},
				} as unknown as typeof import("unkernel");
			},
		});
		invoke = async () => {
			const p = fakeProcess([]);
			await h.vms[0].linked.get("my-mcp-cmd")?.(p.ctx);
			return p.out.stdout;
		};
		const res = await loopContextStorage.run({ threadId: "t-77" }, () => executor.exec("x"));
		expect(res.stdout).toBe("t-77");
		await executor.dispose();
	});

	test("a failed warm add on a live VM is reported; one on a dying VM is not", async () => {
		const h = harness();
		const executor = createUnkernelExecutor({
			clusterFs: createClusterFs({ hostName: "t", syncEnabled: false }),
			...base,
			loadModule: h.loadModule,
		});
		await executor.exec("true");
		h.vms[0].vm.addCommand = async () => {
			throw new Error("EREMOTE");
		};
		await expect(executor.addCommand("x", () => 0)).rejects.toThrow("EREMOTE");
		h.vms[0].vm.removeCommand = async () => {
			h.vms[0].crash();
			await Bun.sleep(1);
			throw new Error("ECONNABORTED");
		};
		await executor.removeCommand("x");
		await executor.dispose();
	});

	test("option and argument validation", () => {
		const clusterFs = createClusterFs({ hostName: "t", syncEnabled: false });
		expect(() => createUnkernelExecutor({ clusterFs, commandDefinitions: [echoDef] })).toThrow(
			TypeError,
		);
		expect(() => createUnkernelExecutor({ clusterFs, commands: { kwbox: () => 0 } })).toThrow(
			RangeError,
		);
		for (const bad of ["/", "/home/user", "/home", "/tmp/x", "/run/bound", "relative", "/a/../b"]) {
			expect(() =>
				createUnkernelExecutor({ clusterFs, readOnlyMounts: { [bad]: new InMemoryFs() } }),
			).toThrow(RangeError);
		}
		const executor = createUnkernelExecutor({ clusterFs });
		expect(() =>
			(executor.addCommand as (a: unknown, b: unknown) => Promise<void>)("x", commandContext()),
		).toThrow(TypeError);
		expect(() =>
			(executor.addCommand as (a: unknown, b: unknown) => Promise<void>)(echoDef, () => 0),
		).toThrow(TypeError);
	});

	test("read-only mounts are attached at boot with readOnly and never written back", async () => {
		const h = harness();
		const clusterFs = createClusterFs({ hostName: "t", syncEnabled: false });
		const resources = new InMemoryFs();
		await resources.writeFile("/srv/doc.txt", "resource");
		const executor = createUnkernelExecutor({
			clusterFs,
			...base,
			loadModule: h.loadModule,
			readOnlyMounts: { "/mcp": resources },
		});
		await executor.exec("true");
		const spec = h.boots[0].mounts["/mcp"] as {
			fs: ReturnType<typeof createReadOnlyFsMount>;
			readOnly: boolean;
		};
		expect(spec.readOnly).toBe(true);
		const file = await spec.fs.open("/srv/doc.txt", {
			read: true,
			write: false,
			truncate: false,
			append: false,
		});
		expect(new TextDecoder().decode(await file.read(0, 100))).toBe("resource");
		await expect(Promise.resolve().then(() => spec.fs.mkdir?.("/x", 0o755))).rejects.toMatchObject({
			code: "EROFS",
		});
		await executor.dispose();
		expect(await clusterFs.exists("/mcp/srv/doc.txt")).toBe(false);
	});

	test("createSandbox forwards commandDefinitions to the unkernel executor only", async () => {
		const ctx = commandContext();
		const clusterFs = createClusterFs({ hostName: "t", syncEnabled: false });
		const sandbox = await createSandbox({
			clusterFs,
			commands: [],
			executor: "unkernel",
			commandDefinitions: [echoDef],
			commandContext: ctx,
		});
		expect(sandbox.linuxExecutor?.commandNames).toEqual(["my-mcp-cmd"]);
		const plain = await createSandbox({
			clusterFs,
			commands: [],
			commandDefinitions: [echoDef],
			commandContext: ctx,
		});
		expect(plain.linuxExecutor).toBeNull();
	});
});

describe("read-only 9p Fs adapter", () => {
	const READ = { read: true, write: false, truncate: false, append: false };
	async function source() {
		const fs = new InMemoryFs();
		await fs.writeFile("/res/a.txt", "hello world");
		await fs.writeFile("/res/sub/b.bin", new Uint8Array([0, 1, 2, 255]));
		await fs.symlink("/res/a.txt", "/res/link");
		await fs.chmod("/res/a.txt", 0o664);
		return fs;
	}

	test("getattr reports types, strips write bits and marks files uncached", async () => {
		const mount = createReadOnlyFsMount(await source(), { root: "/res" });
		const file = await mount.getattr("/a.txt");
		expect(file).toMatchObject({ type: "file", mode: 0o444, size: 11, version: 0 });
		expect(typeof file.mtimeMs).toBe("number");
		expect(await mount.getattr("/")).toMatchObject({ type: "dir" });
		expect(((await mount.getattr("/")).mode ?? 0o777) & 0o222).toBe(0);
		expect(await mount.getattr("/link")).toMatchObject({ type: "symlink", mode: 0o777 });
		expect(await mount.readlink?.("/link")).toBe("/res/a.txt");
		expect(await mount.statfs?.()).toMatchObject({ bfree: 0 });
	});

	test("readdir lists entries with types", async () => {
		const mount = createReadOnlyFsMount(await source(), { root: "/res" });
		const entries = await mount.readdir("/");
		expect(entries.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
			{ name: "a.txt", type: "file" },
			{ name: "link", type: "symlink" },
			{ name: "sub", type: "dir" },
		]);
		await expect(Promise.resolve().then(() => mount.readdir("/a.txt"))).rejects.toMatchObject({
			code: "ENOTDIR",
		});
	});

	test("readdir falls back to readdir + lstat when the source lacks readdirWithFileTypes", async () => {
		const src = await source();
		const bare = new Proxy(src, {
			get: (t, k) =>
				k === "readdirWithFileTypes"
					? undefined
					: (Reflect.get(t, k).bind?.(t) ?? Reflect.get(t, k)),
		}) as IFileSystem;
		const mount = createReadOnlyFsMount(bare);
		const entries = await mount.readdir("/res/sub");
		expect(entries).toEqual([{ name: "b.bin", type: "file" }]);
	});

	test("open + read honours offset and length; getattr on the open file uses served bytes", async () => {
		const mount = createReadOnlyFsMount(await source(), { root: "/res" });
		const file = await mount.open("/a.txt", READ);
		const text = (b: Uint8Array) => new TextDecoder().decode(b);
		expect(text(await file.read(0, 5))).toBe("hello");
		expect(text(await file.read(6, 100))).toBe("world");
		expect((await file.read(50, 10)).byteLength).toBe(0);
		expect((await file.read(0, 0)).byteLength).toBe(0);
		expect(await file.getattr?.()).toMatchObject({ size: 11 });
		await file.close?.();
		const bin = await mount.open("/sub/b.bin", READ);
		expect([...(await bin.read(2, 2))]).toEqual([2, 255]);
		await expect(Promise.resolve().then(() => mount.open("/sub", READ))).rejects.toMatchObject({
			code: "EISDIR",
		});
	});

	test("a source that under-reports size still serves the full content", async () => {
		const src = await source();
		const zeroSize = Object.assign(Object.create(src), {
			lstat: async (p: string): Promise<FsStat> => ({ ...(await src.lstat(p)), size: 0 }),
		}) as IFileSystem;
		const mount = createReadOnlyFsMount(zeroSize, { root: "/res" });
		expect(await mount.getattr("/a.txt")).toMatchObject({ size: 0, version: 0 });
		const file = await mount.open("/a.txt", READ);
		expect(await file.getattr?.()).toMatchObject({ size: 11 });
	});

	test("missing paths answer ENOENT", async () => {
		const mount = createReadOnlyFsMount(await source());
		for (const call of [
			() => mount.getattr("/nope"),
			() => mount.readdir("/nope"),
			() => mount.open("/nope", READ),
		]) {
			const error = await Promise.resolve()
				.then(call)
				.catch((e: unknown) => e);
			expect(error).toBeInstanceOf(ReadOnlyMountError);
			expect(error).toMatchObject({ code: "ENOENT", errno: 2 });
		}
	});

	test("errno codes come from the error code, its message, or default to EIO", async () => {
		const failing = (error: unknown) =>
			createReadOnlyFsMount({
				lstat: async () => {
					throw error;
				},
			} as unknown as IFileSystem);
		const code = (e: unknown) =>
			failing(e)
				.getattr("/x")
				.catch((err: { code: string }) => err.code);
		expect(await code(Object.assign(new Error("x"), { code: "EACCES" }))).toBe("EACCES");
		expect(await code(new Error("ENOTDIR: not a directory"))).toBe("ENOTDIR");
		expect(await code("weird")).toBe("EIO");
		expect(new ReadOnlyMountError("EWHATEVER").errno).toBe(5);
	});

	test("every mutation is refused with EROFS, through a custom error factory too", async () => {
		const made: string[] = [];
		const mount = createReadOnlyFsMount(await source(), {
			makeError: (code, message) => {
				made.push(code);
				return Object.assign(new Error(message), { code });
			},
		});
		const calls = [
			() => mount.open("/res/a.txt", { ...READ, write: true }),
			() => mount.open("/res/a.txt", { ...READ, truncate: true }),
			() => mount.open("/res/a.txt", { ...READ, append: true }),
			() => mount.create?.("/res/new", 0o644),
			() => mount.mkdir?.("/res/d", 0o755),
			() => mount.symlink?.("/res/l2", "/res/a.txt"),
			() => mount.remove?.("/res/a.txt", false),
			() => mount.remove?.("/res/sub", true),
			() => mount.rename?.("/res/a.txt", "/res/z"),
			() => mount.link?.("/res/a.txt", "/res/h"),
			() => mount.setattr?.("/res/a.txt", { mode: 0o777 }),
		];
		for (const call of calls) {
			await expect(Promise.resolve().then(call)).rejects.toMatchObject({ code: "EROFS" });
		}
		expect(made.every((c) => c === "EROFS")).toBe(true);
		expect(made.length).toBe(calls.length);
	});
});

describe.skipIf(!hostSupported)("unkernel MCP bridge (live guest)", () => {
	test("a guest pipeline runs a host-bridged command between real guest programs", async () => {
		const clusterFs = createClusterFs({ hostName: "t", syncEnabled: false });
		const executor = createUnkernelExecutor({
			clusterFs,
			commandDefinitions: [
				{
					name: "my-mcp-cmd",
					description: "test",
					preserveRepeatedFlags: true,
					args: [],
					handler: async (args, ctx) => ({
						stdout: `${(ctx.stdin ?? "").trim()} flag=${args.flag} tags=${args.tag}\n`,
						stderr: args.fail ? "failing\n" : "",
						exitCode: args.fail ? 7 : 0,
					}),
				},
			],
			commandContext: commandContext(),
		});
		try {
			const piped = await executor.exec(
				"echo hello | my-mcp-cmd --flag val --tag a --tag b | tr a-z A-Z",
			);
			expect(piped).toMatchObject({ exitCode: 0, timedOut: false, aborted: false });
			expect(piped.stdout).toBe('HELLO FLAG=VAL TAGS=["A","B"]\n');

			const failed = await executor.exec("my-mcp-cmd --fail; echo status=$?", { stdin: "" });
			expect(failed.stdout).toContain("status=7");
			expect(failed.stderr).toContain("failing");

			// Added to the warm VM without a reboot.
			await executor.addCommand("late-cmd", () => "late\n");
			const late = await executor.exec("late-cmd");
			expect(late.stdout).toBe("late\n");
			expect(executor.bootCount).toBe(1);
		} finally {
			await executor.dispose();
		}
	}, 120_000);

	test("a read-only /mcp 9p mount is readable and refuses writes", async () => {
		const clusterFs = createClusterFs({ hostName: "t", syncEnabled: false });
		const resources = new InMemoryFs();
		await resources.writeFile("/server/file/doc.txt", "resource body\n");
		const executor = createUnkernelExecutor({ clusterFs, readOnlyMounts: { "/mcp": resources } });
		try {
			const read = await executor.exec("cat /mcp/server/file/doc.txt; ls /mcp/server/file");
			expect(read).toMatchObject({ exitCode: 0 });
			expect(read.stdout).toBe("resource body\ndoc.txt\n");

			const write = await executor.exec("echo x > /mcp/server/file/doc.txt");
			expect(write.exitCode).not.toBe(0);
			expect(write.stderr.toLowerCase()).toContain("read-only");
		} finally {
			await executor.dispose();
		}
		expect(await resources.readFile("/server/file/doc.txt")).toBe("resource body\n");
		expect(await clusterFs.exists("/mcp/server/file/doc.txt")).toBe(false);
	}, 120_000);
});
