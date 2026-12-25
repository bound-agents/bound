import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { MemoryFs } from "unkernel";
import { createClusterFs } from "../cluster-fs";
import { createUnkernelExecutor } from "../unkernel/executor";
import { GUEST_LIST_SCRIPT } from "../unkernel/guest-layer/guest";
import { readGuestLayerState } from "../unkernel/guest-layer/state";
import { GuestLayerStore } from "../unkernel/guest-layer/store";
import { GuestLayerSync } from "../unkernel/guest-layer/sync";

let dir: string;
let image: string;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "guest-layer-exec-"));
	image = join(dir, "alpine.erofs");
	writeFileSync(image, new Uint8Array([0xe2, 0xe1, 0xf5, 0xe0]));
});
afterAll(() => cleanupTmpDirSync(dir));

/** Executor over a fake kernel; `hang` makes the guest layer listing never return. */
function harness(store: GuestLayerStore, diskPath: string, hang: boolean) {
	const listings: number[] = [];
	const sync = new GuestLayerSync({
		store,
		stagingDir: join(dir, "staging"),
		siteId: "local",
		readRow: () => null,
		publishRow: () => {},
	});
	const executor = createUnkernelExecutor({
		clusterFs: createClusterFs({ hostName: "t", syncEnabled: false }),
		platform: "linux",
		arch: "arm64",
		distro: { kind: "named", name: "alpine", offlineFallback: false },
		fetchDistro: async () => image,
		dataDisk: {
			path: diskPath,
			create: async (p: string) => writeFileSync(p, new Uint8Array(4096)),
		},
		guestLayer: { sync, stagingDir: join(dir, "staging"), captureWaitMs: 50 },
		loadModule: async () =>
			({
				MemoryFs,
				nodeFs: () => new MemoryFs(),
				createKernel: async () => {
					let resolveExit!: (r: { reason: string }) => void;
					return {
						exec: async (_c: string, args: string[]) => {
							if (args.includes(GUEST_LIST_SCRIPT)) {
								listings.push(1);
								if (hang) return new Promise(() => {});
								return { stdout: "", stderr: "guest broke", exitCode: 1 };
							}
							// A command that changes the data disk.
							writeFileSync(diskPath, new Uint8Array(8192).fill(listings.length + 1));
							return { stdout: "", stderr: "", exitCode: 0 };
						},
						sync: async () => true,
						stop: () => resolveExit({ reason: "stopped" }),
						exited: new Promise<{ reason: string }>((r) => {
							resolveExit = r;
						}),
					};
				},
			}) as unknown as typeof import("unkernel"),
	} as never);
	return { executor, listings };
}

describe("guest layer capture at executor teardown (#817)", () => {
	test("a capture hanging past the bound does not hold the stop, and reruns after a restart", async () => {
		const store = new GuestLayerStore(join(dir, "store"));
		const disk = join(dir, "disk.kwdata");

		const first = harness(store, disk, true);
		await first.executor.exec("apk add jq");
		const started = Date.now();
		await first.executor.dispose();
		// Bounded by captureWaitMs (50 ms here; 120 s in production), not by the hung guest.
		expect(Date.now() - started).toBeLessThan(5000);
		expect(first.listings.length).toBe(1);
		// Cut short: the disk is not stamped, so the change is still owed a capture.
		expect(readGuestLayerState(store, "alpine").disk).toBeNull();

		// "Restart": a fresh executor and sync over the same store and disk.
		const second = harness(new GuestLayerStore(store.root), disk, false);
		await second.executor.exec("true");
		await second.executor.dispose();
		expect(second.listings.length).toBe(1);
	});
});
