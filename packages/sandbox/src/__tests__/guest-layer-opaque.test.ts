import { afterEach, describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { applyToGuest, type GuestRunner } from "../unkernel/guest-layer/guest";
import {
	GUEST_LAYER_FORMAT_VERSION,
	type LayerManifest,
	normalizeManifest,
} from "../unkernel/guest-layer/manifest";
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
