import { afterEach, describe, expect, it } from "bun:test";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	applyToGuest,
	captureFromGuest,
	GUEST_LIST_SCRIPT,
	type GuestRunner,
} from "../unkernel/guest-layer/guest";
import {
	GUEST_LAYER_FORMAT_VERSION,
	type LayerEntry,
	type LayerManifest,
	mergeManifests,
	normalizeManifest,
	parseManifest,
	serializeManifest,
} from "../unkernel/guest-layer/manifest";
import { emptyGuestLayerState, writeGuestLayerState } from "../unkernel/guest-layer/state";
import { GuestLayerStore } from "../unkernel/guest-layer/store";
import { restoreLayerTree } from "../unkernel/guest-layer/tree";

const dirs: string[] = [];
function tmp(): string {
	const d = mkdtempSync(join(tmpdir(), "guest-layer-opaque-"));
	dirs.push(d);
	return d;
}
afterEach(() => {
	for (const d of dirs.splice(0)) cleanupTmpDirSync(d);
});

const shellUsable = process.platform !== "win32";

const runner: GuestRunner = async (argv) => {
	const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { exitCode, stdout, stderr };
};

// What the target holds before the layer arrives: secrets and volatile files
// the layer must never touch, next to the target's own files an opaque
// directory removes.
const EXCLUDED = [
	"root/.ssh/id_ed25519",
	"root/.claude/settings.json",
	"root/.claude.json",
	"root/.bash_history",
	// `root/.*_history` spans `/`: histories deep under root/.<dir> are excluded too.
	"root/.local/share/fish/fish_history",
	"root/.config/zsh/.zsh_history",
	"root/.config/gh/hosts.yml",
	"etc/shadow",
	"etc/hosts",
	"etc/ssh/ssh_host_ed25519_key",
];
const OWN = ["root/notes.txt", "root/.config/other/x", "etc/motd", "etc/ssh/sshd_config"];

function seed(dest: string) {
	for (const rel of [...EXCLUDED, ...OWN]) {
		mkdirSync(join(dest, rel, ".."), { recursive: true });
		writeFileSync(join(dest, rel), rel);
	}
	symlinkSync("/root/.ssh", join(dest, "etc/ssh-link"));
}

function layer(store: GuestLayerStore): LayerManifest {
	const own = { uid: 0, gid: 0, mtime: 1_700_000_000 };
	return normalizeManifest({
		v: GUEST_LAYER_FORMAT_VERSION,
		distro: "alpine",
		arch: "aarch64",
		image: "",
		entries: [
			// An honest `rm -rf /root && mkdir /root`, and an opaque /etc with one file.
			{ path: "root", type: "dir", mode: 0o700, ...own, opaque: true },
			{ path: "etc", type: "dir", mode: 0o755, ...own, opaque: true },
			{
				path: "etc/issue",
				type: "file",
				mode: 0o644,
				...own,
				size: 5,
				hash: store.putBytes("hello"),
			},
		],
	});
}

function check(dest: string) {
	for (const rel of EXCLUDED) expect(readFileSync(join(dest, rel), "utf8")).toBe(rel);
	for (const rel of OWN) expect(existsSync(join(dest, rel))).toBe(false);
	expect(existsSync(join(dest, "etc/ssh-link"))).toBe(false);
	expect(readFileSync(join(dest, "etc/issue"), "utf8")).toBe("hello");
}

describe.skipIf(!shellUsable)("opaque directories never remove excluded paths (#817)", () => {
	it("in the guest apply script", async () => {
		const root = tmp();
		const merged = join(root, "merged");
		const staging = join(root, "staging");
		mkdirSync(staging);
		seed(merged);
		const store = new GuestLayerStore(join(root, "store"));
		await applyToGuest({
			runner,
			store,
			paths: { upper: join(root, "upper"), merged, staging, stagingHost: staging },
			manifest: layer(store),
			expect: { distro: "alpine", arch: "aarch64" },
		});
		check(merged);
	});

	it("in the host tree restore", () => {
		const root = tmp();
		const dest = join(root, "dest");
		seed(dest);
		const store = new GuestLayerStore(join(root, "store"));
		restoreLayerTree({
			store,
			manifest: layer(store),
			dest,
			expect: { distro: "alpine", arch: "aarch64" },
		});
		check(dest);
	});
});

// #901: v0.0.342 to v0.0.346 flagged a directory opaque when its direct children
// were all in the upper layer, even when a child directory still showed image files.
const own = { uid: 0, gid: 0, mtime: 1_700_000_000 };

function rawManifest(entries: LayerEntry[]): LayerManifest {
	return { v: GUEST_LAYER_FORMAT_VERSION, distro: "alpine", arch: "aarch64", image: "1", entries };
}

/** What `apk add nodejs` published (usr flagged, usr/lib not), and a directory really recreated. */
function nodeLayer(store: GuestLayerStore): LayerManifest {
	const file = (path: string): LayerEntry => {
		const hash = store.putBytes(path);
		return { path, type: "file", mode: 0o644, ...own, size: path.length, hash };
	};
	const dir = (path: string, opaque: boolean): LayerEntry => ({
		path,
		type: "dir",
		mode: 0o755,
		...own,
		...(opaque ? { opaque } : {}),
	});
	return rawManifest([
		dir("etc", false),
		dir("etc/conf.d", true),
		file("etc/conf.d/new"),
		dir("etc/conf.d/sub", true),
		file("etc/conf.d/sub/new"),
		{ path: "etc/issue", type: "whiteout" },
		dir("usr", true),
		dir("usr/bin", false),
		file("usr/bin/node"),
		dir("usr/lib", false),
		file("usr/lib/libnode.so"),
	]);
}

const IMAGE_KEPT = ["usr/bin/find", "usr/lib/kw-distro", "usr/lib/libz.so.1", "usr/lib/apk/db/x"];
const IMAGE_DELETED = ["etc/conf.d/old", "etc/conf.d/sub/old", "etc/conf.d/gone/old", "etc/issue"];

function seedImage(dest: string) {
	for (const rel of [...IMAGE_KEPT, ...IMAGE_DELETED]) {
		mkdirSync(join(dest, rel, ".."), { recursive: true });
		writeFileSync(join(dest, rel), rel);
	}
}

function checkImage(dest: string) {
	const missing = IMAGE_KEPT.filter((rel) => !existsSync(join(dest, rel)));
	expect(missing).toEqual([]);
	const left = IMAGE_DELETED.filter((rel) => existsSync(join(dest, rel)));
	expect(left).toEqual([]);
	for (const rel of ["usr/bin/node", "usr/lib/libnode.so", "etc/conf.d/new", "etc/conf.d/sub/new"])
		expect(readFileSync(join(dest, rel), "utf8")).toBe(rel);
}

describe("a directory flagged opaque above one that still shows image files (#901)", () => {
	it.skipIf(!shellUsable)("keeps the image files in the guest apply script", async () => {
		const root = tmp();
		const merged = join(root, "merged");
		const staging = join(root, "staging");
		mkdirSync(staging);
		seedImage(merged);
		const store = new GuestLayerStore(join(root, "store"));
		await applyToGuest({
			runner,
			store,
			paths: { upper: join(root, "upper"), merged, staging, stagingHost: staging },
			manifest: nodeLayer(store),
			expect: { distro: "alpine", arch: "aarch64" },
		});
		checkImage(merged);
	});

	it("keeps the image files in the host tree restore", () => {
		const root = tmp();
		const dest = join(root, "dest");
		seedImage(dest);
		const store = new GuestLayerStore(join(root, "store"));
		restoreLayerTree({
			store,
			manifest: nodeLayer(store),
			dest,
			expect: { distro: "alpine", arch: "aarch64" },
		});
		checkImage(dest);
	});

	it("is read from a published manifest without the flag", () => {
		const store = new GuestLayerStore(tmp());
		const parsed = parseManifest(JSON.stringify(nodeLayer(store)));
		const flagged = parsed.entries.filter((e) => e.type === "dir" && e.opaque).map((e) => e.path);
		expect(flagged).toEqual(["etc/conf.d", "etc/conf.d/sub"]);
	});

	it("loses the flag when a merge puts a directory that shows image files beneath it", () => {
		const dir = (path: string, opaque = false): LayerEntry => ({
			path,
			type: "dir",
			mode: 0o755,
			...own,
			...(opaque ? { opaque } : {}),
		});
		// One host recreated opt while the other installed into opt/lib of the image's opt.
		const base = rawManifest([dir("opt")]);
		const local = rawManifest([dir("opt", true), dir("opt/own", true)]);
		const remote = rawManifest([dir("opt"), dir("opt/lib")]);
		expect(mergeManifests(base, local, remote).manifest.entries).toEqual([
			dir("opt"),
			dir("opt/lib"),
			dir("opt/own", true),
		]);
	});

	it.skipIf(process.platform !== "linux" && Bun.which("gstat") === null)(
		"is captured without the flag, and a recreated directory with it",
		async () => {
			const root = tmp();
			const [upper, merged, staging, shim] = ["upper", "merged", "staging", "shim"].map((n) => {
				mkdirSync(join(root, n));
				return join(root, n);
			}) as [string, string, string, string];
			const gstat = Bun.which("gstat");
			if (gstat) symlinkSync(gstat, join(shim, "stat"));
			const layerFiles = ["usr/bin/node", "usr/lib/libnode.so", "etc/conf.d/sub/new"];
			for (const [base, rels] of [
				[upper, layerFiles],
				[merged, [...layerFiles, ...IMAGE_KEPT, "etc/motd"]],
			] as const) {
				for (const rel of rels) {
					mkdirSync(join(base, rel, ".."), { recursive: true });
					writeFileSync(join(base, rel), rel === "usr/lib/kw-distro" ? "alpine\n" : rel);
				}
			}
			const captured = await captureFromGuest({
				runner: (argv) =>
					runner(["/usr/bin/env", `PATH=${shim}:${process.env.PATH ?? ""}`, ...argv]),
				store: new GuestLayerStore(join(root, "store")),
				paths: { upper, merged, staging, stagingHost: staging },
				volume: "v",
			});
			const flagged = captured.manifest.entries
				.filter((e) => e.type === "dir" && e.opaque)
				.map((e) => e.path);
			expect(flagged).toEqual(["etc/conf.d", "etc/conf.d/sub"]);
		},
	);

	it.skipIf(process.platform !== "linux" && Bun.which("gstat") === null)(
		"refuses to capture a guest such an apply damaged, and only that",
		async () => {
			const root = tmp();
			const [upper, merged, staging, shim] = ["upper", "merged", "staging", "shim"].map((n) => {
				mkdirSync(join(root, n));
				return join(root, n);
			}) as [string, string, string, string];
			const gstat = Bun.which("gstat");
			if (gstat) symlinkSync(gstat, join(shim, "stat"));
			const put = (base: string, rel: string, data = rel) => {
				mkdirSync(join(base, rel, ".."), { recursive: true });
				writeFileSync(join(base, rel), data);
			};
			for (const base of [upper, merged]) put(base, "usr/bin/node");
			put(merged, "usr/lib/kw-distro", "alpine\n");
			put(merged, "usr/bin/find");
			const store = new GuestLayerStore(join(root, "store"));
			const save = (manifest: LayerManifest) =>
				writeGuestLayerState(store, {
					...emptyGuestLayerState("alpine"),
					base: store.putBytes(serializeManifest(manifest)),
				});
			// Unprivileged hosts cannot make whiteout nodes; the listing reports them.
			const capture = (whiteouts: string[]) =>
				captureFromGuest({
					runner: async (argv) => {
						const r = await runner([
							"/usr/bin/env",
							`PATH=${shim}:${process.env.PATH ?? ""}`,
							...argv,
						]);
						if (argv[2] === GUEST_LIST_SCRIPT)
							for (const p of whiteouts)
								appendFileSync(join(argv[5] as string, "list"), `2180 0 0 0 0 0 0 ./${p}\n`);
						return r;
					},
					store,
					paths: { upper, merged, staging, stagingHost: staging },
					volume: "v",
				});
			const old = nodeLayer(store);
			save(old);
			// The guest that published the flag, still whole, with one tool deleted by hand.
			const healthy = await capture(["usr/bin/xxd"]);
			expect(healthy.manifest.entries).toContainEqual({ path: "usr/bin/xxd", type: "whiteout" });

			rmSync(join(merged, "usr/bin/find"));
			await expect(capture(["usr/bin/find"])).rejects.toThrow("every image file in /usr/bin");
			// The same deletions with no such flag behind them are the user's own.
			save(normalizeManifest(old));
			const own = await capture(["usr/bin/find"]);
			expect(own.manifest.entries).toContainEqual({ path: "usr/bin/find", type: "whiteout" });
		},
	);
});
