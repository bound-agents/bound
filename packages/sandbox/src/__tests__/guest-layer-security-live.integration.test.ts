import { expect } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { loadUnkernelKernel } from "../unkernel/assets";
import { createUnkernelDataDiskFromTemplate } from "../unkernel/data-disk";
import { checkUnkernelSupport } from "../unkernel/executor";
import { applyToGuest, type GuestRunner } from "../unkernel/guest-layer/guest";
import {
	GUEST_LAYER_FORMAT_VERSION,
	type LayerManifest,
	normalizeManifest,
} from "../unkernel/guest-layer/manifest";
import { GuestLayerStore } from "../unkernel/guest-layer/store";

// #817 security review B1, in a real alpine guest: a layer holding a link
// usr/x -> /home/user and a file usr/x/.profile must never make busybox tar
// write the file through the link. Run with
// BOUND_LIVE_SANDBOX_NET=1 bun test packages/sandbox/src/__tests__/guest-layer-security-live.integration.test.ts
const live = process.env.BOUND_LIVE_SANDBOX_NET === "1";
const support = checkUnkernelSupport();
const STAGING = "/run/bound/layer";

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

test(
	"an alpine guest never receives a file written through a layer symlink (#817 B1)",
	{ skip: !live || !support.supported, timeout: 600_000 },
	async () => {
		const uk = (await import("unkernel/node")) as unknown as Uk;
		const dir = mkdtempSync(join(tmpdir(), "guest-layer-sec-live-"));
		try {
			const kernel = loadUnkernelKernel();
			const image = await uk.fetchDistro("alpine");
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
				mounts: { [STAGING]: uk.nodeFs(stagingHost) },
				log: () => {},
			});
			let scripts = 0;
			const runner: GuestRunner = async (argv) => {
				scripts++;
				const r = await vm.exec(argv[0] as string, argv.slice(1), { user: "root", cwd: "/" });
				return { exitCode: r.exitCode ?? 128, stdout: String(r.stdout), stderr: String(r.stderr) };
			};
			const sh = async (script: string) => {
				const r = await vm.exec("/bin/sh", ["-c", script], { user: "root", cwd: "/" });
				return String(r.stdout);
			};
			const store = new GuestLayerStore(join(dir, "store"));
			const hash = store.putBytes("echo planted\n");
			const own = { uid: 0, gid: 0, mtime: 1_700_000_000 };
			const layer = (entries: LayerManifest["entries"]): LayerManifest =>
				normalizeManifest({
					v: GUEST_LAYER_FORMAT_VERSION,
					distro: "alpine",
					arch: "aarch64",
					image: "",
					entries,
				});
			const paths = {
				upper: "/data/distros/alpine/upper",
				merged: "/",
				staging: STAGING,
				stagingHost,
			};
			const expectGuest = { distro: "alpine", arch: "aarch64" };
			try {
				const hostile = layer([
					{ path: "usr/x", type: "symlink", ...own, target: "/home/user" },
					{ path: "usr/x/.profile", type: "file", mode: 0o644, ...own, size: 13, hash },
				]);
				await expect(
					applyToGuest({ runner, store, paths, manifest: hostile, expect: expectGuest }),
				).rejects.toThrow("usr/x/.profile lies beneath usr/x");
				const viaChain = layer([
					{ path: "usr/y", type: "symlink", ...own, target: "z" },
					{ path: "usr/z", type: "symlink", ...own, target: "../home" },
				]);
				await expect(
					applyToGuest({ runner, store, paths, manifest: viaChain, expect: expectGuest }),
				).rejects.toThrow("excluded /home");
				expect(scripts).toBe(0);
				expect(
					await sh(
						"ls -A /home/user/.profile 2>/dev/null || echo absent; ls -d /usr/x 2>/dev/null || echo nox",
					),
				).toBe("absent\nnox\n");

				// A safe layer with a link still applies; links land after the files.
				const safe = layer([
					{ path: "opt/sec", type: "dir", mode: 0o755, ...own },
					{ path: "opt/sec/run", type: "file", mode: 0o755, ...own, size: 13, hash },
					{ path: "usr/local/bin/sec", type: "symlink", ...own, target: "/opt/sec/run" },
				]);
				await applyToGuest({ runner, store, paths, manifest: safe, expect: expectGuest });
				expect(await sh("readlink /usr/local/bin/sec; sh /usr/local/bin/sec")).toBe(
					"/opt/sec/run\nplanted\n",
				);

				// #817 rework: entry types change under a layer the guest already holds.
				await sh(
					"mkdir -p /home/user /opt/ty/d && ln -s /home/user /usr/tx && echo f > /opt/ty/f && echo k > /opt/ty/d/k",
				);
				const held = layer([
					{ path: "opt/ty", type: "dir", mode: 0o755, ...own },
					{ path: "opt/ty/d", type: "dir", mode: 0o755, ...own },
					{ path: "opt/ty/d/k", type: "file", mode: 0o644, ...own, size: 13, hash },
					{ path: "opt/ty/f", type: "file", mode: 0o644, ...own, size: 13, hash },
					{ path: "usr/tx", type: "symlink", ...own, target: "/home/user" },
				]);
				const changed = layer([
					{ path: "opt/ty", type: "dir", mode: 0o755, ...own },
					{ path: "opt/ty/d", type: "file", mode: 0o644, ...own, size: 13, hash },
					{ path: "opt/ty/f", type: "dir", mode: 0o755, ...own },
					{ path: "opt/ty/f/in", type: "file", mode: 0o644, ...own, size: 13, hash },
					{ path: "usr/tx", type: "dir", mode: 0o755, ...own },
					{ path: "usr/tx/.profile", type: "file", mode: 0o644, ...own, size: 13, hash },
				]);
				await applyToGuest({
					runner,
					store,
					paths,
					manifest: changed,
					from: held,
					expect: expectGuest,
				});
				expect(
					await sh(
						"ls -A /home/user/.profile 2>/dev/null || echo absent; [ -d /usr/tx ] && ! [ -L /usr/tx ] && cat /usr/tx/.profile; [ -f /opt/ty/d ] && cat /opt/ty/d; cat /opt/ty/f/in",
					),
				).toBe("absent\necho planted\necho planted\necho planted\n");

				// #817 rework 2: an opaque root and an opaque etc with no children of their
				// own (an honest `rm -rf /root && mkdir /root` on the origin) never remove
				// excluded paths, at any depth; the target's other files go.
				await sh(
					"mkdir -p /root/.ssh /root/.claude/projects /root/.config/gh /root/.local/share/fish /root/.config/zsh && echo k > /root/.ssh/id_ed25519 && echo c > /root/.claude/projects/p && echo n > /root/notes && echo g > /root/.config/gh/hosts.yml && echo fh > /root/.local/share/fish/fish_history && echo zh > /root/.config/zsh/.zsh_history && echo o > /root/.config/own && echo m > /etc/own-file && touch /etc/resolv.conf /etc/hostname /etc/hosts",
				);
				const opaque = layer([
					{ path: "etc", type: "dir", mode: 0o755, ...own, opaque: true },
					{ path: "etc/issue", type: "file", mode: 0o644, ...own, size: 13, hash },
					{ path: "root", type: "dir", mode: 0o700, ...own, opaque: true },
				]);
				await applyToGuest({ runner, store, paths, manifest: opaque, expect: expectGuest });
				expect(
					await sh(
						"cat /root/.ssh/id_ed25519 /root/.claude/projects/p /root/.config/gh/hosts.yml /root/.local/share/fish/fish_history /root/.config/zsh/.zsh_history /etc/issue; for f in /etc/shadow /etc/hosts /etc/hostname /etc/resolv.conf; do [ -e $f ] && echo kept $f; done; ls -A /root/notes /root/.config/own /etc/own-file /etc/os-release 2>/dev/null; echo end",
					),
				).toBe(
					"k\nc\ng\nfh\nzh\necho planted\nkept /etc/shadow\nkept /etc/hosts\nkept /etc/hostname\nkept /etc/resolv.conf\nend\n",
				);
			} finally {
				await vm.sync();
				await vm.stop();
				await vm.exited;
			}
		} finally {
			cleanupTmpDirSync(dir);
		}
	},
);
