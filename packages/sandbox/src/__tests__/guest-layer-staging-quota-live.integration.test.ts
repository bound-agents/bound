import { expect } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { loadUnkernelKernel } from "../unkernel/assets";
import { createUnkernelDataDiskFromTemplate } from "../unkernel/data-disk";
import { checkUnkernelSupport } from "../unkernel/executor";
import { applyToGuest, captureFromGuest, type GuestRunner } from "../unkernel/guest-layer/guest";
import { stagingQuotaFs } from "../unkernel/guest-layer/staging-quota";
import { GuestLayerStore } from "../unkernel/guest-layer/store";
import { GUEST_LAYER_STAGING_MOUNT } from "../unkernel/guest-layer/sync";

// #869: a real guest filling the staging mount gets ENOSPC, the host
// directory stays within the quota plus at most SLACK (one in-flight write),
// also after the guest flushes its page cache, and a capture and apply
// through the same mount still work afterwards. Run with BOUND_LIVE_SANDBOX_NET=1.
const live = process.env.BOUND_LIVE_SANDBOX_NET === "1";
const support = checkUnkernelSupport();

const MIB = 1024 * 1024;
const QUOTA = 8 * MIB;
/** Most the host dir may exceed the quota by: one write the check let through. */
const SLACK = 1 * MIB;
const distro = "alpine";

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
	FsError: new (code: string, message: string) => Error;
}

function hostBytes(dir: string): number {
	let n = 0;
	for (const name of readdirSync(dir)) {
		const st = lstatSync(join(dir, name));
		n += st.size;
		if (st.isDirectory()) n += hostBytes(join(dir, name));
	}
	return n;
}

test(
	"a live guest filling the staging mount hits ENOSPC and the host dir stays bounded (#869)",
	{ skip: !live || !support.supported, timeout: 900_000 },
	async () => {
		const uk = (await import("unkernel/node")) as unknown as Uk;
		const dir = mkdtempSync(join(tmpdir(), "guest-layer-quota-live-"));
		const stagingHost = join(dir, "staging");
		mkdirSync(stagingHost);
		const disk = join(dir, "g.kwdata");
		const kernel = loadUnkernelKernel();
		try {
			await createUnkernelDataDiskFromTemplate(uk, kernel, disk);
			const vm = await uk.createKernel({
				kernel,
				distro: await uk.fetchDistro(distro),
				disks: [{ kind: "file", path: disk }],
				memoryMiB: 512,
				cpus: 1,
				jit: false,
				worker: true,
				mounts: {
					[GUEST_LAYER_STAGING_MOUNT]: stagingQuotaFs(
						uk.nodeFs(stagingHost) as never,
						stagingHost,
						{
							maxBytes: QUOTA,
							maxEntries: 64,
							makeError: (code, message) => new uk.FsError(code, message),
						},
					),
				},
				log: () => {},
			});
			const run: GuestRunner = async (argv) => {
				const r = await vm.exec(argv[0] as string, argv.slice(1), { user: "root", cwd: "/" });
				return { exitCode: r.exitCode ?? 128, stdout: String(r.stdout), stderr: String(r.stderr) };
			};
			const S = GUEST_LAYER_STAGING_MOUNT;
			const fill = await run([
				"/bin/sh",
				"-c",
				`dd if=/dev/zero of=${S}/fill bs=65536 count=512 2>&1; echo dd=$?; sync; echo 3 > /proc/sys/vm/drop_caches; echo flushed`,
			]);
			console.info(`guest fill output:\n${fill.stdout}`);
			expect(fill.stdout).toContain("No space left on device");
			expect(fill.stdout).not.toContain("dd=0");
			expect(fill.stdout).toContain("flushed");
			const used = hostBytes(stagingHost);
			console.info(`host staging dir after flush: ${used} bytes (quota ${QUOTA}, slack ${SLACK})`);
			expect(used).toBeLessThanOrEqual(QUOTA + SLACK);

			// Free it and run a normal capture and apply through the same mount.
			const free = await run([
				"/bin/sh",
				"-c",
				`rm -f ${S}/fill && mkdir -p /opt && echo hi > /opt/q`,
			]);
			expect(free.exitCode, free.stdout + free.stderr).toBe(0);
			const store = new GuestLayerStore(join(dir, "store"));
			const paths = {
				upper: `/data/distros/${distro}/upper`,
				merged: "/",
				staging: S,
				stagingHost,
			};
			const c = await captureFromGuest({ runner: run, store, paths, volume: "v" });
			expect(c.manifest.entries.some((e) => e.path === "opt/q")).toBe(true);
			const a = await applyToGuest({
				runner: run,
				store,
				paths,
				manifest: c.manifest,
				expect: { distro: c.manifest.distro, arch: c.manifest.arch },
			});
			expect(a.written).toBeGreaterThan(0);
			expect((await run(["/bin/cat", "/opt/q"])).stdout).toBe("hi\n");
			await vm.sync();
			await vm.stop();
			await vm.exited;
		} finally {
			cleanupTmpDirSync(dir);
		}
	},
);

test(
	"a live guest writing through a removed but open staging file is charged and gets ENOSPC (#869)",
	{ skip: !live || !support.supported, timeout: 900_000 },
	async () => {
		const uk = (await import("unkernel/node")) as unknown as Uk;
		const dir = mkdtempSync(join(tmpdir(), "guest-layer-quota-live-"));
		const rawHost = join(dir, "raw");
		const stagingHost = join(dir, "staging");
		mkdirSync(rawHost);
		mkdirSync(stagingHost);
		const disk = join(dir, "g.kwdata");
		const kernel = loadUnkernelKernel();
		try {
			await createUnkernelDataDiskFromTemplate(uk, kernel, disk);
			const vm = await uk.createKernel({
				kernel,
				distro: await uk.fetchDistro(distro),
				disks: [{ kind: "file", path: disk }],
				memoryMiB: 512,
				cpus: 1,
				jit: false,
				worker: true,
				mounts: {
					// Bare nodeFs: does the host file outlive its name while the guest holds it?
					"/run/raw": uk.nodeFs(rawHost),
					[GUEST_LAYER_STAGING_MOUNT]: stagingQuotaFs(
						uk.nodeFs(stagingHost) as never,
						stagingHost,
						{
							maxBytes: QUOTA,
							maxEntries: 64,
							makeError: (code, message) => new uk.FsError(code, message),
						},
					),
				},
				log: () => {},
			});
			const sh = async (script: string) => {
				const r = await vm.exec("/bin/sh", ["-c", script], { user: "root", cwd: "/" });
				return String(r.stdout) + String(r.stderr);
			};
			// 1. Without the quota: write 4 MiB through a removed file, drop the guest's
			// cache, and read it back through a second descriptor opened before the
			// remove. Bytes the host no longer held could not come back.
			const raw = await sh(
				"exec 3>/run/raw/u; exec 4</run/raw/u; rm /run/raw/u; ls /run/raw | wc -l; " +
					"dd if=/dev/urandom of=/tmp/src bs=65536 count=64 2>/dev/null; " +
					"dd if=/tmp/src bs=65536 count=64 >&3 2>/dev/null; echo w=$?; sync; " +
					"echo 3 > /proc/sys/vm/drop_caches; " +
					"a=$(sha256sum < /tmp/src); b=$(sha256sum <&4); " +
					'[ "$a" = "$b" ] && echo readback=same || echo readback=differs; exec 3>&- 4<&-',
			);
			console.info(`raw nodeFs, removed but open:\n${raw}`);
			expect(raw).toContain("w=0");
			expect(raw).toContain("readback=same");
			// 2. Through the quota: the removed file's bytes count, so the guest gets
			// ENOSPC, and the host keeps no more than the quota.
			const S = GUEST_LAYER_STAGING_MOUNT;
			const q = await sh(
				`exec 3>${S}/u; rm ${S}/u; dd if=/dev/zero bs=65536 count=512 >&3 2>&1; echo dd=$?; sync; ` +
					`dd if=/dev/zero of=${S}/v bs=65536 count=16 2>&1; echo dd2=$?; exec 3>&-; ` +
					`dd if=/dev/zero of=${S}/w bs=65536 count=16 2>&1; echo dd3=$?`,
			);
			console.info(`quota, removed but open:\n${q}`);
			expect(q).toContain("No space left on device");
			expect(q).not.toContain("dd=0");
			// While the removed file is open, a second file cannot use its space.
			expect(q).not.toContain("dd2=0");
			// Once its last handle closes, the space is free again.
			expect(q).toContain("dd3=0");
			expect(hostBytes(stagingHost)).toBeLessThanOrEqual(QUOTA + SLACK);
			await vm.stop();
			await vm.exited;
		} finally {
			cleanupTmpDirSync(dir);
		}
	},
);
