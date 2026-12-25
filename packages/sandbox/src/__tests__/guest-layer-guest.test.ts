import { afterEach, describe, expect, it } from "bun:test";
import {
	appendFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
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
	GUEST_TAR_SCRIPT,
	type GuestLayerPaths,
	type GuestRunner,
	parseGuestListing,
} from "../unkernel/guest-layer/guest";
import { GuestLayerStore } from "../unkernel/guest-layer/store";

const dirs: string[] = [];
function tmp(): string {
	const d = mkdtempSync(join(tmpdir(), "guest-layer-sh-"));
	dirs.push(d);
	return d;
}
afterEach(() => {
	for (const d of dirs.splice(0)) cleanupTmpDirSync(d);
});

// The fake guest is the host's own /bin/sh with GNU stat on PATH (gstat on
// macOS), so the real scripts run against plain directories standing in for
// the upper layer, the merged root and the staging mount.
const gstat = Bun.which("gstat");
const shellUsable =
	process.platform !== "win32" && (process.platform === "linux" || gstat !== null);

function shellRunner(onRun?: (argv: string[]) => void): GuestRunner {
	const shim = tmp();
	if (gstat) symlinkSync(gstat, join(shim, "stat"));
	return async (argv) => {
		const proc = Bun.spawn(argv, {
			cwd: shim,
			env: { ...process.env, PATH: `${shim}:${process.env.PATH ?? ""}`, COPYFILE_DISABLE: "1" },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		onRun?.(argv);
		return { exitCode, stdout, stderr };
	};
}

const TRICKY = [
	"with space",
	"-rf",
	"--help",
	"semi;colon $(touch PWNED) `touch PWNED2` *star* back\\slash 'q' \"dq\" &amp|pipe",
];

function guest(): { paths: GuestLayerPaths; upper: string; merged: string } {
	const root = tmp();
	const upper = join(root, "upper");
	const merged = join(root, "merged");
	const staging = join(root, "staging");
	mkdirSync(join(merged, "usr/lib"), { recursive: true });
	writeFileSync(join(merged, "usr/lib/kw-distro"), "alpine\n");
	writeFileSync(join(merged, "usr/lib/kw-image"), "3.21-1\n");
	mkdirSync(upper);
	mkdirSync(staging);
	return { paths: { upper, merged, staging, stagingHost: staging }, upper, merged };
}

/** Write `rel` with `data` into both the upper layer and the merged root. */
function put(g: { upper: string; merged: string }, rel: string, data: string, upperToo = true) {
	for (const base of upperToo ? [g.upper, g.merged] : [g.merged]) {
		mkdirSync(join(base, rel, ".."), { recursive: true });
		writeFileSync(join(base, rel), data);
	}
}

describe.skipIf(!shellUsable)("guest layer scripts over a fake guest", () => {
	it("captures names with spaces, dashes and shell metacharacters without running them", async () => {
		const g = guest();
		const store = new GuestLayerStore(tmp());
		for (const name of TRICKY) put(g, `opt/app/${name}`, `content of ${name}`);
		put(g, "opt/app/new\nline", "never travels");
		mkdirSync(join(g.upper, "opt/app/-dir"));
		put(g, "opt/app/-dir/inner", "x");
		symlinkSync("with space", join(g.upper, "opt/app/link"));
		put(g, "root/.ssh/id_ed25519", "secret");
		// etc/conf is not opaque: the image still shows `b` through the upper dir.
		put(g, "etc/conf/a", "a");
		put(g, "etc/conf/b", "image copy", false);

		const result = await captureFromGuest({
			runner: shellRunner(),
			store,
			paths: g.paths,
			volume: "test volume",
		});
		const byPath = new Map(result.manifest.entries.map((e) => [e.path, e]));
		for (const name of TRICKY) {
			const e = byPath.get(`opt/app/${name}`);
			expect(e?.type).toBe("file");
			if (e?.type === "file") expect(store.readText(e.hash)).toBe(`content of ${name}`);
		}
		expect(byPath.get("opt/app/-dir/inner")?.type).toBe("file");
		expect(byPath.get("opt/app/link")).toMatchObject({ type: "symlink", target: "with space" });
		expect([...byPath.keys()].some((p) => p.includes("\n"))).toBe(false);
		expect([...byPath.keys()].some((p) => p.startsWith("root/.ssh"))).toBe(false);
		expect(byPath.get("opt/app")).toMatchObject({ type: "dir", opaque: true });
		expect(byPath.get("etc/conf")).toMatchObject({ type: "dir" });
		expect(byPath.get("etc/conf")).not.toHaveProperty("opaque");
		expect(result.manifest).toMatchObject({ distro: "alpine", image: "3.21-1" });
		expect(result.manifest.arch).not.toBe("");
		// Nothing a name spelled out ran, and the staging mount is left empty.
		for (const base of [g.upper, g.merged, g.paths.stagingHost]) {
			expect(existsSync(join(base, "PWNED"))).toBe(false);
			expect(existsSync(join(base, "opt/app/PWNED"))).toBe(false);
		}
		expect(readdirSync(g.paths.stagingHost)).toEqual([]);

		// A second capture over the same tree asks tar for nothing but directories and links.
		const again = await captureFromGuest({
			runner: shellRunner(),
			store,
			paths: g.paths,
			volume: "test volume",
			previous: result.manifest,
		});
		expect(again.manifestHash).toBe(result.manifestHash);
		const nonFiles = result.manifest.entries.filter((e) => e.type !== "file").length;
		expect(again.requested).toBe(nonFiles);
	});

	it("applies a captured layer into another guest, removing and pruning", async () => {
		const src = guest();
		const store = new GuestLayerStore(tmp());
		for (const name of TRICKY) put(src, `opt/app/${name}`, `content of ${name}`);
		symlinkSync("with space", join(src.upper, "opt/app/link"));
		const first = await captureFromGuest({
			runner: shellRunner(),
			store,
			paths: src.paths,
			volume: "v",
		});

		const dst = guest();
		// The receiving image has its own child under the opaque opt/app.
		put(dst, "opt/app/image-only", "hidden by the layer", false);
		const applied = await applyToGuest({
			runner: shellRunner(),
			store,
			paths: { ...dst.paths, merged: dst.merged },
			manifest: first.manifest,
			expect: { distro: "alpine", arch: first.manifest.arch },
		});
		for (const name of TRICKY) {
			expect(readFileSync(join(dst.merged, "opt/app", name), "utf8")).toBe(`content of ${name}`);
		}
		expect(readlinkSync(join(dst.merged, "opt/app/link"))).toBe("with space");
		expect(existsSync(join(dst.merged, "opt/app/image-only"))).toBe(false);
		expect(existsSync(join(dst.merged, "usr/lib/kw-distro"))).toBe(true);
		expect(applied.written).toBeGreaterThan(TRICKY.length);
		expect(readdirSync(dst.paths.stagingHost)).toEqual([]);

		// Deleting a file on the origin deletes it on the target.
		rmSync(join(src.upper, "opt/app/-rf"));
		rmSync(join(src.merged, "opt/app/-rf"));
		const second = await captureFromGuest({
			runner: shellRunner(),
			store,
			paths: src.paths,
			volume: "v",
			previous: first.manifest,
		});
		await applyToGuest({
			runner: shellRunner(),
			store,
			paths: dst.paths,
			manifest: second.manifest,
			from: first.manifest,
			expect: { distro: "alpine", arch: first.manifest.arch },
		});
		expect(existsSync(join(dst.merged, "opt/app/-rf"))).toBe(false);
		expect(existsSync(join(dst.merged, "opt/app/--help"))).toBe(true);
	});

	it("records a whiteout the listing reports and refuses a staged symlink", async () => {
		const g = guest();
		const store = new GuestLayerStore(tmp());
		put(g, "usr/bin/tool", "t");
		const base = shellRunner();
		// Unprivileged hosts cannot make char 0:0 nodes; the fake guest reports one.
		const withWhiteout: GuestRunner = async (argv) => {
			const r = await base(argv);
			if (argv[2] === GUEST_LIST_SCRIPT) {
				// The scripts get the run's own staging subdirectory (argv[5]).
				appendFileSync(join(argv[5] as string, "list"), "2180 0 0 0 0 0 0 ./usr/bin/gone\n");
			}
			return r;
		};
		const result = await captureFromGuest({
			runner: withWhiteout,
			store,
			paths: g.paths,
			volume: "v",
		});
		expect(result.manifest.entries.find((e) => e.path === "usr/bin/gone")).toEqual({
			path: "usr/bin/gone",
			type: "whiteout",
		});

		// The guest swaps its archive for a link to a host file: the host refuses to read it.
		const secret = join(tmp(), "host-secret");
		writeFileSync(secret, "host only");
		const planting: GuestRunner = async (argv) => {
			const r = await base(argv);
			if (argv[2] === GUEST_TAR_SCRIPT) {
				rmSync(join(argv[5] as string, "capture.tar"));
				symlinkSync(secret, join(argv[5] as string, "capture.tar"));
			}
			return r;
		};
		put(g, "usr/bin/new", "n");
		await expect(
			captureFromGuest({ runner: planting, store, paths: g.paths, volume: "v" }),
		).rejects.toThrow("not a regular file");
		expect(lstatSync(secret).isFile()).toBe(true);
	});
});

describe("parseGuestListing", () => {
	it("keeps spaces in names and ignores lines it cannot parse", () => {
		const listing = parseGuestListing(
			[
				"81a4 0 0 1700000000 12 0 0 ./a b/c d",
				"2180 0 0 0 0 0 0 ./gone",
				"garbage line",
				"41ed 1000 1000 5 4096 0 0 ./-dir",
			].join("\n"),
		);
		expect([...listing.keys()]).toEqual(["a b/c d", "gone", "-dir"]);
		expect(listing.get("a b/c d")).toMatchObject({ mode: 0o100644, size: 12, mtime: 1700000000 });
		expect(listing.get("-dir")).toMatchObject({ uid: 1000, gid: 1000 });
	});
});
