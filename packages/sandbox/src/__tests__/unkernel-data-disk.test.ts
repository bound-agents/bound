import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { MemoryFs } from "unkernel";
import { createClusterFs } from "../cluster-fs";
import {
	claimUnkernelDataDisk,
	createUnkernelDataDiskFromTemplate,
	ensureUnkernelDataDisk,
	guestDiskFullHint,
} from "../unkernel/data-disk";
import { createUnkernelExecutor, UNKERNEL_GUEST_PATH } from "../unkernel/executor";

let dir: string;
let image: string;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "unkernel-data-disk-"));
	image = join(dir, "root.erofs");
	writeFileSync(image, new Uint8Array([0xe2, 0xe1, 0xf5, 0xe0]));
});

afterAll(() => {
	cleanupTmpDirSync(dir);
});

const fakeCreate = (calls: string[]) => async (path: string) => {
	calls.push(path);
	writeFileSync(path, new Uint8Array(4096));
};

describe("ensureUnkernelDataDisk (#817)", () => {
	test("creates a missing image once (and its directory), then reuses it", async () => {
		const calls: string[] = [];
		const path = join(dir, "nested", "a.kwdata");
		const first = await ensureUnkernelDataDisk({ path, create: fakeCreate(calls) }, async () => {
			throw new Error("default must not run");
		});
		expect(first).toEqual({ path, sizeBytes: 4096, created: true });
		const again = await ensureUnkernelDataDisk({ path, create: fakeCreate(calls) }, async () => {});
		expect(again.created).toBe(false);
		expect(calls).toEqual([path]);
	});

	test("rejects a path that is a directory", async () => {
		const path = join(dir, "a-dir");
		mkdirSync(path);
		await expect(ensureUnkernelDataDisk({ path }, async () => {})).rejects.toThrow(
			"is not a regular file",
		);
	});
});

describe("claimUnkernelDataDisk (#828)", () => {
	test("one holder at a time per resolved path; release is idempotent", () => {
		const path = join(dir, "claim.kwdata");
		const release = claimUnkernelDataDisk(path);
		expect(release).not.toBeNull();
		expect(claimUnkernelDataDisk(join(dir, ".", "claim.kwdata"))).toBeNull();
		const other = claimUnkernelDataDisk(join(dir, "other.kwdata"));
		expect(other).not.toBeNull();
		release?.();
		release?.();
		const again = claimUnkernelDataDisk(path);
		expect(again).not.toBeNull();
		expect(claimUnkernelDataDisk(path)).toBeNull();
		again?.();
		other?.();
	});
});

describe("createUnkernelDataDiskFromTemplate (#828)", () => {
	// The smallest valid wasm module: magic plus version.
	const kernel = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

	test("writes the kernel's datadisk template to the path", async () => {
		const written: Array<[string, Uint8Array]> = [];
		const template = new Uint8Array([1, 2, 3]);
		await createUnkernelDataDiskFromTemplate(
			{
				bundledBoot: () => ({ datadisk: template }),
				createImageFromKwsparse: async (p, img) => {
					written.push([p, img]);
				},
			},
			kernel,
			"/x.kwdata",
		);
		expect(written).toEqual([["/x.kwdata", template]]);
	});

	test("rejects a kernel without a template", async () => {
		await expect(
			createUnkernelDataDiskFromTemplate(
				{ bundledBoot: () => ({}), createImageFromKwsparse: async () => {} },
				kernel,
				"/x.kwdata",
			),
		).rejects.toThrow("carries no data disk template");
	});
});

describe("guestDiskFullHint (#817)", () => {
	const disk = { path: "/x.kwdata", sizeBytes: 4 * 1024 ** 3, created: false };

	test("names the data disk volume and its limit", () => {
		const hint = guestDiskFullHint("tar: write error: No space left on device", disk);
		expect(hint).toContain("persistent data disk at /data");
		expect(hint).toContain("4096 MiB");
	});

	test("names the in-memory overlay without a data disk, including kw shim refusals", () => {
		const hint = guestDiskFullHint(
			"node: needs 240 MiB free in /root/.local/bin, and only 120 MiB is; not installed",
			null,
		);
		expect(hint).toContain("in-memory overlay");
	});

	test("ignores unrelated failures", () => {
		expect(guestDiskFullHint("sh: foo: not found", disk)).toBeNull();
	});
});

describe("executor data disk wiring (#817)", () => {
	type Boot = { disks?: Array<{ kind: string; path: string }> };
	type Exec = { args: string[]; opts: Record<string, unknown> };

	function harness(distro: { kind: "file"; path: string } | { kind: "builtin" }, stderr = "") {
		const boots: Boot[] = [];
		const execs: Exec[] = [];
		const syncs: number[] = [];
		const calls: string[] = [];
		const diskPath = join(dir, `disk-${Math.random().toString(16).slice(2)}.kwdata`);
		const executor = createUnkernelExecutor({
			clusterFs: createClusterFs({ hostName: "t", syncEnabled: false }),
			platform: "linux",
			arch: "arm64",
			distro,
			dataDisk: { path: diskPath, create: fakeCreate(calls) },
			loadModule: async () =>
				({
					MemoryFs,
					createKernel: async (opts: Boot) => {
						boots.push(opts);
						let resolveExit!: (r: { reason: string }) => void;
						return {
							exec: async (_c: string, args: string[], opts: Record<string, unknown>) => {
								execs.push({ args, opts });
								return { stdout: "", stderr, exitCode: stderr ? 1 : 0 };
							},
							sync: async () => {
								syncs.push(1);
								return true;
							},
							stop: () => resolveExit({ reason: "stopped" }),
							exited: new Promise<{ reason: string }>((r) => {
								resolveExit = r;
							}),
						};
					},
				}) as unknown as typeof import("unkernel"),
		});
		return { executor, boots, execs, syncs, calls, diskPath };
	}

	test("an image boot attaches the disk, drops the kw shims from PATH, and syncs before teardown", async () => {
		const h = harness({ kind: "file", path: image });
		await h.executor.exec("true", { env: { A: "1" } });
		expect(h.calls).toEqual([h.diskPath]);
		expect(h.boots[0]?.disks).toEqual([{ kind: "file", path: h.diskPath }]);
		expect(h.executor.activeDataDisk?.path).toBe(h.diskPath);
		expect(h.execs[0]?.opts.env).toEqual({ PATH: UNKERNEL_GUEST_PATH, A: "1" });
		expect(UNKERNEL_GUEST_PATH).not.toContain("/usr/lib/kw/bin");
		await h.executor.dispose();
		expect(h.syncs.length).toBe(1);

		// The next boot reuses the same image instead of creating another.
		await h.executor.exec("true");
		expect(h.calls.length).toBe(1);
		expect(h.boots[1]?.disks).toEqual([{ kind: "file", path: h.diskPath }]);
		await h.executor.dispose();
	});

	test("the embedded base system never gets the disk", async () => {
		const h = harness({ kind: "builtin" });
		await h.executor.exec("true");
		expect(h.calls).toEqual([]);
		expect(h.boots[0]?.disks).toBeUndefined();
		expect(h.executor.activeDataDisk).toBeNull();
		await h.executor.dispose();
		expect(existsSync(h.diskPath)).toBe(false);
	});

	test("a disk-full failure gains a line naming the volume", async () => {
		const h = harness({ kind: "file", path: image }, "apk: No space left on device\n");
		const r = await h.executor.exec("apk add nodejs");
		expect(r.stderr).toContain("apk: No space left on device\n");
		expect(r.stderr).toContain("persistent data disk at /data");
		await h.executor.dispose();
	});
});
