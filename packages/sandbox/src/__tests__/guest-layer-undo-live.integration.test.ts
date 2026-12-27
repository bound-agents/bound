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
import {
	type LayerEntry,
	parseManifest,
	planApply,
	serializeManifest,
} from "../unkernel/guest-layer/manifest";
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

// #951: overlayfs cannot make a deleted image file show again. A directory the
// apply deleted comes back opaque, and a pruned or half deleted one keeps whiteouts.
for (const how of ["deletes", "half deletes", "prunes"] as const)
	test(
		`an interrupted apply that ${how} an image directory shares no image deletion (#951)`,
		{ skip: !live || !support.supported, timeout: 600_000 },
		async () => {
			const uk = (await import("unkernel/node")) as unknown as Uk;
			const dir = mkdtempSync(join(tmpdir(), "guest-layer-undo-dir-live-"));
			const kernel = loadUnkernelKernel();
			const disk = join(dir, "a.kwdata");
			const stagingDir = join(dir, "staging");
			mkdirSync(stagingDir);
			const DIR = "etc/profile.d";
			try {
				await createUnkernelDataDiskFromTemplate(uk, kernel, disk);
				const guest = await uk.createKernel({
					kernel,
					distro: await uk.fetchDistro(distro),
					disks: [{ kind: "file", path: disk }],
					memoryMiB: 512,
					cpus: 1,
					jit: false,
					worker: true,
					mounts: { [GUEST_LAYER_STAGING_MOUNT]: uk.nodeFs(stagingDir) },
					log: () => {},
				});
				const image = (await sh(guest, `ls -A /${DIR}`)).trim().split("\n");
				expect(image[0]).toBeTruthy();
				await sh(guest, `echo mine > /${DIR}/mine`);
				const store = new GuestLayerStore(join(dir, "store"));
				const run = runnerFor(guest);
				const capture = () =>
					captureFromGuest({
						runner: run,
						store,
						paths: {
							upper: `/data/distros/${distro}/upper`,
							merged: "/",
							staging: GUEST_LAYER_STAGING_MOUNT,
							stagingHost: stagingDir,
						},
						volume: "v",
					});
				const first = (await capture()).manifest;
				const shown = first.entries.find((e) => e.path === DIR) as LayerEntry;
				expect(shown).not.toHaveProperty("opaque");
				const others = first.entries.filter((e) => !e.path.startsWith(DIR));
				const change: LayerEntry[] =
					how !== "prunes"
						? [{ path: DIR, type: "whiteout" }]
						: [{ ...shown, opaque: true } as LayerEntry];
				const rowOf = (generation: number, entries: LayerEntry[]): GuestLayerRow => ({
					v: 1,
					generation,
					manifest: store.putBytes(serializeManifest({ ...first, entries })),
					origin: "peer",
					files: 0,
					bytes: 0,
					arch: first.arch,
					image: first.image,
				});
				const published: GuestLayerRow[] = [];
				let current: GuestLayerRow | null = null;
				const sync = new GuestLayerSync({
					store,
					stagingDir,
					siteId: "local",
					readRow: () => current,
					publishRow: (_d, r) => {
						published.push(r);
					},
					retryMinMs: 0,
				});
				const vm = { distro, dataDiskPath: disk, run };
				await sync.onStop(vm);
				expect(published).toHaveLength(1);
				published.length = 0;

				// The script does its work, but the host never learns that it ended.
				current = rowOf(2, [...others, ...change]);
				const cut: GuestRunner = async (argv) => {
					if (how === "half deletes" && argv[2]?.includes("apply.tar")) {
						// As `rm -rf` leaves it when the guest stops before the directory itself goes.
						await sh(guest, `rm /${DIR}/mine '/${DIR}/${image[0]}'`);
						return { exitCode: 137, stdout: "", stderr: "cut" };
					}
					const r = await run(argv);
					return argv[2]?.includes("apply.tar") ? { ...r, exitCode: 137, stderr: "cut" } : r;
				};
				expect(await sync.beforeCommand({ ...vm, run: cut })).toContain("exit 137");
				current = null;
				const warning = await sync.beforeCommand(vm);
				expect(warning).toContain("could not undo");
				expect(await sh(guest, `cat /${DIR}/mine`)).toBe("mine\n");

				// What the guest really holds now, and what must not be shared.
				const held = (await capture()).manifest.entries;
				expect(image.length).toBeGreaterThan(1);
				const gone = how === "half deletes" ? image.slice(0, 1) : image;
				const lost = gone.map((n) => `${DIR}/${n}`);
				const named = how === "deletes" ? [DIR] : lost.sort();
				if (how === "deletes")
					expect(held.find((e) => e.path === DIR)).toMatchObject({ opaque: true });
				else for (const path of lost) expect(held).toContainEqual({ path, type: "whiteout" });
				expect(readGuestLayerState(store, distro).applying?.paths).toEqual(named);
				await sync.onStop(vm);
				expect(published).toEqual([]);

				// With a layer again, this guest shares its other changes but not those.
				current = rowOf(3, first.entries);
				await sync.beforeCommand(vm);
				await sh(guest, "mkdir -p /opt && echo own > /opt/own");
				await guest.sync();
				await sync.onStop(vm);
				const row = published.at(-1) as GuestLayerRow;
				const shared = parseManifest(store.readText(row.manifest)).entries;
				expect(shared.map((e) => e.path)).toContain("opt/own");
				expect(shared.filter((e) => e.type === "whiteout")).toEqual([]);
				expect(shared.find((e) => e.path === DIR)).not.toHaveProperty("opaque");

				if (how === "deletes") {
					// A directory this guest never changed, with one beneath it: a layer deletes
					// it and is cut, a newer one lists both again. Both come back opaque.
					const [P, S] = ["etc/apk", "etc/apk/keys"];
					expect((await sh(guest, `ls -A /${S}`)).trim()).not.toBe("");
					expect(shared.filter((e) => e.path.startsWith(P))).toEqual([]);
					current = rowOf(row.generation + 1, [...shared, { path: P, type: "whiteout" }]);
					expect(await sync.beforeCommand({ ...vm, run: cut })).toContain("exit 137");
					const dirs = [P, S].map((path) => ({ ...shown, path }) as LayerEntry);
					current = rowOf(row.generation + 2, [...shared, ...dirs]);
					const listed = parseManifest(store.readText(current.manifest));
					expect(await sync.beforeCommand(vm)).toContain(`/${P}, /${S}`);
					const end = readGuestLayerState(store, distro).applying?.endedAt as number;
					expect(end).toBeNumber();
					await sh(guest, `echo a > /${P}/added && echo a > /${S}/added`);
					await sh(guest, `touch -d @${end + 60} /${P} /${S}`);
					const now = (await capture()).manifest.entries;
					for (const path of [P, S])
						expect(now.find((e) => e.path === path)).toMatchObject({ opaque: true });
					await guest.sync();
					published.length = 0;
					await sync.onStop(vm);
					const next = parseManifest(store.readText(published.at(-1)?.manifest as string));
					expect(next.entries.map((e) => e.path)).toContain(`${S}/added`);
					expect(planApply(listed, next).opaqueDirs).toEqual([]);
				}
				await stop(guest);
			} finally {
				cleanupTmpDirSync(dir);
			}
		},
	);
