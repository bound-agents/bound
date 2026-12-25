import { afterEach, describe, expect, it } from "bun:test";
import {
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { captureFromGuest, STAGED_LIST_MAX_BYTES } from "../unkernel/guest-layer/guest";
import { isExcludedLayerPath } from "../unkernel/guest-layer/manifest";
import { GuestLayerStore } from "../unkernel/guest-layer/store";
import { readTar, TarWriter } from "../unkernel/guest-layer/tar";
import { captureLayerTree } from "../unkernel/guest-layer/tree";

const dirs: string[] = [];
function tmp(): string {
	const d = mkdtempSync(join(tmpdir(), "guest-layer-hard-"));
	dirs.push(d);
	return d;
}
afterEach(() => {
	for (const d of dirs.splice(0)) cleanupTmpDirSync(d);
});

const CREDENTIAL_PATHS = [
	"root/.claude/.credentials.json",
	"root/.claude.json",
	"root/.codex/auth.json",
	"root/.gemini/oauth_creds.json",
	"root/.config/opencode/auth.json",
	"root/.local/share/opencode/auth.json",
	"root/.cargo/credentials.toml",
	"root/.cargo/credentials",
	"root/.terraform.d/credentials.tfrc.json",
	"root/.vault-token",
	"root/.pgpass",
	"root/.my.cnf",
	"root/.yarnrc.yml",
	"root/.bunfig.toml",
	"root/.config/rclone/rclone.conf",
	"root/.s3cfg",
	"root/.boto",
	"root/.m2/settings.xml",
	"root/.gem/credentials",
	"root/.huggingface/token",
];

describe("guest layer hardening", () => {
	it("credential directories of the shimmed tools never enter a manifest", () => {
		const root = tmp();
		for (const p of CREDENTIAL_PATHS) {
			mkdirSync(join(root, p, ".."), { recursive: true });
			writeFileSync(join(root, p), "token");
		}
		mkdirSync(join(root, "usr/local/bin"), { recursive: true });
		writeFileSync(join(root, "usr/local/bin/claude"), "#!/bin/sh\n");
		const store = new GuestLayerStore(join(tmp(), "store"));
		const cap = captureLayerTree({
			store,
			root,
			distro: "alpine",
			arch: "aarch64",
			image: "1",
			volume: "v",
		});
		const paths = cap.manifest.entries.map((e) => e.path);
		expect(paths).toContain("usr/local/bin/claude");
		const files = cap.manifest.entries.filter((e) => e.type === "file").map((e) => e.path);
		expect(files).toEqual(["usr/local/bin/claude"]);
		const creds = [
			".claude",
			".claude.json",
			".codex",
			".gemini",
			".config/opencode",
			".local/share/opencode",
		];
		for (const p of paths) {
			for (const c of creds) expect(p === `root/${c}` || p.startsWith(`root/${c}/`)).toBe(false);
		}
		for (const p of CREDENTIAL_PATHS) expect(isExcludedLayerPath(p)).toBe(true);
		expect(readFileSync(store.objectPath(cap.manifestHash), "utf8")).not.toContain("token");
	});

	it("creates the store owner-only: 0700 directories, 0600 objects", async () => {
		if (process.platform === "win32") return;
		const store = new GuestLayerStore(join(tmp(), "store"));
		const a = store.putBytes("one");
		const b = store.putStream((w) => w(new TextEncoder().encode("two")));
		const data = new TextEncoder().encode("three");
		const { createHash } = await import("node:crypto");
		const c = createHash("sha256").update(data).digest("hex");
		await store.fetch(c, data.length, async (_h, off, len) => data.subarray(off, off + len));
		expect(statSync(store.root).mode & 0o777).toBe(0o700);
		expect(statSync(store.objectsDir).mode & 0o777).toBe(0o700);
		for (const h of [a, b.hash, c]) expect(statSync(store.objectPath(h)).mode & 0o777).toBe(0o600);
	});

	it("refuses an oversized guest listing before reading it", async () => {
		const staging = tmp();
		const store = new GuestLayerStore(join(tmp(), "store"));
		const runner = async (argv: string[]) => {
			// argv[5] is the run's own staging subdirectory under the guest mount "/s".
			const run = join(staging, (argv[5] as string).slice("/s/".length));
			writeFileSync(join(run, "probe"), "alpine\n1\naarch64\n");
			// Sparse file over the limit: the size check must fire, never a full read.
			const fd = openSync(join(run, "list"), "w");
			writeSync(fd, "x", STAGED_LIST_MAX_BYTES);
			closeSync(fd);
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		await expect(
			captureFromGuest({
				runner,
				store,
				paths: { upper: "/u", merged: "/", staging: "/s", stagingHost: staging },
				volume: "v",
			}),
		).rejects.toThrow(/staging file list holds \d+ bytes, over the/);
	});

	it("refuses tar numbers that are not non-negative safe integers", () => {
		const dir = tmp();
		const path = join(dir, "a.tar");
		const fd = openSync(path, "w");
		const tar = new TarWriter(fd);
		tar.add({ path: "f", type: "file", mode: 0o644, uid: 0, gid: 0, mtime: 1, size: 1 }, (w) =>
			w(new Uint8Array([65])),
		);
		tar.finish();
		closeSync(fd);
		const good = readFileSync(path);

		const reseal = (block: Uint8Array) => {
			block.fill(32, 148, 156);
			let sum = 0;
			for (let i = 0; i < 512; i++) sum += block[i] ?? 0;
			const text = `${sum.toString(8).padStart(6, "0")}\0 `;
			for (let i = 0; i < 8; i++) block[148 + i] = text.charCodeAt(i);
		};
		const parse = (bytes: Uint8Array) => {
			const p = join(dir, "b.tar");
			writeFileSync(p, bytes);
			const rfd = openSync(p, "r");
			try {
				readTar(rfd, () => {});
			} finally {
				closeSync(rfd);
			}
		};
		expect(() => parse(new Uint8Array(good))).not.toThrow();

		// GNU base-256 size far past 2^53.
		const huge = new Uint8Array(good);
		huge[124] = 0xff;
		huge.fill(0xff, 125, 136);
		reseal(huge);
		expect(() => parse(huge)).toThrow(/tar number out of range/);

		// Octal field holding a non-octal digit.
		const junk = new Uint8Array(good);
		junk.set(new TextEncoder().encode("9999999\0"), 108);
		reseal(junk);
		expect(() => parse(junk)).toThrow(/malformed tar number/);
	});
});
