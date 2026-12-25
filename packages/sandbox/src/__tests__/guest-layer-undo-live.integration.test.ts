import { expect } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { loadUnkernelKernel } from "../unkernel/assets";
import { createUnkernelDataDiskFromTemplate } from "../unkernel/data-disk";
import { checkUnkernelSupport } from "../unkernel/executor";
import { captureFromGuest, type GuestRunner } from "../unkernel/guest-layer/guest";
import { readGuestLayerState } from "../unkernel/guest-layer/state";
import { GuestLayerStore } from "../unkernel/guest-layer/store";
import {
	GUEST_LAYER_STAGING_MOUNT,
	type GuestLayerRow,
	GuestLayerSync,
} from "../unkernel/guest-layer/sync";

// #869: undoing an interrupted apply in a real throwaway guest. The target
// applies layer 1, is killed while extracting layer 2, then the row is deleted:
// the next command puts layer 1's file back and publishes nothing.
// Run with BOUND_LIVE_SANDBOX_NET=1.
const live = process.env.BOUND_LIVE_SANDBOX_NET === "1";
const support = checkUnkernelSupport();

interface Vm {
	exec(
		file: string,
		args: string[],
		options: Record<string, unknown>,
	): Promise<{ stdout: unknown; stderr: unknown; exitCode: number | null }>;
	sync(): Promise<void>;
	stop(): unknown;
	exited: Promise<unknown>;
}
interface Uk {
	createKernel(options: Record<string, unknown>): Promise<Vm>;
	nodeFs(dir: string): unknown;
	fetchDistro(name: string): Promise<string>;
}

const BIG_MIB = 128;
const distro = "alpine";
function runnerFor(vm: Vm): GuestRunner {
	return async (argv) => {
		const r = await vm.exec(argv[0] as string, argv.slice(1), { user: "root", cwd: "/" });
		return { exitCode: r.exitCode ?? 128, stdout: String(r.stdout), stderr: String(r.stderr) };
	};
}

async function sh(vm: Vm, script: string) {
	const r = await runnerFor(vm)(["/bin/sh", "-c", script]);
	expect(r.exitCode, `${script}\n${r.stdout}\n${r.stderr}`).toBe(0);
	return r.stdout;
}

async function stop(vm: Vm) {
	await vm.sync();
	await vm.stop();
	await vm.exited;
}

test(
	"an interrupted apply whose row was deleted is undone in a live guest (#869)",
	{ skip: !live || !support.supported, timeout: 1_200_000 },
	async () => {
		const uk = (await import("unkernel/node")) as unknown as Uk;
		const dir = mkdtempSync(join(tmpdir(), "guest-layer-undo-live-"));
		const kernel = loadUnkernelKernel();
		const image = await uk.fetchDistro(distro);
		const store = new GuestLayerStore(join(dir, "store"));
		let bootN = 0;
		const boot = async (disk: string, fresh: boolean) => {
			if (fresh) await createUnkernelDataDiskFromTemplate(uk, kernel, disk);
			const stagingHost = join(dir, `staging-${bootN++}`);
			mkdirSync(stagingHost);
			const vm = await uk.createKernel({
				kernel,
				distro: image,
				disks: [{ kind: "file", path: disk }],
				memoryMiB: 512,
				cpus: 1,
				jit: false,
				worker: true,
				mounts: { [GUEST_LAYER_STAGING_MOUNT]: uk.nodeFs(stagingHost) },
				log: () => {},
			});
			return { vm, stagingHost };
		};
		const paths = (stagingHost: string) => ({
			upper: `/data/distros/${distro}/upper`,
			merged: "/",
			staging: GUEST_LAYER_STAGING_MOUNT,
			stagingHost,
		});
		const originRow = async (generation: number) => {
			const a = await boot(join(dir, `origin-${generation}.kwdata`), true);
			const sum = (
				await sh(
					a.vm,
					`mkdir -p /opt && dd if=/dev/urandom of=/opt/big bs=1048576 count=${BIG_MIB} 2>/dev/null && sha256sum /opt/big`,
				)
			).split(" ")[0];
			const c = await captureFromGuest({
				runner: runnerFor(a.vm),
				store,
				paths: paths(a.stagingHost),
				volume: "v",
			});
			await stop(a.vm);
			const row: GuestLayerRow = {
				v: 1,
				generation,
				manifest: c.manifestHash,
				origin: "peer",
				files: c.files,
				bytes: c.bytes,
				arch: c.manifest.arch,
				image: c.manifest.image,
			};
			return { row, sum, manifest: c.manifest };
		};
		try {
			const first = await originRow(1);
			let current: GuestLayerRow | null = first.row;
			const published: GuestLayerRow[] = [];
			const make = (stagingDir: string) =>
				new GuestLayerSync({
					store,
					stagingDir,
					siteId: "local",
					readRow: () => current,
					publishRow: (_d, r) => {
						published.push(r);
					},
					retryMinMs: 0,
				});
			const diskB = join(dir, "b.kwdata");
			const b1 = await boot(diskB, true);
			const sync1 = make(b1.stagingHost);
			const base = runnerFor(b1.vm);
			const vmClean = { distro, dataDiskPath: diskB, run: base };
			expect(await sync1.beforeCommand(vmClean)).toBeNull();
			expect((await sh(b1.vm, "sha256sum /opt/big")).split(" ")[0]).toBe(first.sum);
			// Layer 2 is captured only now: the target's collection after the layer 1
			// apply drops objects no state names, which layer 2's would have been.
			const second = await originRow(2);

			// Layer 2 arrives; the guest dies while tar -x rewrites /opt/big.
			current = second.row;
			let killed = false;
			const killing: GuestRunner = async (argv) => {
				if (!argv[2]?.includes("apply.tar")) return base(argv);
				const pending = base(argv);
				await new Promise((res) => setTimeout(res, 250));
				await b1.vm.sync();
				killed = true;
				await b1.vm.stop();
				await Promise.race([pending, b1.vm.exited]);
				return { exitCode: 137, stdout: "", stderr: "guest killed mid-extract" };
			};
			const warn1 = await sync1.beforeCommand({ distro, dataDiskPath: diskB, run: killing });
			// Fail, never hang on a guest nobody stopped, when the apply did not start.
			expect(killed, String(warn1)).toBe(true);
			await b1.vm.exited;
			expect(warn1).toContain("guest killed mid-extract");
			expect(readGuestLayerState(store, distro).applying?.paths).toContain("opt/big");

			// Restart with the row deleted: the next command undoes the apply.
			current = null;
			const b2 = await boot(diskB, false);
			const sync2 = make(b2.stagingHost);
			const vm2 = { distro, dataDiskPath: diskB, run: runnerFor(b2.vm) };
			const warn2 = await sync2.beforeCommand(vm2);
			expect(warn2).toContain("removed from the cluster");
			expect((await sh(b2.vm, "sha256sum /opt/big")).split(" ")[0]).toBe(first.sum);
			expect(readGuestLayerState(store, distro).applying).toBeNull();
			await sync2.onStop(vm2);
			expect(published).toEqual([]);
			await stop(b2.vm);
		} finally {
			cleanupTmpDirSync(dir);
		}
	},
);
