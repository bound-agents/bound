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

// #817: an apply killed partway through extracting a large file, in real
// throwaway guests. Nothing partial is published, and a later apply completes.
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

const BIG_MIB = 256;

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

// The guest clock read behind the intent window, against a real guest that
// stays up: the apply script runs, then reports failure.
for (const distro of ["alpine", "debian"] as const) {
	test(
		`a failed ${distro} apply closes its window from the guest's clocks (#869)`,
		{ skip: !live || !support.supported, timeout: 600_000 },
		async () => {
			const uk = (await import("unkernel/node")) as unknown as Uk;
			const dir = mkdtempSync(join(tmpdir(), `guest-layer-clock-${distro}-`));
			const kernel = loadUnkernelKernel();
			const image = await uk.fetchDistro(distro);
			const store = new GuestLayerStore(join(dir, "store"));
			try {
				const disk = join(dir, "a.kwdata");
				await createUnkernelDataDiskFromTemplate(uk, kernel, disk);
				const stagingHost = join(dir, "staging");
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
				await sh(vm, "mkdir -p /opt && echo data > /opt/file");
				const c = await captureFromGuest({
					runner: runnerFor(vm),
					store,
					paths: {
						upper: `/data/distros/${distro}/upper`,
						merged: "/",
						staging: GUEST_LAYER_STAGING_MOUNT,
						stagingHost,
					},
					volume: "v",
				});
				await sh(vm, "rm /opt/file");
				const row: GuestLayerRow = {
					v: 1,
					generation: 1,
					manifest: c.manifestHash,
					origin: "peer",
					files: c.files,
					bytes: c.bytes,
					arch: c.manifest.arch,
					image: c.manifest.image,
				};
				const sync = new GuestLayerSync({
					store,
					stagingDir: stagingHost,
					siteId: "local",
					readRow: () => row,
					publishRow: () => {},
				});
				const base = runnerFor(vm);
				const failing: GuestRunner = async (argv) => {
					const r = await base(argv);
					if (!argv[2]?.includes("apply.tar")) return r;
					return { exitCode: 1, stdout: "", stderr: "apply reported as failed" };
				};
				const warn = await sync.beforeCommand({ distro, dataDiskPath: disk, run: failing });
				expect(warn).toContain("apply reported as failed");
				const intent = readGuestLayerState(store, distro).applying;
				expect(intent?.paths).toContain("opt/file");
				// An unreadable clock leaves this null.
				expect(Number.isFinite(intent?.endedAt)).toBe(true);
				const guestNow = Number((await sh(vm, "date +%s")).trim());
				expect(intent?.endedAt as number).toBeGreaterThan(intent?.startedAt as number);
				expect(intent?.endedAt as number).toBeLessThan(guestNow + 5);
				await stop(vm);
			} finally {
				cleanupTmpDirSync(dir);
			}
		},
	);
}

for (const distro of ["alpine", "debian"] as const) {
	test(
		`a ${distro} apply killed mid-extract publishes nothing partial and completes later (#817)`,
		{ skip: !live || !support.supported, timeout: 1_200_000 },
		async () => {
			const uk = (await import("unkernel/node")) as unknown as Uk;
			const dir = mkdtempSync(join(tmpdir(), `guest-layer-interrupt-${distro}-`));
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
			try {
				// Origin: one large file.
				const a = await boot(join(dir, "a.kwdata"), true);
				const sum = (
					await sh(
						a.vm,
						`mkdir -p /opt && dd if=/dev/urandom of=/opt/big bs=1048576 count=${BIG_MIB} 2>/dev/null && sha256sum /opt/big`,
					)
				).split(" ")[0];
				const c = await captureFromGuest({
					runner: runnerFor(a.vm),
					store,
					paths: {
						upper: `/data/distros/${distro}/upper`,
						merged: "/",
						staging: GUEST_LAYER_STAGING_MOUNT,
						stagingHost: a.stagingHost,
					},
					volume: "v",
				});
				await stop(a.vm);
				const row: GuestLayerRow = {
					v: 1,
					generation: 1,
					manifest: c.manifestHash,
					origin: "peer",
					files: c.files,
					bytes: c.bytes,
					arch: c.manifest.arch,
					image: c.manifest.image,
				};

				// Target: kill the guest while tar -x is writing /opt/big.
				const diskB = join(dir, "b.kwdata");
				const published: GuestLayerRow[] = [];
				const make = (stagingDir: string) =>
					new GuestLayerSync({
						store,
						stagingDir,
						siteId: "local",
						readRow: () => row,
						publishRow: (_d, r) => {
							published.push(r);
						},
						retryMinMs: 0,
					});
				const b1 = await boot(diskB, true);
				// The intent window runs on the guest clock; the skew is logged for the record.
				const guestNow = Number((await sh(b1.vm, "date +%s")).trim());
				const skew = Math.abs(guestNow - Date.now() / 1000);
				console.info(`${distro}: guest/host clock skew ${skew.toFixed(2)} s`);
				expect(skew).toBeLessThan(2);
				const base = runnerFor(b1.vm);
				let killed = false;
				const killing: GuestRunner = async (argv) => {
					if (!argv[2]?.includes("apply.tar")) return base(argv);
					const pending = base(argv);
					// Guest exec is serialized behind the running script, so wait on the host
					// clock, flush what tar has written so far to the disk, then kill.
					await new Promise((res) => setTimeout(res, 250));
					await b1.vm.sync();
					killed = true;
					await b1.vm.stop();
					await Promise.race([pending, b1.vm.exited]);
					return { exitCode: 137, stdout: "", stderr: "guest killed mid-extract" };
				};
				const vm1 = { distro, dataDiskPath: diskB, run: killing };
				const warn1 = await make(b1.stagingHost).beforeCommand(vm1);
				await b1.vm.exited;
				expect(killed).toBe(true);
				expect(warn1).toContain("guest killed mid-extract");
				expect(readGuestLayerState(store, distro).applying?.paths).toContain("opt/big");

				// Restart: the partial file is on disk; a stop's capture publishes nothing.
				const b2 = await boot(diskB, false);
				const partial = Number(
					(await sh(b2.vm, "if [ -e /opt/big ]; then wc -c < /opt/big; else echo 0; fi")).trim(),
				);
				console.info(`${distro}: partial /opt/big ${partial} of ${BIG_MIB * 1048576} bytes`);
				expect(partial).toBeGreaterThan(0);
				expect(partial).toBeLessThan(BIG_MIB * 1048576);
				const sync2 = make(b2.stagingHost);
				const vm2 = { distro, dataDiskPath: diskB, run: runnerFor(b2.vm) };
				await sync2.onStop(vm2);
				const showPublished = (when: string) => {
					if (published.length === 0) return;
					const st = readGuestLayerState(store, distro);
					const entriesOf = (hash: string): Array<{ path: string }> =>
						store.has(hash) ? JSON.parse(store.readText(hash)).entries : [];
					const key = (e: unknown) => JSON.stringify(e);
					const rowKeys = new Set(entriesOf(row.manifest).map(key));
					const shown = published.map((r) => {
						const mine = entriesOf(r.manifest);
						const mineKeys = new Set(mine.map(key));
						return {
							row: r,
							notInRow: mine.filter((e) => !rowKeys.has(key(e))),
							onlyInRow: entriesOf(row.manifest).filter((e) => !mineKeys.has(key(e))),
						};
					});
					console.error(
						`${distro}: published ${when}: ${JSON.stringify({ shown, applying: st.applying }, null, 1)}`,
					);
				};
				showPublished("at stop");
				expect(published).toEqual([]);
				// A later apply completes.
				await sync2.beforeCommand(vm2);
				expect((await sh(b2.vm, "sha256sum /opt/big")).split(" ")[0]).toBe(sum);
				showPublished("after apply");
				expect(published).toEqual([]);
				const state = readGuestLayerState(store, distro);
				expect(state.base).toBe(row.manifest);
				expect(state.applying).toBeNull();
				await stop(b2.vm);
			} finally {
				cleanupTmpDirSync(dir);
			}
		},
	);
}
