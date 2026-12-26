import { expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { loadUnkernelKernel } from "../unkernel/assets";
import { createUnkernelDataDiskFromTemplate } from "../unkernel/data-disk";
import { checkUnkernelSupport } from "../unkernel/executor";
import {
	applyToGuest,
	captureFromGuest,
	type GuestLayerPaths,
	type GuestRunner,
} from "../unkernel/guest-layer/guest";
import { sameLayer, serializeManifest } from "../unkernel/guest-layer/manifest";
import { emptyGuestLayerState, writeGuestLayerState } from "../unkernel/guest-layer/state";
import { GuestLayerStore } from "../unkernel/guest-layer/store";
import { type GuestLayerRow, GuestLayerSync } from "../unkernel/guest-layer/sync";

// #817 guest root layer, in real guests: install with the package manager and
// by copying files, delete an image file, replace an image directory, capture
// the overlay upper layer, apply it to a second fresh data disk, and run the
// installed programs there with no network device. Downloads packages.
// Run with BOUND_LIVE_SANDBOX_NET=1 bun test packages/sandbox/src/__tests__/guest-layer-live.integration.test.ts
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
	directBackend(): unknown;
	fetchDistro(name: string): Promise<string>;
	bundledBoot(module: WebAssembly.Module): { datadisk?: Uint8Array | null };
	createImageFromKwsparse(path: string, image: Uint8Array): Promise<unknown>;
}

const STAGING = "/run/bound/layer";

const INSTALL: Record<string, string> = {
	alpine: "apk add --no-cache jq",
	debian:
		"apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends jq",
};

// Copied files with a non-default mode and owner, a relative and an absolute
// symlink, a deleted image file (whiteout) and an image directory replaced by
// a fresh one (opaque).
const CHANGES = `set -eu
mkdir -p /opt/tool
printf '#!/bin/sh\\necho copied-ok\\n' > /opt/tool/hi
chmod 750 /opt/tool/hi
chown 1000:1000 /opt/tool/hi
printf 'data' > '/opt/tool/with space'
chmod 604 '/opt/tool/with space'
ln -s ../../../opt/tool/hi /usr/local/bin/hi
ln -s /opt/tool/hi /usr/local/bin/hi-abs
test -e /etc/issue
rm /etc/issue
ls /etc/profile.d | grep -q .
rm -rf /etc/profile.d
mkdir /etc/profile.d
echo 'export ONLY=1' > /etc/profile.d/only.sh
`;
const CHECK = `set -eu
jq --version
hi
hi-abs
stat -c '%a %u %g' /opt/tool/hi '/opt/tool/with space'
readlink /usr/local/bin/hi
readlink /usr/local/bin/hi-abs
if [ -e /etc/issue ]; then echo issue-present; else echo issue-gone; fi
ls -A /etc/profile.d
`;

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

async function openLive(distro: string) {
	const uk = (await import("unkernel/node")) as unknown as Uk;
	const dir = mkdtempSync(join(tmpdir(), `guest-layer-live-${distro}-`));
	const kernel = loadUnkernelKernel();
	const image = await uk.fetchDistro(distro);
	const store = new GuestLayerStore(join(dir, "store"));
	const boot = async (name: string, net: boolean) => {
		const disk = join(dir, `${name}.kwdata`);
		await createUnkernelDataDiskFromTemplate(uk, kernel, disk);
		const stagingHost = join(dir, `staging-${name}`);
		mkdirSync(stagingHost);
		const vm = await uk.createKernel({
			kernel,
			distro: image,
			disks: [{ kind: "file", path: disk }],
			memoryMiB: 512,
			cpus: 1,
			jit: false,
			worker: true,
			...(net ? { net: { kind: "net", backend: { kind: "direct" } } } : {}),
			mounts: { [STAGING]: uk.nodeFs(stagingHost) },
			log: () => {},
		});
		const paths: GuestLayerPaths = {
			upper: `/data/distros/${distro}/upper`,
			merged: "/",
			staging: STAGING,
			stagingHost,
		};
		return { vm, paths };
	};
	return { dir, store, boot };
}

// Every image file and link, listed before the guest changes; read back with
// shell builtins only, since a broken apply removes tools such as find.
const LIST_IMAGE = `find / -xdev \\( -path /data -o -path /home -o -path /proc -o -path /run -o -path /sys -o -path /dev -o -path /tmp -o -path /var/cache \\) -prune -o \\( -type f -o -type l \\) -print > /tmp/image-files; grep -c . /tmp/image-files`;
const MISSING_IMAGE = `while IFS= read -r f; do [ -e "$f" ] || [ -L "$f" ] || echo "$f"; done < /tmp/image-files`;

test(
	"nodejs installed on one alpine guest runs on a fresh one without deleting image files (#901)",
	{ skip: !live || !support.supported, timeout: 1_200_000 },
	async () => {
		const { dir, store, boot } = await openLive("alpine");
		try {
			const a = await boot("a", true);
			await sh(a.vm, LIST_IMAGE);
			await sh(a.vm, "apk add --no-cache nodejs");
			const goneOnA = await sh(a.vm, MISSING_IMAGE);
			const captured = await captureFromGuest({
				runner: runnerFor(a.vm),
				store,
				paths: a.paths,
				volume: "guest root layer of alpine",
			});
			await stop(a.vm);

			const b = await boot("b", false);
			const total = Number(await sh(b.vm, LIST_IMAGE));
			expect(total).toBeGreaterThan(50);
			await applyToGuest({
				runner: runnerFor(b.vm),
				store,
				paths: b.paths,
				manifest: captured.manifest,
				expect: { distro: "alpine", arch: "aarch64" },
			});
			const goneOnB = await sh(b.vm, MISSING_IMAGE);
			const flagged = captured.manifest.entries.flatMap((e) =>
				e.type === "dir" ? [`${e.path}${e.opaque ? " opaque" : ""}`] : [],
			);
			console.info(`image files ${total}; layer directories: ${flagged.join(", ")}`);
			expect(goneOnB).toBe(goneOnA);
			expect(await sh(b.vm, "node -p '6*7'")).toBe("42\n");
			// The receiver can capture again and publishes no deletion of its own.
			const again = await captureFromGuest({
				runner: runnerFor(b.vm),
				store,
				paths: b.paths,
				volume: "guest root layer of alpine",
				previous: captured.manifest,
			});
			await stop(b.vm);
			expect(sameLayer(again.manifest, captured.manifest)).toBe(true);

			// The same layer as v0.0.342 to v0.0.346 published it: usr flagged opaque.
			const old = {
				...captured.manifest,
				entries: captured.manifest.entries.map((e) =>
					e.type === "dir" && e.path === "usr" ? { ...e, opaque: true } : e,
				),
			};
			const oldHash = store.putBytes(serializeManifest(old));
			const c = await boot("c", false);
			await sh(c.vm, LIST_IMAGE);
			await applyToGuest({
				runner: runnerFor(c.vm),
				store,
				paths: c.paths,
				manifest: old,
				expect: { distro: "alpine", arch: "aarch64" },
			});
			expect(await sh(c.vm, MISSING_IMAGE)).toBe(goneOnA);

			// What an old apply left of usr/sbin: real whiteouts, and nothing publishable.
			writeGuestLayerState(store, {
				...emptyGuestLayerState("alpine"),
				base: oldHash,
				baseGeneration: 1,
			});
			const captureC = () =>
				captureFromGuest({ runner: runnerFor(c.vm), store, paths: c.paths, volume: "v" });
			expect(sameLayer((await captureC()).manifest, captured.manifest)).toBe(true);
			await sh(
				c.vm,
				`cd /usr/sbin; for f in * .[!.]*; do [ -e "${c.paths.upper}/usr/sbin/$f" ] || rm -rf -- "$f"; done`,
			);
			await expect(captureC()).rejects.toThrow("every image file in /usr/sbin");
			await stop(c.vm);

			// The documented repair: a new disk and no state file. The layer comes back,
			// and the reset guest publishes nothing.
			rmSync(join(store.root, "state-alpine.json"));
			const d = await boot("d", false);
			await sh(d.vm, LIST_IMAGE);
			const published: GuestLayerRow[] = [];
			const sync = new GuestLayerSync({
				store,
				stagingDir: d.paths.stagingHost,
				siteId: "local",
				readRow: () => ({
					v: 1,
					generation: 1,
					manifest: oldHash,
					origin: "peer",
					files: captured.files,
					bytes: captured.bytes,
					arch: old.arch,
					image: old.image,
				}),
				publishRow: (_distro, row) => {
					published.push(row);
				},
			});
			const vm = {
				distro: "alpine",
				dataDiskPath: join(dir, "d.kwdata"),
				run: runnerFor(d.vm),
			};
			expect(await sync.beforeCommand(vm)).toBeNull();
			expect(await sh(d.vm, MISSING_IMAGE)).toBe(goneOnA);
			expect(await sh(d.vm, "node -p '6*7'")).toBe("42\n");
			await sync.onStop(vm);
			expect(await sync.beforeCommand(vm)).toBeNull();
			expect(published).toEqual([]);
			await stop(d.vm);
		} finally {
			cleanupTmpDirSync(dir);
		}
	},
);

for (const distro of ["alpine", "debian"] as const) {
	test(
		`a ${distro} guest layer captured on one disk runs from another, offline (#817)`,
		{ skip: !live || !support.supported, timeout: 1_200_000 },
		async () => {
			const { dir, store, boot } = await openLive(distro);
			try {
				const a = await boot("a", true);
				await sh(a.vm, INSTALL[distro] as string);
				await sh(a.vm, CHANGES);
				const before = await sh(a.vm, CHECK);
				const captured = await captureFromGuest({
					runner: runnerFor(a.vm),
					store,
					paths: a.paths,
					volume: `guest root layer of ${distro}`,
				});
				await stop(a.vm);
				const byPath = new Map(captured.manifest.entries.map((e) => [e.path, e]));
				expect(captured.manifest.distro).toBe(distro);
				expect(captured.manifest.arch).toBe("aarch64");
				expect(byPath.get("etc/issue")).toEqual({ path: "etc/issue", type: "whiteout" });
				expect(byPath.get("etc/profile.d")).toMatchObject({ type: "dir", opaque: true });
				expect(byPath.get("opt/tool/hi")).toMatchObject({
					type: "file",
					mode: 0o750,
					uid: 1000,
					gid: 1000,
				});
				expect(byPath.get("usr/local/bin/hi")).toMatchObject({
					type: "symlink",
					target: "../../../opt/tool/hi",
				});
				expect(byPath.get("usr/bin/jq")?.type).toBe("file");
				const dirs = captured.manifest.entries.flatMap((e) =>
					e.type === "dir" ? [`${e.path}${e.opaque ? " opaque" : ""}`] : [],
				);
				console.info(
					`${distro}: ${captured.files} files, ${captured.bytes} bytes, ${captured.manifest.entries.length} entries, skipped ${captured.skipped.length}; directories: ${dirs.join(", ")}`,
				);

				const b = await boot("b", false);
				const offline = await runnerFor(b.vm)(["/bin/sh", "-c", "command -v jq || echo none"]);
				expect(offline.stdout.trim()).toBe("none");
				const applied = await applyToGuest({
					runner: runnerFor(b.vm),
					store,
					paths: b.paths,
					manifest: captured.manifest,
					expect: { distro, arch: "aarch64" },
				});
				expect(applied.unrestorable).toEqual([]);
				const after = await sh(b.vm, CHECK);
				await stop(b.vm);
				expect(after).toBe(before);
				expect(after).toContain("copied-ok\ncopied-ok\n750 1000 1000\n604 0 0\n");
				expect(after).toContain("issue-gone\nonly.sh\n");
				console.info(after);
			} finally {
				cleanupTmpDirSync(dir);
			}
		},
	);
}
