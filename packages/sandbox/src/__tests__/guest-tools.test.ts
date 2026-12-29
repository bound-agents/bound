import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { MemoryFs } from "unkernel";
import { createClusterFs } from "../cluster-fs";
import {
	createUnkernelExecutor,
	UNKERNEL_BUILTIN_PATH,
	UNKERNEL_GUEST_PATH,
} from "../unkernel/executor";
import {
	formatGuestToolLicenses,
	GUEST_TOOL_LICENSES_DIR,
	GUEST_TOOLS_DIR,
	type GuestTool,
	loadGuestTools,
	populateGuestTools,
	warnMissingGuestTools,
} from "../unkernel/guest-tools";
import { GUEST_TOOL_PINS, type GuestToolPin } from "../unkernel/guest-tools-pins";

const dir = mkdtempSync(join(tmpdir(), "guest-tools-"));
afterAll(() => cleanupTmpDirSync(dir));

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const text = (s: string) => new TextEncoder().encode(s);

function pinFor(
	name: string,
	bytes: Uint8Array,
	notices: Record<string, Uint8Array> = {},
): GuestToolPin {
	const archive = { url: `https://example.test/${name}.tar.gz`, size: 1, sha256: "0", dir: name };
	return {
		name,
		version: "1",
		builtFrom: `${name}.tar.gz`,
		source: archive,
		toolchain: { name: "zig", version: "0", target: "aarch64-linux-musl", hosts: {} },
		size: bytes.byteLength,
		sha256: digest(bytes),
		license: "MIT",
		notices: Object.entries(notices).map(([file, b]) => ({
			file,
			covers: `${name} itself`,
			from: "source" as const,
			path: file,
			size: b.byteLength,
			sha256: digest(b),
		})),
	};
}

function stage(name: string, bytes: Uint8Array): string {
	const path = join(dir, name);
	writeFileSync(path, bytes);
	return path;
}

const fakeTool: GuestTool = {
	name: "jq",
	version: "1",
	license: "MIT",
	builtFrom: "jq.tar.gz",
	bytes: new Uint8Array([1, 2]),
	notices: [{ file: "COPYING", covers: "jq", bytes: text("notice text") }],
};

describe("guest baseline pins (#1030)", () => {
	test("the baseline is jq 1.8.1, built from its pinned release source with a pinned Zig for musl", () => {
		expect(GUEST_TOOL_PINS.map((p) => p.name)).toEqual(["jq"]);
		const [jq] = GUEST_TOOL_PINS;
		expect(jq?.source.url).toBe(
			"https://github.com/jqlang/jq/releases/download/jq-1.8.1/jq-1.8.1.tar.gz",
		);
		expect(jq?.toolchain.target).toBe("aarch64-linux-musl");
		expect(Object.keys(jq?.toolchain.hosts ?? {}).sort()).toEqual([
			"aarch64-linux",
			"aarch64-macos",
			"aarch64-windows",
			"x86_64-linux",
			"x86_64-macos",
			"x86_64-windows",
		]);
		for (const a of [jq?.source, ...Object.values(jq?.toolchain.hosts ?? {})]) {
			expect(a?.sha256).toMatch(/^[0-9a-f]{64}$/);
		}
		expect(jq?.sha256).toMatch(/^[0-9a-f]{64}$/);
	});

	test("jq carries every notice its executable needs, none of them LGPL or GPL", () => {
		const [jq] = GUEST_TOOL_PINS;
		expect(jq?.notices.map((n) => n.file)).toEqual([
			"COPYING",
			"oniguruma-COPYING",
			"musl-COPYRIGHT",
			"zig-LICENSE",
		]);
		for (const notice of jq?.notices ?? []) expect(notice.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(jq?.license).toBe(
			"MIT AND LicenseRef-Lucent-dtoa AND ICU AND BSD-2-Clause AND LicenseRef-musl-COPYRIGHT",
		);
		expect(jq?.license).not.toMatch(/GPL/);
	});
});

describe("loadGuestTools (#1030)", () => {
	test("returns staged tools and notices whose bytes match their pins", () => {
		const bytes = text("tool bytes");
		const notice = text("permission notice");
		const set = loadGuestTools(
			[
				{
					name: "ok",
					path: stage("ok.guestbin", bytes),
					notices: [{ file: "COPYING", path: stage("ok.COPYING.notice", notice) }],
				},
			],
			[pinFor("ok", bytes, { COPYING: notice })],
		);
		expect(set.missing).toEqual([]);
		expect(set.tools.map((t) => t.name)).toEqual(["ok"]);
		expect(new TextDecoder().decode(set.tools[0]?.bytes)).toBe("tool bytes");
		expect(new TextDecoder().decode(set.tools[0]?.notices[0]?.bytes)).toBe("permission notice");
	});

	test("reports pinned tools with no staged file as missing", () => {
		const set = loadGuestTools([], [pinFor("gone", new Uint8Array([1]))]);
		expect(set).toEqual({ tools: [], missing: ["gone"] });
	});

	test("leaves out a tool whose notice is not staged", () => {
		const bytes = text("bin");
		const set = loadGuestTools(
			[{ name: "half", path: stage("half.guestbin", bytes), notices: [] }],
			[pinFor("half", bytes, { COPYING: text("n") })],
		);
		expect(set).toEqual({ tools: [], missing: ["half"] });
	});

	test("refuses staged bytes that differ from the pin", () => {
		const path = stage("bad.guestbin", text("tampered"));
		expect(() =>
			loadGuestTools([{ name: "bad", path, notices: [] }], [pinFor("bad", text("orig"))]),
		).toThrow("do not match the pinned SHA-256");
	});

	test("refuses a staged notice that differs from its pin", () => {
		const bytes = text("bin2");
		expect(() =>
			loadGuestTools(
				[
					{
						name: "n",
						path: stage("n.guestbin", bytes),
						notices: [{ file: "COPYING", path: stage("n.COPYING.notice", text("edited")) }],
					},
				],
				[pinFor("n", bytes, { COPYING: text("original") })],
			),
		).toThrow("notice COPYING: staged bytes do not match");
	});

	test("the staged build matches every pin, notices included", () => {
		const set = loadGuestTools();
		expect(set.missing).toEqual([]);
		expect(set.tools.map((t) => t.name)).toEqual(GUEST_TOOL_PINS.map((p) => p.name));
		const copying = new TextDecoder().decode(set.tools[0]?.notices[0]?.bytes);
		expect(copying).toContain("jq is copyright (C) 2012 Stephen Dolan");
		expect(copying).toContain("Lucent Technologies");
		expect(copying).toContain("ICU License");
	});
});

describe("populateGuestTools (#1030)", () => {
	test("writes read-only executables and each tool's notices beside it", () => {
		const fs = new MemoryFs();
		populateGuestTools(fs, [fakeTool]);
		expect(fs.readFile("/jq")).toEqual(new Uint8Array([1, 2]));
		expect((fs.stat("/jq")?.mode ?? 0) & 0o777).toBe(0o555);
		expect(fs.readText("/LICENSES/jq/COPYING")).toBe("notice text");
		expect((fs.stat("/LICENSES/jq/COPYING")?.mode ?? 0) & 0o777).toBe(0o444);
		const readme = fs.readText("/LICENSES/jq/README");
		expect(readme).toContain("License: MIT");
		expect(readme).toContain("COPYING: jq");
		expect(GUEST_TOOL_LICENSES_DIR).toBe(`${GUEST_TOOLS_DIR}/LICENSES`);
	});
});

describe("formatGuestToolLicenses (#1030)", () => {
	test("prints every notice in full and names anything not embedded", () => {
		const out = formatGuestToolLicenses({ tools: [fakeTool], missing: ["yq"] });
		expect(out).toContain("==== jq 1");
		expect(out).toContain("---- jq: COPYING (jq)");
		expect(out).toContain("notice text");
		expect(out).toContain("Not embedded in this build: yq.");
	});

	test("the staged build prints jq's COPYING and the Oniguruma, musl and Zig notices, and no GPL text", () => {
		const out = formatGuestToolLicenses();
		expect(out).toContain("Stephen Dolan");
		expect(out).toContain("K.Kosako");
		expect(out).toContain("Rich Felker");
		expect(out).toContain("Zig contributors");
		expect(out).not.toContain("GENERAL PUBLIC LICENSE");
	});
});

describe("warnMissingGuestTools (#1030)", () => {
	test("logs once per tool set, and not when nothing is missing", () => {
		const warnings: string[] = [];
		const set = { tools: [], missing: ["jq"] };
		expect(warnMissingGuestTools(set, (m) => warnings.push(m))).toBe(true);
		expect(warnMissingGuestTools(set, (m) => warnings.push(m))).toBe(false);
		expect(warnMissingGuestTools({ tools: [fakeTool], missing: [] }, (m) => warnings.push(m))).toBe(
			false,
		);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("not staged in this build: jq");
		expect(warnings[0]).toContain(GUEST_TOOLS_DIR);
	});
});

describe("executor mounts the guest baseline (#1030)", () => {
	type Boot = { mounts: Record<string, { fs: MemoryFs; readOnly?: boolean }> };
	type Exec = { opts: Record<string, unknown> };

	function harness(distro: { kind: "file"; path: string } | { kind: "builtin" }) {
		const boots: Boot[] = [];
		const execs: Exec[] = [];
		const spawns: Exec[] = [];
		const executor = createUnkernelExecutor({
			clusterFs: createClusterFs({ hostName: "t", syncEnabled: false }),
			platform: "linux",
			arch: "arm64",
			distro,
			guestTools: () => ({ tools: [fakeTool], missing: [] }),
			loadModule: async () =>
				({
					MemoryFs,
					createKernel: async (opts: Boot) => {
						boots.push(opts);
						let resolveExit!: (r: { reason: string }) => void;
						return {
							exec: async (_c: string, _a: string[], opts: Record<string, unknown>) => {
								execs.push({ opts });
								return { stdout: "", stderr: "", exitCode: 0 };
							},
							spawn: async (_f: string, _a: string[], opts: Record<string, unknown>) => {
								spawns.push({ opts });
								return {
									stdout: new ReadableStream({ start: (c) => c.close() }),
									stderr: new ReadableStream({ start: (c) => c.close() }),
									stdin: new WritableStream(),
									ended: Promise.resolve({ type: "exit", code: 0 }),
									kill() {},
									close: async () => {},
								};
							},
							stop: () => resolveExit({ reason: "stopped" }),
							exited: new Promise<{ reason: string }>((r) => {
								resolveExit = r;
							}),
						};
					},
				}) as unknown as typeof import("unkernel"),
		});
		return { executor, boots, execs, spawns };
	}

	const image = join(dir, "root.erofs");
	writeFileSync(image, "image");

	test("the image PATH is unkernel's default without the kw shims, the builtin PATH all of it, both in order", () => {
		const unkernelDefault =
			"/run/kw/bin:/root/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/lib/kw/bin";
		expect(UNKERNEL_BUILTIN_PATH).toBe(`${unkernelDefault}:${GUEST_TOOLS_DIR}`);
		expect(UNKERNEL_GUEST_PATH).toBe(
			`${unkernelDefault.replace(":/usr/lib/kw/bin", "")}:${GUEST_TOOLS_DIR}`,
		);
	});

	for (const [label, distro, path] of [
		["a distro image", { kind: "file", path: image }, UNKERNEL_GUEST_PATH],
		["the embedded base system", { kind: "builtin" }, UNKERNEL_BUILTIN_PATH],
	] as const) {
		test(`${label} boots with the tools and notices read-only at ${GUEST_TOOLS_DIR}, last on PATH`, async () => {
			const h = harness(distro);
			await h.executor.exec("jq --version", { env: { A: "1" } });
			const mount = h.boots[0]?.mounts[GUEST_TOOLS_DIR];
			expect(mount?.readOnly).toBe(true);
			expect(mount?.fs.readFile("/jq")).toEqual(new Uint8Array([1, 2]));
			expect(mount?.fs.readText("/LICENSES/jq/COPYING")).toBe("notice text");
			expect(h.execs.at(-1)?.opts.env).toEqual({ PATH: path, A: "1" });
			expect(path.endsWith(`:${GUEST_TOOLS_DIR}`)).toBe(true);

			// MCP server processes spawned on the same executor get the same PATH.
			const proc = await h.executor.spawn("jq", ["."]);
			await proc.ended;
			expect(h.spawns.at(-1)?.opts.env).toEqual({ PATH: path });
			await h.executor.dispose();
		});
	}

	test("no staged tools boots without the mount and logs why once", async () => {
		const boots: Boot[] = [];
		const warnings: string[] = [];
		const set = { tools: [], missing: ["jq"] };
		let resolveExit!: (r: { reason: string }) => void;
		const executor = createUnkernelExecutor({
			clusterFs: createClusterFs({ hostName: "t", syncEnabled: false }),
			platform: "linux",
			arch: "arm64",
			guestTools: () => set,
			onGuestToolsMissing: (m) => warnings.push(m),
			idleTimeoutMs: 1,
			loadModule: async () =>
				({
					MemoryFs,
					createKernel: async (opts: Boot) => {
						boots.push(opts);
						return {
							exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
							stop: () => resolveExit({ reason: "stopped" }),
							exited: new Promise<{ reason: string }>((r) => {
								resolveExit = r;
							}),
						};
					},
				}) as unknown as typeof import("unkernel"),
		});
		await executor.exec("true");
		expect(boots[0]?.mounts[GUEST_TOOLS_DIR]).toBeUndefined();
		await executor.dispose();
		await executor.exec("true");
		expect(boots).toHaveLength(2);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("jq");
		await executor.dispose();
	});

	test("readOnlyMounts cannot claim the baseline directory", () => {
		expect(() =>
			createUnkernelExecutor({
				clusterFs: createClusterFs({ hostName: "t", syncEnabled: false }),
				readOnlyMounts: {
					[GUEST_TOOLS_DIR]: createClusterFs({ hostName: "t", syncEnabled: false }),
				},
			}),
		).toThrow("readOnlyMounts path is not allowed");
	});
});
