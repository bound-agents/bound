import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { DistroFetchError, type FetchDistroOptions, MemoryFs, wispBackend } from "unkernel";
import { createClusterFs } from "../cluster-fs";
import { createSandbox } from "../sandbox-factory";
import {
	type FetchUnkernelDistro,
	resolveUnkernelDistro,
	UnkernelDistroError,
	type UnkernelDistroSpec,
	validateUnkernelDistroSpec,
} from "../unkernel/distro";
import { createUnkernelExecutor } from "../unkernel/executor";

type BootOpts = {
	distro?: unknown;
	net?: { kind: string; backend: { kind: string; servers?: string } };
	mounts: Record<string, { fs: MemoryFs }>;
};
type ExecCall = { args: string[]; opts: Record<string, unknown> };

let dir: string;
let image: string;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "unkernel-distro-"));
	image = join(dir, "alpine.erofs");
	writeFileSync(image, new Uint8Array([0xe2, 0xe1, 0xf5, 0xe0]));
	mkdirSync(join(dir, "a-dir"));
});

afterAll(() => {
	cleanupTmpDirSync(dir);
});

/** A fake unkernel module recording every boot and exec; never boots a guest. */
function fakeUnkernel(opts: { fetchDistro?: FetchUnkernelDistro } = {}) {
	const boots: BootOpts[] = [];
	const execs: ExecCall[] = [];
	const module = {
		MemoryFs,
		fetchDistro: opts.fetchDistro,
		createKernel: async (bootOpts: BootOpts) => {
			boots.push(bootOpts);
			let resolveExit!: (r: { reason: string }) => void;
			return {
				exec: async (_cmd: string, args: string[], execOpts: Record<string, unknown>) => {
					execs.push({ args, opts: execOpts });
					return { stdout: "ok\n", stderr: "", exitCode: 0 };
				},
				stop: () => resolveExit({ reason: "stopped" }),
				exited: new Promise<{ reason: string }>((r) => {
					resolveExit = r;
				}),
			};
		},
	};
	return { boots, execs, loadModule: async () => module as unknown as typeof import("unkernel") };
}

/** A fetchDistro stand-in that records its calls and returns `path`. */
function recordingFetch(path: string) {
	const calls: Array<{ name: string; opts?: FetchDistroOptions }> = [];
	const fetchDistro: FetchUnkernelDistro = async (name, opts) => {
		calls.push({ name, opts });
		return path;
	};
	return { calls, fetchDistro };
}

function offlineFetch(): FetchUnkernelDistro {
	return async () => {
		throw new DistroFetchError("network unreachable and nothing cached", { offline: true });
	};
}

const base = { platform: "linux", arch: "arm64" } as const;

function executorWith(
	distro: UnkernelDistroSpec | undefined,
	extra: Partial<
		Pick<
			Parameters<typeof createUnkernelExecutor>[0],
			"fetchDistro" | "idleTimeoutMs" | "network" | "internalRoutes"
		>
	> = {},
) {
	const fake = fakeUnkernel();
	const executor = createUnkernelExecutor({
		clusterFs: createClusterFs({ hostName: "t", syncEnabled: false }),
		...base,
		distro,
		loadModule: fake.loadModule,
		...extra,
	});
	return { fake, executor };
}

describe("validateUnkernelDistroSpec", () => {
	test("undefined reads as builtin", () => {
		expect(validateUnkernelDistroSpec(undefined)).toEqual({ kind: "builtin" });
	});

	test("rejects an empty file path, an unknown name, and an unknown kind", () => {
		expect(() => validateUnkernelDistroSpec({ kind: "file", path: "" })).toThrow(
			"a file distro needs a non-empty path",
		);
		expect(() =>
			validateUnkernelDistroSpec({ kind: "named", name: "arch" as unknown as "alpine" }),
		).toThrow('unknown distro "arch" (expected one of alpine, debian)');
		expect(() =>
			validateUnkernelDistroSpec({ kind: "nope" } as unknown as UnkernelDistroSpec),
		).toThrow('unknown kind "nope"');
	});

	test("the executor validates the spec when it is created", () => {
		expect(() => executorWith({ kind: "file", path: "" })).toThrow(UnkernelDistroError);
	});
});

describe("resolveUnkernelDistro", () => {
	const neverFetch = async (): Promise<FetchUnkernelDistro> => {
		throw new Error("fetchDistro must not be loaded");
	};

	test("builtin resolves to null without loading fetchDistro", async () => {
		expect(
			await resolveUnkernelDistro({ kind: "builtin" }, { fetchDistro: neverFetch }),
		).toBeNull();
	});

	test("a file resolves to its absolute path", async () => {
		expect(
			await resolveUnkernelDistro({ kind: "file", path: image }, { fetchDistro: neverFetch }),
		).toEqual({ kind: "file", name: null, path: image });
	});

	test("a missing file, a directory, and an unreadable file are rejected clearly", async () => {
		const missing = join(dir, "missing.erofs");
		const error = await resolveUnkernelDistro(
			{ kind: "file", path: missing },
			{ fetchDistro: neverFetch },
		).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(UnkernelDistroError);
		expect((error as UnkernelDistroError).code).toBe("UNKERNEL_DISTRO_MISSING");
		expect((error as Error).message).toContain(`cannot read image ${missing}`);

		await expect(
			resolveUnkernelDistro(
				{ kind: "file", path: join(dir, "a-dir") },
				{ fetchDistro: neverFetch },
			),
		).rejects.toThrow("is not a regular file");

		const locked = join(dir, "locked.erofs");
		writeFileSync(locked, "x");
		chmodSync(locked, 0o000);
		try {
			// Root and Windows ignore the mode; elsewhere the read check fires.
			const outcome = await resolveUnkernelDistro(
				{ kind: "file", path: locked },
				{ fetchDistro: neverFetch },
			).then(
				() => "readable",
				(e: unknown) => (e as UnkernelDistroError).code,
			);
			const enforced = process.platform !== "win32" && process.getuid?.() !== 0;
			expect(outcome).toBe(enforced ? "UNKERNEL_DISTRO_MISSING" : "readable");
		} finally {
			chmodSync(locked, 0o644);
		}
	});

	test("a named distro passes cacheDir, releaseUrl and signal to fetchDistro", async () => {
		const fetch = recordingFetch(image);
		const signal = new AbortController().signal;
		const resolved = await resolveUnkernelDistro(
			{
				kind: "named",
				name: "debian",
				cacheDir: "/cache",
				releaseUrl: "https://example.test/rel/",
			},
			{ fetchDistro: async () => fetch.fetchDistro, signal },
		);
		expect(resolved).toEqual({ kind: "named", name: "debian", path: image });
		expect(fetch.calls).toEqual([
			{
				name: "debian",
				opts: { cacheDir: "/cache", releaseUrl: "https://example.test/rel/", signal },
			},
		]);
	});

	test("a named distro omits options it was not given", async () => {
		const fetch = recordingFetch(image);
		await resolveUnkernelDistro(
			{ kind: "named", name: "alpine" },
			{ fetchDistro: async () => fetch.fetchDistro },
		);
		expect(fetch.calls).toEqual([{ name: "alpine", opts: {} }]);
	});

	test("a named distro uses defaultReleaseUrl when neither spec.releaseUrl nor UNKERNEL_RELEASE_URL is set", async () => {
		const prev = process.env.UNKERNEL_RELEASE_URL;
		delete process.env.UNKERNEL_RELEASE_URL;
		try {
			const fetch = recordingFetch(image);
			await resolveUnkernelDistro(
				{ kind: "named", name: "alpine" },
				{
					fetchDistro: async () => fetch.fetchDistro,
					defaultReleaseUrl: "https://example.test/v0.3.0/",
				},
			);
			expect(fetch.calls).toEqual([
				{ name: "alpine", opts: { releaseUrl: "https://example.test/v0.3.0/" } },
			]);

			const fetchExplicit = recordingFetch(image);
			await resolveUnkernelDistro(
				{ kind: "named", name: "alpine", releaseUrl: "https://custom.test/rel/" },
				{
					fetchDistro: async () => fetchExplicit.fetchDistro,
					defaultReleaseUrl: "https://example.test/v0.3.0/",
				},
			);
			expect(fetchExplicit.calls).toEqual([
				{ name: "alpine", opts: { releaseUrl: "https://custom.test/rel/" } },
			]);

			process.env.UNKERNEL_RELEASE_URL = "https://env.test/rel/";
			const fetchEnv = recordingFetch(image);
			await resolveUnkernelDistro(
				{ kind: "named", name: "alpine" },
				{
					fetchDistro: async () => fetchEnv.fetchDistro,
					defaultReleaseUrl: "https://example.test/v0.3.0/",
				},
			);
			expect(fetchEnv.calls).toEqual([{ name: "alpine", opts: {} }]);
		} finally {
			if (prev === undefined) delete process.env.UNKERNEL_RELEASE_URL;
			else process.env.UNKERNEL_RELEASE_URL = prev;
		}
	});

	test("an offline failure falls back only when offlineFallback is set", async () => {
		const fallbacks: unknown[] = [];
		const resolved = await resolveUnkernelDistro(
			{ kind: "named", name: "alpine", offlineFallback: true },
			{ fetchDistro: async () => offlineFetch(), onFallback: (f) => fallbacks.push(f) },
		);
		expect(resolved).toBeNull();
		expect(fallbacks).toEqual([
			{ name: "alpine", reason: "network unreachable and nothing cached" },
		]);

		const error = await resolveUnkernelDistro(
			{ kind: "named", name: "alpine" },
			{ fetchDistro: async () => offlineFetch() },
		).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(UnkernelDistroError);
		expect((error as UnkernelDistroError).code).toBe("UNKERNEL_DISTRO_FETCH");
		expect((error as UnkernelDistroError).cause).toBeInstanceOf(DistroFetchError);
		expect((error as Error).message).toBe(
			"unkernel distro: cannot fetch alpine: network unreachable and nothing cached",
		);
	});

	test("offline, a cached offlineAlternate boots under its own name", async () => {
		const image = join(dir, "alt-alpine.erofs");
		writeFileSync(image, "img");
		const names: string[] = [];
		const fallbacks: unknown[] = [];
		const fetchDistro: FetchUnkernelDistro = async (name) => {
			names.push(name);
			if (name === "alpine") return image;
			throw new DistroFetchError("network unreachable and nothing cached", { offline: true });
		};
		const resolved = await resolveUnkernelDistro(
			{ kind: "named", name: "debian", offlineFallback: true, offlineAlternate: "alpine" },
			{ fetchDistro: async () => fetchDistro, onFallback: (f) => fallbacks.push(f) },
		);
		expect(names).toEqual(["debian", "alpine"]);
		expect(resolved).toEqual({ kind: "named", name: "alpine", path: image });
		expect(fallbacks).toEqual([
			{ name: "debian", alternate: "alpine", reason: "network unreachable and nothing cached" },
		]);
	});

	test("offline, an uncached offlineAlternate still takes the base-system fallback", async () => {
		const names: string[] = [];
		const fallbacks: unknown[] = [];
		const fetchDistro: FetchUnkernelDistro = async (name) => {
			names.push(name);
			throw new DistroFetchError("network unreachable and nothing cached", { offline: true });
		};
		const resolved = await resolveUnkernelDistro(
			{ kind: "named", name: "debian", offlineFallback: true, offlineAlternate: "alpine" },
			{ fetchDistro: async () => fetchDistro, onFallback: (f) => fallbacks.push(f) },
		);
		expect(names).toEqual(["debian", "alpine"]);
		expect(resolved).toBeNull();
		expect(fallbacks).toEqual([
			{ name: "debian", reason: "network unreachable and nothing cached" },
		]);
	});

	test("an abort during the offlineAlternate fetch rejects instead of falling back", async () => {
		const controller = new AbortController();
		const fallbacks: unknown[] = [];
		const fetchDistro: FetchUnkernelDistro = (name, opts) => {
			if (name === "debian") {
				return Promise.reject(
					new DistroFetchError("network unreachable and nothing cached", { offline: true }),
				);
			}
			return new Promise((_resolve, reject) => {
				opts?.signal?.addEventListener("abort", () => reject(new Error("download aborted")));
				controller.abort();
			});
		};
		const error = await resolveUnkernelDistro(
			{ kind: "named", name: "debian", offlineFallback: true, offlineAlternate: "alpine" },
			{
				fetchDistro: async () => fetchDistro,
				signal: controller.signal,
				onFallback: (f) => fallbacks.push(f),
			},
		).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(UnkernelDistroError);
		expect((error as UnkernelDistroError).code).toBe("UNKERNEL_DISTRO_FETCH");
		expect((error as Error).message).toBe("unkernel distro: cannot fetch alpine: download aborted");
		expect(fallbacks).toEqual([]);
	});

	test("a non-offline failure never tries the offlineAlternate", async () => {
		const names: string[] = [];
		const fetchDistro: FetchUnkernelDistro = async (name) => {
			names.push(name);
			throw new DistroFetchError("SHA-256 mismatch", { offline: false });
		};
		await expect(
			resolveUnkernelDistro(
				{ kind: "named", name: "debian", offlineFallback: true, offlineAlternate: "alpine" },
				{ fetchDistro: async () => fetchDistro },
			),
		).rejects.toThrow("cannot fetch debian: SHA-256 mismatch");
		expect(names).toEqual(["debian"]);
	});

	test("validation rejects an offlineAlternate that is unknown or the same name", () => {
		for (const alt of ["centos", "debian"]) {
			expect(() =>
				validateUnkernelDistroSpec({
					kind: "named",
					name: "debian",
					offlineAlternate: alt as "alpine",
				}),
			).toThrow(UnkernelDistroError);
		}
	});

	test("a checksum failure is never replaced by the fallback", async () => {
		const corrupt: FetchUnkernelDistro = async () => {
			throw new DistroFetchError("SHA-256 mismatch", { offline: false });
		};
		await expect(
			resolveUnkernelDistro(
				{ kind: "named", name: "alpine", offlineFallback: true },
				{ fetchDistro: async () => corrupt },
			),
		).rejects.toThrow("cannot fetch alpine: SHA-256 mismatch");
	});

	test("a fetched path that does not exist is rejected", async () => {
		const fetch = recordingFetch(join(dir, "vanished.erofs"));
		await expect(
			resolveUnkernelDistro(
				{ kind: "named", name: "alpine" },
				{ fetchDistro: async () => fetch.fetchDistro },
			),
		).rejects.toThrow("cannot read image");
	});
});

describe("unkernel executor distro wiring (host-independent)", () => {
	test("the default boots the embedded base system and never fetches", async () => {
		for (const spec of [undefined, { kind: "builtin" } as const]) {
			const fetch = recordingFetch(image);
			const { fake, executor } = executorWith(spec, { fetchDistro: fetch.fetchDistro });
			expect((await executor.exec("true")).exitCode).toBe(0);
			expect(fake.boots).toHaveLength(1);
			expect("distro" in (fake.boots[0] as object)).toBe(false);
			expect("user" in (fake.execs[0]?.opts as object)).toBe(false);
			expect(fetch.calls).toEqual([]);
			expect(executor.activeDistro).toBeNull();
			expect(executor.distroFallback).toBeNull();
			await executor.dispose();
		}
	});

	test("a file distro boots the verified path and runs commands as root", async () => {
		const { fake, executor } = executorWith({ kind: "file", path: image });
		expect(executor.activeDistro).toBeNull();
		expect((await executor.exec("true")).exitCode).toBe(0);
		expect(fake.boots[0]?.distro).toBe(image);
		expect(fake.execs[0]?.opts.user).toBe("root");
		expect(executor.activeDistro).toEqual({ kind: "file", name: null, path: image });
		await executor.dispose();
	});

	test("resolveDistro resolves the configured image without booting, once (#1119)", async () => {
		const fetch = recordingFetch(image);
		const { fake, executor } = executorWith(
			{ kind: "named", name: "alpine" },
			{ fetchDistro: fetch.fetchDistro },
		);
		expect(await executor.resolveDistro()).toEqual({ kind: "named", name: "alpine", path: image });
		expect(fake.boots).toEqual([]);
		expect(executor.activeDistro).toBeNull();
		await executor.exec("true");
		expect(fake.boots[0]?.distro).toBe(image);
		expect(fetch.calls).toHaveLength(1);
		await executor.dispose();
		const builtin = executorWith(undefined);
		expect(await builtin.executor.resolveDistro()).toBeNull();
	});

	test("a missing file distro rejects exec and never boots", async () => {
		const { fake, executor } = executorWith({ kind: "file", path: join(dir, "nope.erofs") });
		await expect(executor.exec("true")).rejects.toThrow(UnkernelDistroError);
		expect(fake.boots).toEqual([]);
		expect(executor.bootCount).toBe(0);
	});

	test("a named distro is fetched once and reused across cold reboots", async () => {
		const fetch = recordingFetch(image);
		const { fake, executor } = executorWith(
			{ kind: "named", name: "alpine", cacheDir: "/cache", releaseUrl: "https://r.test/" },
			{ fetchDistro: fetch.fetchDistro, idleTimeoutMs: 0 },
		);
		const controller = new AbortController();
		await executor.exec("one", { signal: controller.signal });
		await executor.exec("two");
		await executor.exec("three");
		expect(executor.bootCount).toBe(3);
		expect(fake.boots.map((b) => b.distro)).toEqual([image, image, image]);
		expect(fetch.calls).toEqual([
			{
				name: "alpine",
				opts: { cacheDir: "/cache", releaseUrl: "https://r.test/", signal: controller.signal },
			},
		]);
		expect(executor.activeDistro).toEqual({ kind: "named", name: "alpine", path: image });
	});

	test("without an injected fetchDistro the loaded module's is used", async () => {
		const fetch = recordingFetch(image);
		const fake = fakeUnkernel({ fetchDistro: fetch.fetchDistro });
		const executor = createUnkernelExecutor({
			clusterFs: createClusterFs({ hostName: "t", syncEnabled: false }),
			...base,
			distro: { kind: "named", name: "debian" },
			loadModule: fake.loadModule,
		});
		await executor.exec("true");
		expect(fetch.calls.map((c) => c.name)).toEqual(["debian"]);
		expect(fake.boots[0]?.distro).toBe(image);
		await executor.dispose();
	});

	test("offline with offlineFallback boots the embedded base system", async () => {
		const { fake, executor } = executorWith(
			{ kind: "named", name: "alpine", offlineFallback: true },
			{ fetchDistro: offlineFetch() },
		);
		const res = await executor.exec("true");
		expect(res.exitCode).toBe(0);
		expect(fake.boots).toHaveLength(1);
		expect("distro" in (fake.boots[0] as object)).toBe(false);
		expect("user" in (fake.execs[0]?.opts as object)).toBe(false);
		expect(executor.activeDistro).toBeNull();
		expect(executor.distroFallback).toEqual({
			name: "alpine",
			reason: "network unreachable and nothing cached",
		});
		await executor.dispose();
	});

	test("offline, an offlineAlternate boot is reported once and kept until restart", async () => {
		let online = false;
		const fetchDistro: FetchUnkernelDistro = async (name) => {
			if (name === "debian" && !online) {
				throw new DistroFetchError("network unreachable and nothing cached", { offline: true });
			}
			return image;
		};
		const { fake, executor } = executorWith(
			{ kind: "named", name: "debian", offlineFallback: true, offlineAlternate: "alpine" },
			{ fetchDistro, idleTimeoutMs: 0 },
		);
		const first = await executor.exec("true");
		expect(first.exitCode).toBe(0);
		expect(first.stderr).toContain("debian image unreachable");
		expect(first.stderr).toContain("booted alpine until restart");
		expect(executor.distroFallback).toEqual({
			name: "debian",
			alternate: "alpine",
			reason: "network unreachable and nothing cached",
		});
		expect(executor.activeDistro?.name).toBe("alpine");

		// Back online: the running executor stays on the alternate, and says so once.
		online = true;
		const second = await executor.exec("true");
		expect(second.stderr).not.toContain("unreachable");
		expect(executor.activeDistro?.name).toBe("alpine");
		expect(fake.boots).toHaveLength(2);
		await executor.dispose();
	});

	test("offline without offlineFallback rejects, then retries on the next exec", async () => {
		let online = false;
		const fetchDistro: FetchUnkernelDistro = async () => {
			if (!online) throw new DistroFetchError("offline", { offline: true });
			return image;
		};
		const { fake, executor } = executorWith(
			{ kind: "named", name: "alpine", offlineFallback: false },
			{ fetchDistro },
		);
		const error = await executor.exec("true").catch((e: unknown) => e);
		expect(error).toBeInstanceOf(UnkernelDistroError);
		expect((error as UnkernelDistroError).code).toBe("UNKERNEL_DISTRO_FETCH");
		expect(fake.boots).toEqual([]);

		online = true;
		expect((await executor.exec("true")).exitCode).toBe(0);
		expect(fake.boots[0]?.distro).toBe(image);
		await executor.dispose();
	});

	test("an abort during the download reports aborted, not a fetch error", async () => {
		const controller = new AbortController();
		const fetchDistro: FetchUnkernelDistro = (_name, opts) =>
			new Promise((_resolve, reject) => {
				opts?.signal?.addEventListener("abort", () => reject(new Error("download aborted")));
			});
		const { fake, executor } = executorWith({ kind: "named", name: "alpine" }, { fetchDistro });
		const pending = executor.exec("true", { signal: controller.signal });
		await Bun.sleep(5);
		controller.abort();
		const res = await pending;
		expect(res.aborted).toBe(true);
		expect(res.exitCode).toBe(130);
		expect(fake.boots).toEqual([]);
	});

	test("an abort during the offlineAlternate download reports aborted and keeps no fallback", async () => {
		const controller = new AbortController();
		let online = false;
		const fetchDistro: FetchUnkernelDistro = (name, opts) => {
			if (online) return Promise.resolve(image);
			if (name === "debian") {
				return Promise.reject(new DistroFetchError("offline", { offline: true }));
			}
			return new Promise((_resolve, reject) => {
				opts?.signal?.addEventListener("abort", () => reject(new Error("download aborted")));
			});
		};
		const { fake, executor } = executorWith(
			{ kind: "named", name: "debian", offlineFallback: true, offlineAlternate: "alpine" },
			{ fetchDistro },
		);
		const pending = executor.exec("true", { signal: controller.signal });
		await Bun.sleep(5);
		controller.abort();
		const res = await pending;
		expect(res.aborted).toBe(true);
		expect(fake.boots).toEqual([]);
		expect(executor.distroFallback).toBeNull();

		// The aborted resolution is not kept: the next exec resolves again.
		online = true;
		expect((await executor.exec("true")).exitCode).toBe(0);
		expect(fake.boots[0]?.distro).toBe(image);
		expect(executor.activeDistro).toEqual({ kind: "named", name: "debian", path: image });
		await executor.dispose();
	});

	test("an abort after the image resolves skips the boot", async () => {
		const controller = new AbortController();
		const fetchDistro: FetchUnkernelDistro = async () => {
			controller.abort();
			return image;
		};
		const { fake, executor } = executorWith({ kind: "named", name: "alpine" }, { fetchDistro });
		const res = await executor.exec("true", { signal: controller.signal });
		expect(res.aborted).toBe(true);
		expect(fake.boots).toEqual([]);
	});

	test("createSandbox forwards the distro spec to the executor", async () => {
		const sandbox = await createSandbox({
			clusterFs: createClusterFs({ hostName: "t", syncEnabled: false }),
			unkernel: { distro: { kind: "file", path: "" } as UnkernelDistroSpec },
		}).catch((e: unknown) => e);
		expect(sandbox).toBeInstanceOf(UnkernelDistroError);
	});
});

describe("builtin root never reaches the network (#728)", () => {
	// The base system's busybox wget speaks TLS without verifying certificates
	// and has no CA bundle, so a builtin-rooted guest boots with no external
	// network under every policy.
	test("builtin boots with no net device under allow and allowedHosts", async () => {
		for (const network of ["allow", { allowedHosts: ["example.com"] }] as const) {
			const { fake, executor } = executorWith({ kind: "builtin" }, { network });
			expect((await executor.exec("true")).exitCode).toBe(0);
			expect((await executor.exec("true")).exitCode).toBe(0);
			// The requested policy is kept; the warm VM is reused, not rebooted per command.
			expect(executor.network).toEqual(network);
			expect(executor.bootCount).toBe(1);
			expect(fake.boots[0]?.net).toBeUndefined();
			await executor.dispose();
		}
	});

	test("an offlineFallback boot of the base system gets no network either", async () => {
		const { fake, executor } = executorWith(
			{ kind: "named", name: "alpine", offlineFallback: true },
			{ fetchDistro: offlineFetch(), network: "allow" },
		);
		expect((await executor.exec("true")).exitCode).toBe(0);
		expect(executor.distroFallback?.name).toBe("alpine");
		expect(fake.boots[0]?.net).toBeUndefined();
		await executor.dispose();
	});

	test("a distro image keeps the requested network", async () => {
		const { fake, executor } = executorWith({ kind: "file", path: image }, { network: "allow" });
		await executor.exec("true");
		expect(fake.boots[0]?.net?.backend.kind).toBe("wisp");
		await executor.dispose();
	});

	test("builtin keeps internal routes but refuses every external name", async () => {
		const { fake, executor } = executorWith(
			{ kind: "builtin" },
			{
				network: "allow",
				internalRoutes: () => [{ host: "bound", port: 80, target: { host: "127.0.0.1", port: 9 } }],
			},
		);
		await executor.exec("true");
		const net = fake.boots[0]?.net;
		expect(net?.backend.kind).toBe("wisp");
		const backend = wispBackend(net?.backend.servers as string);
		try {
			const refused = await new Promise<Error | null>((resolve) => {
				backend.connect(
					{ host: "expired.badssl.com", port: 443 },
					{
						onConnect: () => {},
						onData: () => {},
						onEnd: () => {},
						onDrain: () => {},
						onClose: (e: Error | null) => resolve(e),
					},
				);
			});
			expect(refused?.message).toContain("blocked by the proxy");
		} finally {
			backend.close();
			await executor.dispose();
		}
	});
});
