import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { MemoryFs } from "unkernel";
import { createClusterFs } from "../cluster-fs";
import { createUnkernelExecutor } from "../unkernel/executor";
import { GUEST_LIST_SCRIPT } from "../unkernel/guest-layer/guest";
import {
	GUEST_LAYER_FORMAT_VERSION,
	normalizeManifest,
	serializeManifest,
} from "../unkernel/guest-layer/manifest";
import { GuestLayerStore } from "../unkernel/guest-layer/store";
import { GuestLayerSync } from "../unkernel/guest-layer/sync";

let dir: string;
let image: string;
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "guest-layer-apply-bound-"));
	image = join(dir, "alpine.erofs");
	writeFileSync(image, new Uint8Array([0xe2, 0xe1, 0xf5, 0xe0]));
});
afterAll(() => cleanupTmpDirSync(dir));

/** Executor whose guest hangs forever in the layer listing that beforeCommand's apply starts with. */
function harness(name: string, applyWaitMs: number) {
	const store = new GuestLayerStore(join(dir, name, "store"));
	const manifest = store.putBytes(
		serializeManifest(
			normalizeManifest({
				v: GUEST_LAYER_FORMAT_VERSION,
				distro: "alpine",
				arch: "aarch64",
				image: "",
				entries: [],
			}),
		),
	);
	const sync = new GuestLayerSync({
		store,
		stagingDir: join(dir, name, "staging"),
		siteId: "local",
		readRow: () => ({
			v: 1,
			generation: 1,
			manifest,
			origin: "peer",
			files: 0,
			bytes: 0,
			arch: "aarch64",
			image: "",
		}),
		publishRow: () => {},
	});
	const commands: string[] = [];
	let boots = 0;
	const executor = createUnkernelExecutor({
		clusterFs: createClusterFs({ hostName: "t", syncEnabled: false }),
		platform: "linux",
		arch: "arm64",
		distro: { kind: "named", name: "alpine", offlineFallback: false },
		fetchDistro: async () => image,
		dataDisk: {
			path: join(dir, `${name}.kwdata`),
			create: async (p: string) => writeFileSync(p, new Uint8Array(4096)),
		},
		guestLayer: { sync, stagingDir: join(dir, name, "staging"), captureWaitMs: 50, applyWaitMs },
		loadModule: async () =>
			({
				MemoryFs,
				nodeFs: () => new MemoryFs(),
				createKernel: async () => {
					boots++;
					let resolveExit!: (r: { reason: string }) => void;
					return {
						exec: async (_c: string, args: string[]) => {
							if (args.includes(GUEST_LIST_SCRIPT)) return new Promise(() => {});
							commands.push(args.join(" "));
							return { stdout: "ran\n", stderr: "", exitCode: 0 };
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
	return { executor, store, commands, boots: () => boots };
}

const storeFree = (store: GuestLayerStore) => store.tryExclusive(() => {});

describe("guest layer apply before a command is bounded (#817)", () => {
	test("a guest hanging in the apply is stopped; the command still runs and later ones are not held", async () => {
		const h = harness("hang", 100);
		const started = Date.now();
		const first = await h.executor.exec("echo one");
		expect(Date.now() - started).toBeLessThan(5000);
		expect(first.stdout).toContain("ran");
		expect(first.stderr).toContain("guest root layer");
		expect(h.commands.some((c) => c.includes("echo one"))).toBe(true);
		// The hung guest was replaced and the store lock released.
		expect(h.boots()).toBeGreaterThanOrEqual(2);
		expect(storeFree(h.store)).toBe(true);
		const second = await h.executor.exec("echo two");
		expect(second.stdout).toContain("ran");
		expect(storeFree(h.store)).toBe(true);
		await h.executor.dispose();
	});

	test("cancelling the command ends a hanging apply promptly and releases the lock", async () => {
		const h = harness("cancel", 600_000);
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 100);
		const started = Date.now();
		await h.executor.exec("echo three", { signal: ac.signal });
		expect(Date.now() - started).toBeLessThan(5000);
		expect(storeFree(h.store)).toBe(true);
		await h.executor.dispose();
	});
});
