import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { MemoryFs } from "unkernel";
import { createClusterFs } from "../cluster-fs";
import { createUnkernelExecutor, type UnkernelGuestSetup } from "../unkernel/executor";

let dir: string;
let image: string;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "unkernel-guest-setup-"));
	image = join(dir, "root.erofs");
	writeFileSync(image, new Uint8Array([0xe2, 0xe1, 0xf5, 0xe0]));
});

afterAll(() => {
	cleanupTmpDirSync(dir);
});

describe("executor guest setup (#817)", () => {
	type Exec = { args: string[]; opts: Record<string, unknown> };

	function harness(
		setup: () => UnkernelGuestSetup | null,
		options: {
			distro?: { kind: "file"; path: string } | { kind: "builtin" };
			setupExit?: number;
			setupTimeoutMs?: number;
			setupWork?: () => Promise<void>;
		} = {},
	) {
		const execs: Exec[] = [];
		let boots = 0;
		const executor = createUnkernelExecutor({
			clusterFs: createClusterFs({ hostName: "t", syncEnabled: false }),
			platform: "linux",
			arch: "arm64",
			distro: options.distro ?? { kind: "file", path: image },
			guestSetup: setup,
			guestSetupTimeoutMs: options.setupTimeoutMs,
			loadModule: async () =>
				({
					MemoryFs,
					createKernel: async () => {
						boots++;
						let resolveExit!: (r: { reason: string }) => void;
						return {
							exec: async (_c: string, args: string[], opts: Record<string, unknown>) => {
								execs.push({ args, opts });
								const isSetup = args[1]?.startsWith("SETUP");
								if (isSetup) await options.setupWork?.();
								if (isSetup && options.setupExit) {
									return {
										stdout: "",
										stderr: "apk: network unreachable\n",
										exitCode: options.setupExit,
									};
								}
								return { stdout: "ok", stderr: "", exitCode: 0 };
							},
							stop: () => resolveExit({ reason: "stopped" }),
							exited: new Promise<{ reason: string }>((r) => {
								resolveExit = r;
							}),
						};
					},
				}) as unknown as typeof import("unkernel"),
		});
		const setupRuns = () => execs.filter((e) => e.args[1]?.startsWith("SETUP"));
		return { executor, execs, setupRuns, boots: () => boots };
	}

	test("runs the setup once per boot and key, as root, before the command", async () => {
		let key = "SETUP one";
		const h = harness(() => ({ key, script: key }));
		const first = await h.executor.exec("echo hi");
		expect(first.exitCode).toBe(0);
		expect(first.stderr).toBe("");
		expect(h.setupRuns().length).toBe(1);
		expect(h.execs[0]?.args).toEqual(["-c", "SETUP one"]);
		expect(h.execs[0]?.opts.user).toBe("root");

		// Unchanged key on a warm VM: no rerun.
		await h.executor.exec("echo again");
		expect(h.setupRuns().length).toBe(1);

		// A changed declaration reruns on the warm VM.
		key = "SETUP two";
		await h.executor.exec("echo changed");
		expect(h.setupRuns().map((e) => e.args[1])).toEqual(["SETUP one", "SETUP two"]);

		// A fresh boot runs the current key again.
		await h.executor.dispose();
		await h.executor.exec("echo rebooted");
		expect(h.boots()).toBe(2);
		expect(h.setupRuns().length).toBe(3);
		await h.executor.dispose();
	});

	test("a 400 ms setup leaves each queued command its own 150 ms budget", async () => {
		const h = harness(() => ({ key: "one", script: "SETUP one" }), {
			setupWork: () => Bun.sleep(400),
		});
		try {
			const results = await Promise.all([
				h.executor.exec("first", { timeoutMs: 150 }),
				h.executor.exec("second", { timeoutMs: 150 }),
			]);
			expect(results.map((r) => r.exitCode)).toEqual([0, 0]);
			expect(h.execs.map((e) => e.args[3] ?? e.args[1])).toEqual(["SETUP one", "first", "second"]);
			expect(h.boots()).toBe(1);
		} finally {
			await h.executor.dispose();
		}
	});

	test("reclaims a wedged setup and runs the command without retrying on the replacement VM", async () => {
		let key = "one";
		const h = harness(() => ({ key, script: `SETUP ${key}` }), {
			setupTimeoutMs: 20,
			setupWork: () => new Promise(() => {}),
		});
		try {
			const r = await h.executor.exec("first");
			expect(r.exitCode).toBe(0);
			expect(r.timedOut).toBe(false);
			expect(r.stderr).toContain("guest setup exceeded 20 ms");
			expect(h.boots()).toBe(2);
			expect((await h.executor.exec("second")).stderr).toBe("");
			expect(h.setupRuns()).toHaveLength(1);
			key = "two";
			expect((await h.executor.exec("third")).exitCode).toBe(0);
			expect(h.setupRuns()).toHaveLength(2);
		} finally {
			await h.executor.dispose();
		}
	});

	test("caller cancellation stops setup without running the command", async () => {
		const { promise: started, resolve } = Promise.withResolvers<void>();
		const h = harness(() => ({ key: "one", script: "SETUP one" }), {
			setupWork: () => {
				resolve();
				return new Promise(() => {});
			},
		});
		const controller = new AbortController();
		try {
			const pending = h.executor.exec("never", { signal: controller.signal });
			await started;
			controller.abort();
			expect(await pending).toMatchObject({ exitCode: 130, aborted: true });
			expect(h.execs).toHaveLength(1);
			expect(h.executor.warm).toBe(false);
		} finally {
			await h.executor.dispose();
		}
	});

	test("a failing setup warns on stderr, still runs the command, and does not retry on the same VM", async () => {
		const h = harness(
			() => ({ key: "SETUP k", script: "SETUP k", failureNote: "reinstall failed" }),
			{
				setupExit: 3,
			},
		);
		const r = await h.executor.exec("echo hi");
		expect(r.exitCode).toBe(0);
		expect(r.stdout).toBe("ok");
		expect(r.stderr).toContain("reinstall failed (exit 3); the command ran anyway.");
		expect(r.stderr).toContain("apk: network unreachable");
		const again = await h.executor.exec("echo hi");
		expect(again.stderr).toBe("");
		expect(h.setupRuns().length).toBe(1);
		await h.executor.dispose();
	});

	test("nothing declared, or the embedded base system, runs no setup", async () => {
		const none = harness(() => null);
		await none.executor.exec("true");
		expect(none.setupRuns().length).toBe(0);
		await none.executor.dispose();

		const builtin = harness(() => ({ key: "SETUP x", script: "SETUP x" }), {
			distro: { kind: "builtin" },
		});
		await builtin.executor.exec("true");
		expect(builtin.setupRuns().length).toBe(0);
		await builtin.executor.dispose();
	});

	test("a throwing setup reader becomes a warning", async () => {
		const h = harness(() => {
			throw new Error("db closed");
		});
		const r = await h.executor.exec("true");
		expect(r.exitCode).toBe(0);
		expect(r.stderr).toContain("reading the guest setup failed: db closed");
		await h.executor.dispose();
	});
});
