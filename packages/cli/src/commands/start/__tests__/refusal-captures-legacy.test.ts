import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RefusalCaptureRecorder } from "@bound/llm";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { legacyCaptureStore, protectCapturePaths } from "../refusal-captures-legacy";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await cleanupTmpDir(root);
});
async function directory() {
	const dir = await mkdtemp(join(tmpdir(), "capture-legacy-"));
	roots.push(dir);
	return dir;
}

test("legacy retention protects directory and captures, prunes expired pairs, and preserves unrelated files", async () => {
	const dir = await directory();
	const old = "0000000001000-old";
	const fresh = "0000000002000-new";
	for (const name of [`${old}.body`, `${old}.json`, `${fresh}.body`, `${fresh}.json`, "notes.txt"])
		await writeFile(join(dir, name), "private");
	const protectedPaths: string[] = [];
	const store = legacyCaptureStore(dir, async (path) => {
		protectedPaths.push(path);
	});
	const recorder = new RefusalCaptureRecorder({
		store,
		retentionMs: 100,
		maxFiles: 50,
		clock: () => 2000,
	});
	await recorder.prune();
	expect((await readdir(dir)).sort()).toEqual([`${fresh}.body`, `${fresh}.json`, "notes.txt"]);
	expect(protectedPaths).toContain(dir);
	expect(protectedPaths).toContain(join(dir, `${fresh}.body`));
	expect(protectedPaths).toContain(join(dir, `${fresh}.json`));
});

test.skipIf(process.platform === "win32")(
	"legacy sweep never follows a symlink directory",
	async () => {
		const root = await directory();
		const target = join(root, "target");
		await mkdir(target);
		await writeFile(join(target, "0000000001000-a.body"), "untouched");
		const link = join(root, "link");
		await symlink(target, link);
		const store = legacyCaptureStore(link, async () => {
			throw new Error("must not protect target");
		});
		let error: unknown;
		try {
			await store.list();
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(Error);
		expect(await readdir(target)).toEqual(["0000000001000-a.body"]);
	},
);

test.skipIf(process.platform === "win32")(
	"one path that cannot be protected is reported and does not skip the others",
	async () => {
		const dir = await directory();
		const first = join(dir, "first");
		const last = join(dir, "last");
		for (const path of [first, last]) await writeFile(path, "private", { mode: 0o644 });
		let failed = false;
		try {
			await protectCapturePaths(
				[first, join(dir, "missing"), last].map((path) => ({ path, directory: false })),
			);
		} catch {
			failed = true;
		}
		expect(failed).toBe(true);
		for (const path of [first, last]) expect((await stat(path)).mode & 0o777).toBe(0o600);
	},
);

test.skipIf(process.platform !== "win32")(
	"real Windows capture ACL removes foreign grants under a non-ASCII directory, past a failing path",
	async () => {
		const dir = join(await directory(), "捕获-é-Ж");
		await mkdir(dir);
		const files = ["0000000001000-a.body", "0000000001000-b.body"].map((name) => join(dir, name));
		for (const file of files) await writeFile(file, "private");
		async function powershell(script: string) {
			const child = Bun.spawn(
				["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
				{
					env: {
						...process.env,
						TEST_CAPTURE_DIR: dir,
						TEST_CAPTURE_A: files[0],
						TEST_CAPTURE_B: files[1],
					},
					stdout: "pipe",
					stderr: "pipe",
					timeout: 10_000,
				},
			);
			const [stdout, stderr, exit] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
			return stdout;
		}
		const each = "foreach ($p in @($env:TEST_CAPTURE_DIR,$env:TEST_CAPTURE_A,$env:TEST_CAPTURE_B))";
		const grantEveryone = `$ErrorActionPreference='Stop'; ${each} { $a=Get-Acl -LiteralPath $p; $a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'), 'Read', 'Allow')); Set-Acl -LiteralPath $p -AclObject $a }; exit 0`;
		async function expectOwnerOnly() {
			const results = JSON.parse(
				await powershell(
					`$ErrorActionPreference='Stop'; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $out=@(${each} { $a=Get-Acl -LiteralPath $p; $r=@($a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])); @{protected=$a.AreAccessRulesProtected;count=$r.Count;ownerOnly=($r[0].IdentityReference.Value -eq $sid)} }); ConvertTo-Json -Compress -InputObject $out; exit 0`,
				),
			);
			const ownerOnly = { protected: true, count: 1, ownerOnly: true };
			expect(results).toEqual([ownerOnly, ownerOnly, ownerOnly]);
		}

		await powershell(grantEveryone);
		let warnings = 0;
		const store = legacyCaptureStore(dir, undefined, () => {
			warnings++;
		});
		expect((await store.list()).sort()).toEqual(["0000000001000-a.body", "0000000001000-b.body"]);
		expect(warnings).toBe(0);
		await expectOwnerOnly();

		await powershell(grantEveryone);
		let failed = false;
		try {
			await protectCapturePaths([
				{ path: dir, directory: true },
				{ path: files[0], directory: false },
				{ path: join(dir, "missing-é.body"), directory: false },
				{ path: files[1], directory: false },
			]);
		} catch {
			failed = true;
		}
		expect(failed).toBe(true);
		await expectOwnerOnly();
	},
	60_000,
);

for (const failDirectory of [false, true]) {
	test(`permission failure (${failDirectory ? "directory" : "file"}) does not abort legacy retention`, async () => {
		const dir = await directory();
		const old = "0000000001000-old.body";
		const fresh = "0000000002000-fresh.body";
		await writeFile(join(dir, old), "private");
		await writeFile(join(dir, fresh), "private");
		const protectedPaths: string[] = [];
		const recorder = new RefusalCaptureRecorder({
			store: legacyCaptureStore(dir, async (path, directory) => {
				protectedPaths.push(path);
				if (failDirectory ? directory : path.endsWith(old)) throw new Error("PRIVATE-BODY");
			}),
			clock: () => 2000,
			retentionMs: 100,
			maxFiles: 50,
		});
		let error: unknown;
		try {
			await recorder.prune();
		} catch (caught) {
			error = caught;
		}
		expect(await readdir(dir)).toEqual([fresh]);
		expect(protectedPaths).toContain(join(dir, fresh));
		expect(error).toBeUndefined();
	});
}

test("legacy sweep batches directory and files into one permission operation", async () => {
	const dir = await directory();
	await writeFile(join(dir, "0000000001000-a.body"), "private");
	await writeFile(join(dir, "0000000001000-a.json"), "metadata");
	const batches: unknown[] = [];
	const store = legacyCaptureStore(
		dir,
		undefined,
		() => {},
		async (paths) => {
			batches.push(paths);
		},
	);
	await store.list();
	expect(batches).toHaveLength(1);
	expect(batches[0]).toEqual([
		{ path: dir, directory: true },
		{ path: join(dir, "0000000001000-a.body"), directory: false },
		{ path: join(dir, "0000000001000-a.json"), directory: false },
	]);
});
