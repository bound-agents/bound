import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { writeConfigSection } from "../../../__tests__/helpers/unified-config.js";
import type { CliIO } from "../../../lib/cli-app";
import { runInit } from "../../init";
import type { CommandResult } from "../manager";
import type { ServicePaths } from "../paths";
import { runServicePreflight } from "../preflight";
import { loadRestartWaitMs, RESPAWN_MARGIN_MS, runServiceRestart } from "../restart";
import {
	readSupervisorState,
	type SupervisorState,
	writeSupervisorState,
} from "../supervisor-state";
import {
	daemonStatusUrl,
	parseSha256Sums,
	parseVersionCommit,
	planSupervisorRestart,
	preflight,
	probeFreeSpace,
	probeWritableDir,
	pruneUpgradeLeftovers,
	readinessTimeoutWarning,
	reconcileInterruptedSwap,
	releaseTarget,
	runServiceUpgrade,
	type ServiceUpgradeArgs,
	type ServiceUpgradeDeps,
	swapJournalPath,
	swapWin32ForTest,
	type Win32FsOps,
} from "../upgrade";

describe("Windows swap with a locked .prev", () => {
	it("renames a locked .prev aside to *.old and completes the swap", () => {
		const dir = "C:\\bin";
		const dest = join(dir, "bound.exe");
		const prev = `${dest}.prev`;
		const files = new Set([dest, `${dest}.next`, prev, join(dir, "bound.exe.prev.1.old")]);
		const locked = new Set([prev, join(dir, "bound.exe.prev.1.old")]);
		const renames: [string, string][] = [];
		const ops: Win32FsOps = {
			rmSync: (path) => {
				if (locked.has(path)) {
					throw Object.assign(new Error(`EPERM: ${path}`), { code: "EPERM" });
				}
				files.delete(path);
			},
			renameSync: (from, to) => {
				if (!files.has(from)) throw new Error(`ENOENT: ${from}`);
				if (files.has(to)) throw new Error(`EEXIST: ${to}`);
				files.delete(from);
				files.add(to);
				if (locked.delete(from)) locked.add(to);
				renames.push([from, to]);
			},
			existsSync: (path) => files.has(path),
			readdirSync: () => [...files].map((path) => path.slice(dir.length + 1)),
			now: () => 42,
		};

		const result = swapWin32ForTest([dest], ops);

		expect(result.ok).toBe(true);
		expect(renames[0]).toEqual([prev, `${prev}.42.old`]);
		expect(renames).toContainEqual([dest, prev]);
		expect(renames).toContainEqual([`${dest}.next`, dest]);
		expect(files.has(dest)).toBe(true);
		expect(files.has(prev)).toBe(true);
		// Locked leftovers survive the best-effort sweep without failing the swap.
		expect(files.has(`${prev}.42.old`)).toBe(true);
		expect(files.has(join(dir, "bound.exe.prev.1.old"))).toBe(true);
	});
});

const SUPERVISOR = 7000;
const OLD_CHILD = 7001;
const NEW_CHILD = 7002;
const TAG = "v0.0.300";
const TARGET = "darwin-arm64";
const POSIX = process.platform !== "win32";

let root: string;
let configDir: string;
let dataDir: string;
let binDir: string;
let execPath: string;
let stateFile: string;
let logs: string[];
let errors: string[];
let io: CliIO;
let alive: Set<number>;
let fetched: string[];
let assets: Map<string, Uint8Array>;
let preflightCalls: Array<{ argv: string[]; cwd: string }>;
let fastCalls: Array<{ argv: string[]; cwd: string }>;
let restarts: number;

function sha(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function state(overrides: Partial<SupervisorState> = {}): SupervisorState {
	return {
		supervisorPid: SUPERVISOR,
		childPid: OLD_CHILD,
		binary: execPath,
		commit: "old",
		startedAt: "2026-12-01T00:00:00.000Z",
		restartCount: 0,
		lastEvent: { kind: "start", at: "2026-12-01T00:00:00.000Z", exitCode: null, signal: null },
		...overrides,
	};
}

/** Publishes `name` with `contents` and lists it in SHA256SUMS. */
function publish(name: string, contents: string): void {
	assets.set(name, new TextEncoder().encode(contents));
}

function sumsText(overrides: Record<string, string> = {}): string {
	return [...assets]
		.filter(([name]) => name !== "SHA256SUMS")
		.map(([name, bytes]) => `${overrides[name] ?? sha(bytes)}  ${name}`)
		.join("\n");
}

function releaseJson(tag: string) {
	return {
		tag_name: tag,
		assets: [...assets.keys(), "SHA256SUMS"].map((name) => ({
			name,
			browser_download_url: `https://dl.test/${tag}/${name}`,
		})),
	};
}

function fakeFetch(
	opts: { sums?: string; status?: Record<string, number> } = {},
): ServiceUpgradeDeps["fetch"] {
	return async (url) => {
		fetched.push(url);
		const status = opts.status?.[url];
		if (status !== undefined) return new Response("nope", { status });
		if (url.endsWith("/releases/latest") || url.includes("/releases/tags/")) {
			const tag = url.endsWith("/releases/latest")
				? TAG
				: decodeURIComponent(url.split("/").pop() ?? "");
			return Response.json(releaseJson(tag));
		}
		const name = url.split("/").pop() ?? "";
		if (name === "SHA256SUMS") return new Response(opts.sums ?? sumsText());
		const bytes = assets.get(name);
		return bytes ? new Response(bytes) : new Response("missing", { status: 404 });
	};
}

/**
 * Parses the staged binary's preflight argv and runs the real preflight in-process.
 * Full preflights land in `preflightCalls`; `--read-only-live` checks in `fastCalls`.
 */
async function inProcessPreflight(argv: string[], cwd: string): Promise<CommandResult> {
	if (argv.includes("--read-only-live")) fastCalls.push({ argv, cwd });
	else preflightCalls.push({ argv, cwd });
	const configIndex = argv.indexOf("--config-dir");
	const dbIndex = argv.indexOf("--db-path");
	const out: string[] = [];
	const err: string[] = [];
	const code = await runServicePreflight(
		{
			configDir: argv[configIndex + 1] as string,
			dbPath: argv[dbIndex + 1] as string,
			...(argv.includes("--read-only-live") ? { readOnlyLive: true } : {}),
		},
		{ io: { log: (m) => out.push(m), error: (m) => err.push(m) } },
	);
	return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

/** A restart that the fake supervisor answers by respawning onto NEW_CHILD. */
function respawningRestart(): ServiceUpgradeDeps["restart"] {
	return async () => {
		restarts += 1;
		alive.delete(OLD_CHILD);
		alive.add(NEW_CHILD);
		writeSupervisorState(
			stateFile,
			state({
				childPid: NEW_CHILD,
				restartCount: restarts,
				lastEvent: { ...state().lastEvent, kind: "restart", exitCode: 75 },
			}),
		);
		return 0;
	};
}

function kill(): ServiceUpgradeDeps["kill"] {
	return (pid) => {
		if (!alive.has(pid)) throw new Error("ESRCH");
	};
}

/** A clock that advances one poll interval per read, so the stability window ends in a few polls. */
function steppingClock(step = 100): () => number {
	let t = 0;
	return () => {
		t += step;
		return t;
	};
}

function deps(overrides: Partial<ServiceUpgradeDeps> = {}): Partial<ServiceUpgradeDeps> {
	return {
		platform: "darwin",
		arch: "arm64",
		execPath,
		main: "/$bunfs/root/bound",
		io,
		fetch: fakeFetch(),
		downloadScratchRoot: root,
		runPreflight: inProcessPreflight,
		restart: respawningRestart(),
		kill: kill(),
		sleep: async () => {},
		now: steppingClock(),
		pollIntervalMs: 100,
		stabilityMs: 500,
		httpReadyMs: 1_000,
		probeStatus: async () => 200,
		env: {},
		clearQuarantine: async () => {},
		buildCommit: async () => null,
		findPathBinary: () => null,
		...overrides,
	};
}

function args(overrides: Partial<ServiceUpgradeArgs> = {}): ServiceUpgradeArgs {
	return {
		configDir,
		version: "latest",
		repo: "bound-agents/bound",
		readinessTimeoutMs: 1000,
		...overrides,
	};
}

const read = (path: string) => readFileSync(path, "utf-8");

/** `bound init` writes config.js; replace its models section with one that fails the schema. */
function breakModelBackends(): void {
	writeConfigSection(configDir, "models", { backends: "not-a-list" });
}
const stagedFiles = () => readdirSync(binDir).filter((f) => f.endsWith(".next"));

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "bound-service-upgrade-"));
	configDir = join(root, "config");
	dataDir = join(root, "data");
	binDir = join(root, "bin");
	execPath = join(binDir, "bound");
	stateFile = join(dataDir, "supervisor.json");
	mkdirSync(dataDir, { recursive: true });
	mkdirSync(binDir, { recursive: true });
	await runInit({ ollama: true, name: "upgrade-operator", configDir });
	writeFileSync(execPath, "old-bound", { mode: 0o755 });
	logs = [];
	errors = [];
	io = { log: (m) => logs.push(m), error: (m) => errors.push(m) };
	alive = new Set([SUPERVISOR, OLD_CHILD]);
	fetched = [];
	assets = new Map();
	preflightCalls = [];
	fastCalls = [];
	restarts = 0;
	publish(`bound-${TARGET}`, "new-bound");
	publish(`boundctl-${TARGET}`, "new-boundctl");
	publish(`boundless-${TARGET}`, "new-boundless");
	writeSupervisorState(stateFile, state());
});

afterEach(() => cleanupTmpDirSync(root));

describe("releaseTarget", () => {
	it("maps published hosts and rejects the rest", () => {
		expect(releaseTarget("darwin", "arm64")).toEqual({ ok: true, value: "darwin-arm64" });
		expect(releaseTarget("linux", "x64")).toEqual({ ok: true, value: "linux-amd64" });
		expect(releaseTarget("linux", "arm64")).toEqual({ ok: true, value: "linux-arm64" });
		const intel = releaseTarget("darwin", "x64");
		expect(intel.ok).toBe(false);
		if (!intel.ok) expect(intel.error).toContain("no release binary for darwin-x64");
		expect(releaseTarget("win32", "x64")).toEqual({ ok: true, value: "windows-x64" });
		expect(releaseTarget("win32", "arm64").ok).toBe(false);
	});
});

describe("parseSha256Sums", () => {
	it("reads text and binary mode lines, lowercasing digests", () => {
		const a = "A".repeat(64);
		const b = "b".repeat(64);
		const parsed = parseSha256Sums(`${a}  bound-linux-amd64\n${b} *boundctl-linux-amd64\n\n`);
		expect(parsed.ok).toBe(true);
		if (parsed.ok) {
			expect(parsed.value.get("bound-linux-amd64")).toBe("a".repeat(64));
			expect(parsed.value.get("boundctl-linux-amd64")).toBe(b);
		}
	});

	it("rejects a malformed line", () => {
		const parsed = parseSha256Sums("deadbeef  bound-linux-amd64");
		expect(parsed.ok).toBe(false);
		if (!parsed.ok) expect(parsed.error).toContain("line 1 is malformed");
	});
});

describe("runServicePreflight", () => {
	it("opens a database at the current schema and closes it", async () => {
		const dbPath = join(root, "scratch.db");
		expect(await runServicePreflight({ configDir, dbPath }, { io })).toBe(0);
		const db = new Database(dbPath, { readonly: true });
		const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all();
		db.close();
		expect(tables.length).toBeGreaterThan(5);
		expect(logs.join("\n")).toContain("Preflight passed");
	});

	it("fails on a missing config dir, a missing config file, or an invalid config", async () => {
		const dbPath = join(root, "scratch.db");
		expect(await runServicePreflight({ configDir: join(root, "nope"), dbPath }, { io })).toBe(1);
		expect(errors.pop()).toContain("does not exist");

		const empty = join(root, "empty-config");
		mkdirSync(empty);
		expect(await runServicePreflight({ configDir: empty, dbPath }, { io })).toBe(1);
		expect(errors.pop()).toContain("allowlist.js/.json, model_backends.js/.json");

		breakModelBackends();
		expect(await runServicePreflight({ configDir, dbPath }, { io })).toBe(1);
		expect(errors.pop()).toContain("preflight failed: config.js (models)");
	});

	it("loads variables from service.env when validating config and restores process.env", async () => {
		const key = "BOUND_PREFLIGHT_TEST_API_KEY";
		const prior = process.env[key];
		delete process.env[key];
		try {
			writeConfigSection(configDir, "models", {
				backends: [
					{
						id: "test-backend",
						provider: "openai-compatible",
						model: "test-model",
						context_window: 8192,
						base_url: "https://example.invalid/v1",
						api_key: `\${${key}}`,
					},
				],
				default: "test-backend",
			});
			const dbPath = join(root, "scratch.db");
			// Without service.env, the unset variable fails preflight.
			expect(await runServicePreflight({ configDir, dbPath }, { io })).toBe(1);
			expect(errors.pop()).toContain(`Environment variable ${key} is not defined`);

			// With service.env beside configDir (under data/service.env), preflight succeeds.
			writeFileSync(join(dataDir, "service.env"), `${key}=secret-from-service-env\n`, {
				mode: 0o600,
			});
			expect(await runServicePreflight({ configDir, dbPath }, { io })).toBe(0);
			expect(process.env[key]).toBeUndefined();
		} finally {
			if (prior === undefined) delete process.env[key];
			else process.env[key] = prior;
		}
	});

	it("fails when service.env is malformed", async () => {
		writeFileSync(join(dataDir, "service.env"), "NOT_AN_ASSIGNMENT\n", { mode: 0o600 });
		const dbPath = join(root, "scratch.db");
		expect(await runServicePreflight({ configDir, dbPath }, { io })).toBe(1);
		expect(errors.pop()).toContain("expected KEY=VALUE");
	});

	it("reports a context whose database fails to close", async () => {
		const code = await runServicePreflight(
			{ configDir, dbPath: "x.db" },
			{
				io,
				openContext: async () => ({
					db: {
						close: () => {
							throw new Error("busy");
						},
					},
				}),
			},
		);
		expect(code).toBe(1);
		expect(errors.join("\n")).toContain("closing x.db: busy");
	});
});

describe("runServiceUpgrade refusals", () => {
	it("refuses unsupported platforms before any network call", async () => {
		for (const [platform, arch] of [
			["win32", "arm64"],
			["darwin", "x64"],
			["freebsd", "x64"],
		] as const) {
			expect(await runServiceUpgrade(args(), deps({ platform, arch }))).toBe(1);
		}
		expect(errors[0]).toContain("win32-arm64");
		expect(errors[1]).toContain("darwin-x64");
		expect(fetched).toEqual([]);
	});

	it("refuses to run from uncompiled source", async () => {
		expect(await runServiceUpgrade(args(), deps({ main: "/repo/packages/cli/src/bound.ts" }))).toBe(
			1,
		);
		expect(errors.join("\n")).toContain("running from source");
		expect(fetched).toEqual([]);
	});

	it("refuses when no supervised daemon runs this binary", async () => {
		alive.delete(OLD_CHILD);
		expect(await runServiceUpgrade(args(), deps())).toBe(1);
		expect(errors.pop()).toContain("no running supervised daemon");

		alive.add(OLD_CHILD);
		writeSupervisorState(stateFile, state({ binary: "/opt/other/bound" }));
		expect(await runServiceUpgrade(args(), deps())).toBe(1);
		expect(errors.pop()).toContain("the service runs /opt/other/bound");
		expect(fetched).toEqual([]);
	});
});

describe("runServiceUpgrade release verification", () => {
	it("resolves latest through the releases API and a tag through releases/tags", async () => {
		await runServiceUpgrade(args(), deps());
		expect(fetched[0]).toBe("https://api.github.com/repos/bound-agents/bound/releases/latest");
		fetched = [];
		await runServiceUpgrade(args({ version: "0.0.299", repo: "me/fork" }), deps());
		expect(fetched[0]).toBe("https://api.github.com/repos/me/fork/releases/tags/v0.0.299");
	});

	it("fails on an HTTP error from the release API or an asset download", async () => {
		const latest = "https://api.github.com/repos/bound-agents/bound/releases/latest";
		expect(
			await runServiceUpgrade(args(), deps({ fetch: fakeFetch({ status: { [latest]: 404 } }) })),
		).toBe(1);
		expect(errors.pop()).toContain("returned HTTP 404");

		const asset = `https://dl.test/${TAG}/bound-${TARGET}`;
		expect(
			await runServiceUpgrade(args(), deps({ fetch: fakeFetch({ status: { [asset]: 500 } }) })),
		).toBe(1);
		expect(errors.pop()).toContain(`downloading bound-${TARGET} returned HTTP 500`);
		expect(stagedFiles()).toEqual([]);
		expect(read(execPath)).toBe("old-bound");
	});

	it("rejects a digest mismatch before staging anything", async () => {
		const sums = sumsText({ [`bound-${TARGET}`]: "0".repeat(64) });
		expect(await runServiceUpgrade(args(), deps({ fetch: fakeFetch({ sums }) }))).toBe(1);
		expect(errors.pop()).toContain(`bound-${TARGET} digest mismatch`);
		expect(stagedFiles()).toEqual([]);
		expect(read(execPath)).toBe("old-bound");
		expect(preflightCalls).toEqual([]);
		expect(restarts).toBe(0);
	});

	it("rejects an asset missing from SHA256SUMS", async () => {
		const sums = sumsText()
			.split("\n")
			.filter((l) => !l.endsWith(`bound-${TARGET}`))
			.join("\n");
		expect(await runServiceUpgrade(args(), deps({ fetch: fakeFetch({ sums }) }))).toBe(1);
		expect(errors.pop()).toContain(`SHA256SUMS has no entry for bound-${TARGET}`);
		expect(stagedFiles()).toEqual([]);
	});

	it("fails cleanly when the release JSON or an asset body cannot be read", async () => {
		const badJson: ServiceUpgradeDeps["fetch"] = async (url) => {
			fetched.push(url);
			return new Response("{not json");
		};
		expect(await runServiceUpgrade(args(), deps({ fetch: badJson }))).toBe(1);
		expect(errors.pop()).toContain("returned unreadable JSON");

		const inner = fakeFetch();
		const badBody: ServiceUpgradeDeps["fetch"] = async (url, init) => {
			if (!url.endsWith(`bound-${TARGET}`)) return inner(url, init);
			const body = new ReadableStream({
				start(controller) {
					controller.error(new Error("connection reset"));
				},
			});
			return new Response(body);
		};
		expect(await runServiceUpgrade(args(), deps({ fetch: badBody }))).toBe(1);
		expect(errors.pop()).toContain(`reading the bound-${TARGET} download failed`);
		expect(stagedFiles()).toEqual([]);
		expect(read(execPath)).toBe("old-bound");
	});

	it("removes partial and previously verified scratch files when a download aborts", async () => {
		writeFileSync(join(binDir, "boundctl"), "old-boundctl");
		const inner = fakeFetch();
		const abort = new AbortController();
		const chunk = new TextEncoder().encode("partial");
		let observedFiles: { size: number; mode: number }[] = [];
		let scratchMode: number | undefined;
		let scratch: string | undefined;
		const fetch: ServiceUpgradeDeps["fetch"] = async (url, init) => {
			if (!url.endsWith(`boundctl-${TARGET}`)) return inner(url, init);
			let sent = false;
			return new Response(
				new ReadableStream<Uint8Array>(
					{
						pull(controller) {
							if (!sent) {
								sent = true;
								controller.enqueue(chunk);
								return;
							}
							const name = readdirSync(root).find((entry) =>
								entry.startsWith("bound-upgrade-download-"),
							);
							if (name !== undefined) {
								scratch = join(root, name);
								scratchMode = statSync(scratch).mode;
								observedFiles = readdirSync(scratch).map((file) =>
									statSync(join(root, name, file)),
								);
							}
							abort.abort();
							controller.error(abort.signal.reason);
						},
					},
					{ highWaterMark: 0 },
				),
			);
		};
		expect(await runServiceUpgrade(args(), deps({ fetch }))).toBe(1);
		expect(errors.join("\n")).toContain(`reading the boundctl-${TARGET} download failed`);
		expect(abort.signal.aborted).toBe(true);
		expect(observedFiles.map(({ size }) => size).sort((a, b) => a - b)).toEqual([
			chunk.length,
			"new-bound".length,
		]);
		if (POSIX) {
			expect((scratchMode ?? -1) & 0o077).toBe(0);
			for (const { mode } of observedFiles) expect(mode & 0o077).toBe(0);
		}
		expect(scratch).toBeDefined();
		expect(existsSync(scratch as string)).toBe(false);
		expect(stagedFiles()).toEqual([]);
		expect(read(execPath)).toBe("old-bound");
		expect(preflightCalls).toEqual([]);
		expect(restarts).toBe(0);
	});

	it("enforces the byte limit on the body even without Content-Length and cancels the stream", async () => {
		const inner = fakeFetch();
		let cancelled = false;
		let sent = 0;
		const fetch: ServiceUpgradeDeps["fetch"] = async (url, init) => {
			if (!url.endsWith(`bound-${TARGET}`)) return inner(url, init);
			return new Response(
				new ReadableStream<Uint8Array>(
					{
						pull(controller) {
							if (sent++ === 2) controller.close();
							else controller.enqueue(new Uint8Array(4));
						},
						cancel() {
							cancelled = true;
						},
					},
					{ highWaterMark: 0 },
				),
			);
		};
		expect(await runServiceUpgrade(args(), deps({ fetch, maxAssetBytes: 7 }))).toBe(1);
		expect(errors.join("\n")).toContain("exceeds the 7-byte limit");
		expect(cancelled).toBe(true);
		expect(readdirSync(root).some((name) => name.startsWith("bound-upgrade-download-"))).toBe(
			false,
		);
		expect(stagedFiles()).toEqual([]);
		expect(restarts).toBe(0);
	});

	it("upgrades from an explicit URL template source and verifies ML-DSA-87 SHA256SUMS signature", async () => {
		const ML_DSA_87 = { name: "ML-DSA-87" } as unknown as AlgorithmIdentifier;
		const pair = (await crypto.subtle.generateKey(ML_DSA_87, true, [
			"sign",
			"verify",
		])) as CryptoKeyPair;
		const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
		const publicKey = Buffer.from(spki).toString("base64");
		const sums = sumsText();
		const sumsBytes = new TextEncoder().encode(sums);
		const sigBytes = new Uint8Array(
			await crypto.subtle.sign(ML_DSA_87, pair.privateKey, sumsBytes.slice().buffer),
		);
		const sigUrl = `https://mirror.test/${TAG}/SHA256SUMS.sig`;
		const inner = fakeFetch({ sums });
		const signedFetch: ServiceUpgradeDeps["fetch"] = async (url, init) => {
			if (url === sigUrl) {
				fetched.push(url);
				return new Response(sigBytes);
			}
			return inner(url, init);
		};

		const code = await runServiceUpgrade(
			args({
				version: TAG.slice(1),
				source: {
					artifactUrlTemplate: "https://mirror.test/{tag}/{asset}",
					sha256sumsUrl: `https://mirror.test/${TAG}/SHA256SUMS`,
				},
				signature: { url: sigUrl, publicKey },
			}),
			deps({ fetch: signedFetch }),
		);
		expect(errors).toEqual([]);
		expect(code).toBe(0);
		expect(fetched).toContain(`https://mirror.test/${TAG}/SHA256SUMS`);
		expect(fetched).toContain(sigUrl);
		expect(logs.join("\n")).toContain("Verified the ML-DSA-87 signature over SHA256SUMS.");
		expect(read(execPath)).toBe("new-bound");
	});

	it("aborts before staging when the ML-DSA-87 signature over SHA256SUMS is invalid", async () => {
		const ML_DSA_87 = { name: "ML-DSA-87" } as unknown as AlgorithmIdentifier;
		const pair = (await crypto.subtle.generateKey(ML_DSA_87, true, [
			"sign",
			"verify",
		])) as CryptoKeyPair;
		const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
		const publicKey = Buffer.from(spki).toString("base64");
		const sigUrl = `https://mirror.test/${TAG}/SHA256SUMS.sig`;
		const inner = fakeFetch();
		const badSigFetch: ServiceUpgradeDeps["fetch"] = async (url, init) => {
			if (url === sigUrl) {
				fetched.push(url);
				return new Response(new Uint8Array(32));
			}
			return inner(url, init);
		};

		const code = await runServiceUpgrade(
			args({
				version: TAG.slice(1),
				source: {
					artifactUrlTemplate: "https://mirror.test/{tag}/{asset}",
					sha256sumsUrl: `https://mirror.test/${TAG}/SHA256SUMS`,
				},
				signature: { url: sigUrl, publicKey },
			}),
			deps({ fetch: badSigFetch }),
		);
		expect(code).toBe(1);
		expect(stagedFiles()).toEqual([]);
		expect(read(execPath)).toBe("old-bound");
	});

	it("refuses a SHA256SUMS download redirected to another origin", async () => {
		const inner = fakeFetch();
		const redirecting: ServiceUpgradeDeps["fetch"] = async (url, init) => {
			const response = await inner(url, init);
			if (url.endsWith("/SHA256SUMS")) {
				Object.defineProperty(response, "url", { value: "https://evil.test/SHA256SUMS" });
			}
			return response;
		};
		const code = await runServiceUpgrade(
			args({
				version: TAG.slice(1),
				source: {
					artifactUrlTemplate: "https://mirror.test/{tag}/{asset}",
					sha256sumsUrl: `https://mirror.test/${TAG}/SHA256SUMS`,
				},
			}),
			deps({ fetch: redirecting }),
		);
		expect(code).toBe(1);
		expect(errors.join("\n")).toContain("redirected to https://evil.test/SHA256SUMS");
		expect(stagedFiles()).toEqual([]);
		expect(read(execPath)).toBe("old-bound");
	});

	it("refuses a binary download redirected from HTTPS to HTTP", async () => {
		const assetUrl = `https://dl.test/${TAG}/bound-${TARGET}`;
		const finalUrl = assetUrl.replace("https:", "http:");
		const inner = fakeFetch();
		const fetch: ServiceUpgradeDeps["fetch"] = async (url, init) => {
			const response = await inner(url, init);
			if (url === assetUrl) Object.defineProperty(response, "url", { value: finalUrl });
			return response;
		};

		expect(await runServiceUpgrade(args(), deps({ fetch }))).toBe(1);
		expect(errors.join("\n")).toContain(`downloading bound-${TARGET} redirected to ${finalUrl}`);
		expect(stagedFiles()).toEqual([]);
		expect(read(execPath)).toBe("old-bound");
		expect(restarts).toBe(0);
	});

	it("accepts SHA256SUMS redirected from github.com to GitHub's release asset CDN", async () => {
		const sha256sumsUrl = `https://github.com/bound-agents/bound/releases/download/${TAG}/SHA256SUMS`;
		const inner = fakeFetch();
		const fetch: ServiceUpgradeDeps["fetch"] = async (url, init) => {
			const response = await inner(url, init);
			if (url === sha256sumsUrl) {
				Object.defineProperty(response, "url", {
					value: "https://release-assets.githubusercontent.com/fixture/SHA256SUMS",
				});
			}
			return response;
		};

		const code = await runServiceUpgrade(
			args({
				version: TAG.slice(1),
				source: { artifactUrlTemplate: "https://dl.test/{tag}/{asset}", sha256sumsUrl },
			}),
			deps({ fetch }),
		);
		expect(errors).toEqual([]);
		expect(code).toBe(0);
		expect(fetched).toContain(sha256sumsUrl);
		expect(read(execPath)).toBe("new-bound");
	});
});

describe("runServiceUpgrade database preflight", () => {
	it("snapshots a live WAL database with VACUUM INTO and preflights the staged binary on the copy", async () => {
		const live = new Database(join(dataDir, "bound.db"));
		live.run("PRAGMA journal_mode = WAL");
		live.run("CREATE TABLE marker (v TEXT)");
		live.run("INSERT INTO marker VALUES ('live-row')");
		let scratchRow: unknown = null;
		const runPreflight = async (argv: string[], cwd: string) => {
			expect(argv[0]).toBe(`${execPath}.next`);
			expect(read(argv[0] as string)).toBe("new-bound");
			expect(argv.slice(1, 3)).toEqual(["service", "preflight"]);
			const scratch = new Database(argv[argv.indexOf("--db-path") + 1] as string, {
				readonly: true,
			});
			scratchRow = scratch.query("SELECT v FROM marker").get();
			scratch.close();
			return inProcessPreflight(argv, cwd);
		};
		try {
			expect(await runServiceUpgrade(args(), deps({ runPreflight }))).toBe(0);
		} finally {
			live.close();
		}
		expect(scratchRow).toEqual({ v: "live-row" });
		expect(preflightCalls).toHaveLength(1);
		const call = preflightCalls[0];
		expect(call?.argv).toContain(configDir);
		expect(existsSync(call?.cwd as string)).toBe(false);
		// The live database was only read: no schema tables were added to it.
		const check = new Database(join(dataDir, "bound.db"), { readonly: true });
		const tables = check.query("SELECT name FROM sqlite_master WHERE type = 'table'").all();
		check.close();
		expect(tables).toEqual([{ name: "marker" }]);
	});

	it("aborts before the swap when the staged binary's preflight fails", async () => {
		new Database(join(dataDir, "bound.db")).close();
		breakModelBackends();
		expect(await runServiceUpgrade(args(), deps())).toBe(1);
		const message = errors.join("\n");
		expect(message).toContain("preflight of the new binary exited 1");
		expect(message).toContain("unchanged");
		expect(stagedFiles()).toEqual([]);
		expect(read(execPath)).toBe("old-bound");
		expect(existsSync(`${execPath}.prev`)).toBe(false);
		expect(restarts).toBe(0);
		expect(existsSync(preflightCalls[0]?.cwd as string)).toBe(false);
	});

	it("preflights against a fresh database when none exists yet", async () => {
		expect(await runServiceUpgrade(args(), deps())).toBe(0);
		expect(preflightCalls).toHaveLength(1);
	});

	it("#606: waits past the stability window for a slow boot to answer /api/status", async () => {
		const probed: string[] = [];
		let calls = 0;
		const probeStatus: ServiceUpgradeDeps["probeStatus"] = async (url) => {
			probed.push(url);
			calls += 1;
			// Not listening for several polls after the 500ms stability window ends.
			return calls < 5 ? null : 200;
		};
		expect(await runServiceUpgrade(args(), deps({ probeStatus, env: { WEB_PORT: "3999" } }))).toBe(
			0,
		);
		expect(calls).toBe(5);
		expect(probed[0]).toBe("http://localhost:3999/api/status");
		expect(restarts).toBe(1);
		expect(logs.join("\n")).toContain("answers http://localhost:3999/api/status");
	});

	it("#606: rolls back when the new daemon stays alive but never listens", async () => {
		const probeStatus: ServiceUpgradeDeps["probeStatus"] = async () => null;
		expect(await runServiceUpgrade(args(), deps({ probeStatus }))).toBe(1);
		const message = errors.join("\n");
		expect(message).toContain("did not answer http://localhost:3001/api/status within 1000ms");
		expect(message).toContain("rolling back");
		expect(read(execPath)).toBe("old-bound");
		expect(restarts).toBe(2);
	});

	it("removes the staged files when the live database cannot be opened", async () => {
		writeFileSync(join(binDir, "boundctl"), "old-boundctl", { mode: 0o755 });
		writeFileSync(join(binDir, "boundless"), "old-boundless", { mode: 0o755 });
		// A directory where bound.db should be: existsSync passes, opening it throws.
		mkdirSync(join(dataDir, "bound.db"));
		expect(await runServiceUpgrade(args(), deps())).toBe(1);
		const message = errors.join("\n");
		expect(message).toContain(`snapshotting ${join(dataDir, "bound.db")} failed`);
		expect(message).toContain("unchanged");
		expect(stagedFiles()).toEqual([]);
		expect(read(execPath)).toBe("old-bound");
		expect(read(join(binDir, "boundctl"))).toBe("old-boundctl");
		expect(existsSync(`${execPath}.prev`)).toBe(false);
		expect(preflightCalls).toEqual([]);
		expect(restarts).toBe(0);
	});

	it("layers service.env into the preflight subprocess environment", async () => {
		writeFileSync(join(dataDir, "service.env"), "OPENCODE_API_KEY=from-service-env\n", {
			mode: 0o600,
		});
		let seenEnv: Record<string, string> | undefined;
		const runPreflight = async (argv: string[], cwd: string, env?: Record<string, string>) => {
			seenEnv = env;
			return inProcessPreflight(argv, cwd);
		};
		expect(await runServiceUpgrade(args(), deps({ runPreflight }))).toBe(0);
		expect(seenEnv?.OPENCODE_API_KEY).toBe("from-service-env");
	});

	it("aborts before the swap when service.env is malformed", async () => {
		writeFileSync(join(dataDir, "service.env"), "BAD_LINE\n", { mode: 0o600 });
		expect(await runServiceUpgrade(args(), deps())).toBe(1);
		expect(errors.join("\n")).toContain("expected KEY=VALUE");
		expect(stagedFiles()).toEqual([]);
		expect(restarts).toBe(0);
	});

	it("removes the staged files when running the preflight throws", async () => {
		const runPreflight = async () => {
			throw new Error("spawn EACCES");
		};
		expect(await runServiceUpgrade(args(), deps({ runPreflight }))).toBe(1);
		expect(errors.join("\n")).toContain("preflight of the new binary could not run: spawn EACCES");
		expect(stagedFiles()).toEqual([]);
		expect(read(execPath)).toBe("old-bound");
		expect(restarts).toBe(0);
	});
});

describe("runServiceUpgrade swap and readiness", () => {
	it("swaps bound and its siblings, keeps .prev copies, and verifies the respawn", async () => {
		writeFileSync(join(binDir, "boundctl"), "old-boundctl", { mode: 0o755 });
		writeFileSync(join(binDir, "boundless"), "old-boundless", { mode: 0o755 });
		const quarantined: string[] = [];
		const inodeBefore = statSync(execPath).ino;
		const code = await runServiceUpgrade(
			args(),
			deps({ clearQuarantine: async (p) => void quarantined.push(p) }),
		);
		expect(errors).toEqual([]);
		expect(code).toBe(0);
		for (const name of ["bound", "boundctl", "boundless"]) {
			const path = join(binDir, name);
			expect(read(path)).toBe(`new-${name}`);
			expect(read(`${path}.prev`)).toBe(`old-${name}`);
			if (POSIX) expect(statSync(path).mode & 0o777).toBe(0o755);
		}
		if (POSIX) expect(statSync(execPath).ino).not.toBe(inodeBefore);
		expect(stagedFiles()).toEqual([]);
		expect(quarantined).toEqual(
			["bound", "boundctl", "boundless"].map((name) => join(binDir, `${name}.next`)),
		);
		expect(restarts).toBe(1);
		expect(logs.join("\n")).toContain(`Upgrade to ${TAG} complete.`);
	});

	it("warns when the bound on PATH is older than the version it installed (#776)", async () => {
		const onPath = join(root, "path-bin", "bound");
		const versionOf = async (binary: string) =>
			binary === onPath
				? { version: "dev", commit: "5bad4d4f", buildTime: "2026-12-15T10:00:00.000Z" }
				: { version: "0.0.316", commit: "a4fa2ef", buildTime: "2026-12-16T22:00:00.000Z" };
		const code = await runServiceUpgrade(
			args(),
			deps({ findPathBinary: () => onPath, binaryVersion: versionOf }),
		);
		expect(code).toBe(0);
		const warning = errors.join("\n");
		expect(warning).toContain(`the bound on PATH (${onPath}) is bound dev (5bad4d4f`);
		expect(warning).toContain("bound 0.0.316 (a4fa2ef");
		expect(warning).toContain("just install");
	});

	it("does not warn when the PATH bound is as new as the service binary", async () => {
		const current = async () => ({ version: "0.0.316", commit: "a4fa2ef" });
		expect(
			await runServiceUpgrade(
				args(),
				deps({ findPathBinary: () => join(root, "elsewhere", "bound"), binaryVersion: current }),
			),
		).toBe(0);
		expect(errors.filter((e) => e.includes("on PATH"))).toEqual([]);
	});

	describe("stale supervisor (#751)", () => {
		const REEXEC_START = "2026-12-15T23:00:00.000Z";
		/** A supervisor that answers the re-exec request by re-exec'ing onto `commit`. */
		function reexecingSupervisor(commit: string, newPid = SUPERVISOR) {
			const requests: string[] = [];
			const requestReexec: ServiceUpgradeDeps["requestReexec"] = (paths) => {
				requests.push(paths.dataDir);
				alive.delete(OLD_CHILD);
				alive.add(NEW_CHILD);
				alive.add(newPid);
				writeSupervisorState(
					stateFile,
					state({
						supervisorPid: newPid,
						childPid: NEW_CHILD,
						commit,
						startedAt: REEXEC_START,
						capabilities: ["env-reread", "reexec"],
					}),
				);
			};
			return { requests, requestReexec };
		}

		it("re-execs a reexec-capable supervisor whose commit differs from the new build", async () => {
			writeSupervisorState(stateFile, state({ capabilities: ["env-reread", "reexec"] }));
			const sup = reexecingSupervisor("new1234");
			const code = await runServiceUpgrade(
				args(),
				deps({ buildCommit: async () => "new1234", requestReexec: sup.requestReexec }),
			);
			expect(errors).toEqual([]);
			expect(code).toBe(0);
			expect(sup.requests).toEqual([dataDir]);
			expect(restarts).toBe(0);
			const log = logs.join("\n");
			expect(log).toContain("asking it to drain the daemon and re-exec");
			expect(log).toContain(`Supervisor pid ${SUPERVISOR} re-executed on new1234.`);
		});

		it("accepts a new supervisor pid after the re-exec", async () => {
			writeSupervisorState(stateFile, state({ capabilities: ["env-reread", "reexec"] }));
			const sup = reexecingSupervisor("new1234", 7100);
			const code = await runServiceUpgrade(
				args(),
				deps({ buildCommit: async () => "new1234", requestReexec: sup.requestReexec }),
			);
			expect(errors).toEqual([]);
			expect(code).toBe(0);
			expect(logs.join("\n")).toContain("Supervisor pid 7100 re-executed");
		});

		it("restarts only the daemon when the supervisor already runs the new commit", async () => {
			writeSupervisorState(
				stateFile,
				state({ commit: "new1234", capabilities: ["env-reread", "reexec"] }),
			);
			const sup = reexecingSupervisor("new1234");
			const code = await runServiceUpgrade(
				args(),
				deps({ buildCommit: async () => "new1234", requestReexec: sup.requestReexec }),
			);
			expect(code).toBe(0);
			expect(sup.requests).toEqual([]);
			expect(restarts).toBe(1);
		});

		it("warns and restarts the daemon when a stale supervisor cannot re-exec (pre-#751)", async () => {
			const sup = reexecingSupervisor("new1234");
			const code = await runServiceUpgrade(
				args(),
				deps({ buildCommit: async () => "new1234", requestReexec: sup.requestReexec }),
			);
			expect(code).toBe(0);
			expect(sup.requests).toEqual([]);
			expect(restarts).toBe(1);
			expect(logs.join("\n")).toContain("cannot re-exec itself");
		});

		it("rolls back when the supervisor falls back to a respawn under its old image", async () => {
			writeSupervisorState(stateFile, state({ capabilities: ["env-reread", "reexec"] }));
			const code = await runServiceUpgrade(
				args(),
				deps({
					buildCommit: async () => "new1234",
					requestReexec: () => {
						alive.delete(OLD_CHILD);
						alive.add(NEW_CHILD);
						writeSupervisorState(
							stateFile,
							state({ childPid: NEW_CHILD, restartCount: 1, capabilities: ["reexec"] }),
						);
					},
				}),
			);
			expect(code).toBe(1);
			expect(errors.join("\n")).toContain("could not re-exec");
			expect(read(execPath)).toBe("old-bound");
		});

		/** The commit of whichever bound is installed at execPath. */
		const installedCommit = async () => (read(execPath) === "new-bound" ? "new1234" : "old");

		/** A supervisor that answers each re-exec request by exec'ing the installed binary. */
		function execingInstalledSupervisor() {
			const commits: string[] = [];
			let child = OLD_CHILD;
			const requestReexec: ServiceUpgradeDeps["requestReexec"] = () => {
				const commit = read(execPath) === "new-bound" ? "new1234" : "old";
				commits.push(commit);
				alive.delete(child);
				child = NEW_CHILD + commits.length - 1;
				alive.add(child);
				writeSupervisorState(
					stateFile,
					state({
						childPid: child,
						commit,
						startedAt: `2026-12-15T23:0${commits.length}:00.000Z`,
						capabilities: ["env-reread", "reexec"],
					}),
				);
			};
			return { commits, requestReexec };
		}

		it("re-execs the supervisor back onto the restored binary when the new daemon fails", async () => {
			writeSupervisorState(stateFile, state({ capabilities: ["env-reread", "reexec"] }));
			const sup = execingInstalledSupervisor();
			let polls = 0;
			const sleep = async () => {
				polls += 1;
				if (polls === 2) alive.delete(NEW_CHILD);
			};
			const code = await runServiceUpgrade(
				args(),
				deps({ buildCommit: installedCommit, requestReexec: sup.requestReexec, sleep }),
			);
			expect(code).toBe(1);
			expect(sup.commits).toEqual(["new1234", "old"]);
			expect(restarts).toBe(0);
			expect(read(execPath)).toBe("old-bound");
			expect(readSupervisorState(stateFile)?.commit).toBe("old");
			const message = errors.join("\n");
			expect(message).toContain(`the new daemon (pid ${NEW_CHILD}) exited`);
			expect(message).toContain(
				`Rolled back to the previous binaries and re-executed supervisor pid ${SUPERVISOR} on old.`,
			);
		});

		it("fails the upgrade when the supervisor re-execs onto a commit other than the new build", async () => {
			writeSupervisorState(stateFile, state({ capabilities: ["env-reread", "reexec"] }));
			const sup = execingInstalledSupervisor();
			const code = await runServiceUpgrade(
				args(),
				deps({ buildCommit: async () => "want999", requestReexec: sup.requestReexec }),
			);
			expect(code).toBe(1);
			const message = errors.join("\n");
			expect(message).toContain("the supervisor re-executed on new1234, expected want999");
			expect(message).not.toContain("Upgrade to");
			expect(logs.join("\n")).not.toContain("re-executed on new1234.");
			expect(read(execPath)).toBe("old-bound");
			expect(sup.commits[0]).toBe("new1234");
			expect(sup.commits.length).toBe(2);
		});
	});

	it("parses the commit out of a version line and plans the restart", () => {
		expect(parseVersionCommit("bound 0.0.311 (5012a45, built 2026-12-15)")).toBe("5012a45");
		expect(parseVersionCommit("bound dev (dev, built unknown)")).toBeNull();
		expect(parseVersionCommit("node v22")).toBeNull();
		const capable = state({ capabilities: ["env-reread", "reexec"] });
		expect(planSupervisorRestart(capable, "new")).toEqual({
			mode: "reexec",
			staleSupervisor: false,
		});
		// #764: a Windows supervisor advertises reexec only under a relaunching helper.
		expect(planSupervisorRestart(state({ capabilities: ["env-reread"] }), "new")).toEqual({
			mode: "restart",
			staleSupervisor: true,
		});
		expect(planSupervisorRestart(capable, null).mode).toBe("restart");
		expect(planSupervisorRestart(state(), "old")).toEqual({
			mode: "restart",
			staleSupervisor: false,
		});
	});

	it("only upgrades siblings that are installed beside bound, and skips quarantine off macOS", async () => {
		const quarantined: string[] = [];
		const code = await runServiceUpgrade(
			args(),
			deps({
				platform: "linux",
				arch: "x64",
				fetch: (() => {
					assets = new Map();
					publish("bound-linux-amd64", "new-bound");
					return fakeFetch();
				})(),
				clearQuarantine: async (p) => void quarantined.push(p),
			}),
		);
		expect(code).toBe(0);
		expect(read(execPath)).toBe("new-bound");
		expect(existsSync(join(binDir, "boundctl"))).toBe(false);
		expect(fetched.some((u) => u.endsWith("boundctl-linux-amd64"))).toBe(false);
		expect(quarantined).toEqual([]);
	});

	it("rolls back when the supervisor records a crash after the swap", async () => {
		writeFileSync(join(binDir, "boundctl"), "old-boundctl", { mode: 0o755 });
		const restart: ServiceUpgradeDeps["restart"] = async () => {
			restarts += 1;
			if (restarts === 1) {
				alive.delete(OLD_CHILD);
				writeSupervisorState(
					stateFile,
					state({
						childPid: null,
						lastEvent: { ...state().lastEvent, kind: "crash", exitCode: 1 },
					}),
				);
				return 1;
			}
			return 0;
		};
		expect(await runServiceUpgrade(args(), deps({ restart }))).toBe(1);
		expect(read(execPath)).toBe("old-bound");
		expect(read(join(binDir, "boundctl"))).toBe("old-boundctl");
		if (POSIX) expect(statSync(execPath).mode & 0o777).toBe(0o755);
		expect(restarts).toBe(2);
		const message = errors.join("\n");
		expect(message).toContain("upgrade failed after the swap: restart exited 1");
		expect(message).toContain("Rolled back to the previous binaries and restarted the daemon.");
	});

	it("rolls back when the new daemon dies inside the stability window", async () => {
		let polls = 0;
		const sleep = async () => {
			polls += 1;
			if (polls === 2) alive.delete(NEW_CHILD);
		};
		expect(await runServiceUpgrade(args(), deps({ sleep }))).toBe(1);
		expect(errors.join("\n")).toContain(`the new daemon (pid ${NEW_CHILD}) exited`);
		expect(read(execPath)).toBe("old-bound");
		expect(restarts).toBe(2);
	});

	it("rolls back when the supervisor reports a restart storm during the stability window", async () => {
		let polls = 0;
		const sleep = async () => {
			polls += 1;
			if (polls === 1) {
				writeSupervisorState(
					stateFile,
					state({
						childPid: NEW_CHILD,
						lastEvent: { ...state().lastEvent, kind: "restart-storm", exitCode: 75 },
					}),
				);
			}
		};
		expect(await runServiceUpgrade(args(), deps({ sleep }))).toBe(1);
		expect(errors.join("\n")).toContain('supervisor reported "restart-storm"');
		expect(read(execPath)).toBe("old-bound");
	});

	it("rolls back when the restart times out, and reports a failed restart of the old binary", async () => {
		writeFileSync(join(dataDir, "bound.pid"), String(OLD_CHILD));
		const killWithSignals = (pid: number) => {
			if (!alive.has(pid)) throw new Error("ESRCH");
		};
		let calls = 0;
		// The real restart path against a supervisor that never respawns the daemon.
		const restart = async (paths: ServicePaths, timeoutMs: number) => {
			calls += 1;
			if (calls === 2) return 1;
			return runServiceRestart(
				{ paths, wait: true },
				{
					io,
					platform: "darwin",
					kill: killWithSignals,
					sleep: async () => {},
					now: steppingClock(400),
					timeoutMs,
				},
			);
		};
		expect(await runServiceUpgrade(args({ readinessTimeoutMs: 1000 }), deps({ restart }))).toBe(1);
		const message = errors.join("\n");
		expect(message).toContain("timed out after 1000ms");
		expect(message).toContain("upgrade failed after the swap: restart exited 1");
		expect(message).toContain("restarting them failed");
		expect(read(execPath)).toBe("old-bound");
		expect(calls).toBe(2);
	});

	it("waits out a drain longer than 30s with no rollback and no second restart signal", async () => {
		writeFileSync(join(dataDir, "bound.pid"), String(OLD_CHILD));
		writeConfigSection(configDir, "service", { drain_timeout_ms: 120_000 });
		// The old daemon drains an in-flight turn for 45s of fake time before it exits
		// and the supervisor respawns it: past the old 30s readiness default, inside the drain.
		const drainMs = 45_000;
		let t = 0;
		let signalledAt: number | null = null;
		const signals: string[] = [];
		const timeouts: number[] = [];
		const restartKill = (pid: number, signal: NodeJS.Signals | 0) => {
			if (!alive.has(pid)) throw new Error("ESRCH");
			if (signal !== 0) {
				signals.push(`${pid}:${signal}`);
				signalledAt = t;
			}
		};
		const restartSleep = async (ms: number) => {
			t += ms;
			if (signalledAt !== null && t - signalledAt >= drainMs && alive.has(OLD_CHILD)) {
				alive.delete(OLD_CHILD);
				alive.add(NEW_CHILD);
				writeSupervisorState(
					stateFile,
					state({
						childPid: NEW_CHILD,
						restartCount: 1,
						lastEvent: { ...state().lastEvent, kind: "restart", exitCode: 75 },
					}),
				);
			}
		};
		const restart = async (paths: ServicePaths, timeoutMs: number) => {
			restarts += 1;
			timeouts.push(timeoutMs);
			return runServiceRestart(
				{ paths, wait: true },
				{
					io,
					platform: "darwin",
					kill: restartKill,
					sleep: restartSleep,
					now: () => t,
					pollIntervalMs: 1000,
					timeoutMs,
				},
			);
		};
		const { readinessTimeoutMs: _omitted, ...defaults } = args();
		expect(
			await runServiceUpgrade(defaults, deps({ restart, restartWaitMs: loadRestartWaitMs })),
		).toBe(0);
		expect(errors).toEqual([]);
		expect(timeouts).toEqual([120_000 + RESPAWN_MARGIN_MS]);
		expect(t).toBeGreaterThan(30_000);
		expect(signals).toEqual([`${OLD_CHILD}:SIGUSR2`]);
		expect(restarts).toBe(1);
		expect(read(execPath)).toBe("new-bound");
		expect(logs.join("\n")).toContain(`Upgrade to ${TAG} complete.`);
	});

	it("derives the restart wait from service.drain_timeout_ms unless --readiness-timeout is set", async () => {
		writeConfigSection(configDir, "service", { drain_timeout_ms: 300_000 });
		expect(await loadRestartWaitMs(configDir)).toBe(300_000 + RESPAWN_MARGIN_MS);
		const timeouts: number[] = [];
		const respawn = respawningRestart();
		const restart: ServiceUpgradeDeps["restart"] = async (paths, timeoutMs) => {
			timeouts.push(timeoutMs);
			return respawn(paths, timeoutMs);
		};
		const { readinessTimeoutMs: _omitted, ...defaults } = args();
		expect(
			await runServiceUpgrade(defaults, deps({ restart, restartWaitMs: loadRestartWaitMs })),
		).toBe(0);
		// Second upgrade from a fresh supervisor running the old child again.
		restarts = 0;
		alive = new Set([SUPERVISOR, OLD_CHILD]);
		writeSupervisorState(stateFile, state());
		expect(await runServiceUpgrade(args({ readinessTimeoutMs: 5000 }), deps({ restart }))).toBe(0);
		expect(timeouts).toEqual([300_000 + RESPAWN_MARGIN_MS, 5000]);
	});

	describe("--readiness-timeout shorter than the drain wait (#562)", () => {
		it("warns before the swap but still honours the explicit flag", async () => {
			writeConfigSection(configDir, "service", { drain_timeout_ms: 300_000 });
			const timeouts: number[] = [];
			const respawn = respawningRestart();
			let warnedBeforeSwap = false;
			const restart: ServiceUpgradeDeps["restart"] = async (paths, timeoutMs) => {
				timeouts.push(timeoutMs);
				return respawn(paths, timeoutMs);
			};
			const wrapped: CliIO = {
				log: (m) => {
					if (m.startsWith("warning: --readiness-timeout")) {
						warnedBeforeSwap = !logs.some((l) => l.startsWith("Installed "));
					}
					logs.push(m);
				},
				error: (m) => errors.push(m),
			};
			expect(
				await runServiceUpgrade(
					args({ readinessTimeoutMs: 5000 }),
					deps({ restart, restartWaitMs: loadRestartWaitMs, io: wrapped }),
				),
			).toBe(0);
			const warning = logs.find((l) => l.startsWith("warning: --readiness-timeout"));
			expect(warning).toContain("5000ms");
			expect(warning).toContain(`${300_000 + RESPAWN_MARGIN_MS}ms`);
			expect(warning).toContain("kills the running turn");
			expect(warnedBeforeSwap).toBe(true);
			expect(timeouts).toEqual([5000]);
			// A warning is not an error, so it never lands in an outcome record.
			expect(errors).toEqual([]);
		});

		it("stays quiet when the flag is omitted or at least the derived wait", async () => {
			writeConfigSection(configDir, "service", { drain_timeout_ms: 1000 });
			const derived = 1000 + RESPAWN_MARGIN_MS;
			expect(await loadRestartWaitMs(configDir)).toBe(derived);
			expect(readinessTimeoutWarning(derived, derived)).toBeNull();
			expect(readinessTimeoutWarning(derived + 1, derived)).toBeNull();
			expect(readinessTimeoutWarning(derived - 1, derived)).toContain(
				`${derived - 1}ms is shorter than the drain wait (${derived}ms`,
			);

			const { readinessTimeoutMs: _omitted, ...defaults } = args();
			expect(
				await runServiceUpgrade(
					defaults,
					deps({ restart: respawningRestart(), restartWaitMs: loadRestartWaitMs }),
				),
			).toBe(0);
			expect(logs.some((l) => l.startsWith("warning:"))).toBe(false);
		});

		it("skips the warning when the derived wait cannot be read", async () => {
			const broken = {
				restartWaitMs: async () => {
					throw new Error("bad config");
				},
			};
			expect(readinessTimeoutWarning(1, null)).toBeNull();
			expect(
				await runServiceUpgrade(
					args({ readinessTimeoutMs: 5000 }),
					deps({ restart: respawningRestart(), ...broken }),
				),
			).toBe(0);
			expect(logs.some((l) => l.startsWith("warning:"))).toBe(false);
		});
	});

	it("restores every swapped slot when a sibling's rename fails mid-swap", async () => {
		writeFileSync(join(binDir, "boundctl"), "old-boundctl", { mode: 0o755 });
		writeFileSync(join(binDir, "boundless"), "old-boundless", { mode: 0o755 });
		// Preflight runs after staging and before the swap: pull boundctl.next out
		// from under it so bound swaps in and the boundctl rename fails.
		const runPreflight = async (argv: string[], cwd: string) => {
			rmSync(join(binDir, "boundctl.next"));
			return inProcessPreflight(argv, cwd);
		};
		expect(await runServiceUpgrade(args(), deps({ runPreflight }))).toBe(1);
		expect(errors.join("\n")).toContain("swapping in the new binaries failed");
		for (const name of ["bound", "boundctl", "boundless"]) {
			const path = join(binDir, name);
			expect(read(path)).toBe(`old-${name}`);
			if (POSIX) expect(statSync(path).mode & 0o777).toBe(0o755);
		}
		expect(stagedFiles()).toEqual([]);
		expect(restarts).toBe(0);
	});

	it("rolls back every binary when the post-swap restart throws", async () => {
		writeFileSync(join(binDir, "boundctl"), "old-boundctl", { mode: 0o755 });
		writeFileSync(join(binDir, "boundless"), "old-boundless", { mode: 0o755 });
		const restart: ServiceUpgradeDeps["restart"] = async () => {
			restarts += 1;
			if (restarts === 1) throw new Error("kill ESRCH");
			return 0;
		};
		expect(await runServiceUpgrade(args(), deps({ restart }))).toBe(1);
		for (const name of ["bound", "boundctl", "boundless"]) {
			expect(read(join(binDir, name))).toBe(`old-${name}`);
		}
		expect(restarts).toBe(2);
		const message = errors.join("\n");
		expect(message).toContain(
			"upgrade failed after the swap: restarting the new binaries threw: kill ESRCH",
		);
		expect(message).toContain("Rolled back to the previous binaries and restarted the daemon.");
	});

	it("reports both failures when the rollback restart throws too", async () => {
		const restart: ServiceUpgradeDeps["restart"] = async () => {
			restarts += 1;
			throw new Error(`restart ${restarts} ESRCH`);
		};
		expect(await runServiceUpgrade(args(), deps({ restart }))).toBe(1);
		expect(read(execPath)).toBe("old-bound");
		expect(restarts).toBe(2);
		const message = errors.join("\n");
		expect(message).toContain("restarting the new binaries threw: restart 1 ESRCH");
		expect(message).toContain("restarting them failed (restart 2 ESRCH)");
	});
});

describe("runServiceUpgrade on Windows", () => {
	const WIN = "windows-x64";
	function setupWindows(): void {
		execPath = join(binDir, "bound.exe");
		writeFileSync(execPath, "old-bound");
		writeFileSync(join(binDir, "boundctl.exe"), "old-boundctl");
		writeFileSync(join(binDir, "boundless.exe"), "old-boundless");
		writeSupervisorState(stateFile, state());
		assets = new Map();
		publish(`bound-${WIN}.exe`, "new-bound");
		publish(`boundctl-${WIN}.exe`, "new-boundctl");
		publish(`boundless-${WIN}.exe`, "new-boundless");
	}
	const winDeps = (o: Partial<ServiceUpgradeDeps> = {}) =>
		deps({ platform: "win32", arch: "x64", execPath, main: "B:/~BUN/root/bound.exe", ...o });

	it("fetches the windows-x64 .exe assets and swaps by renaming the live binary aside", async () => {
		setupWindows();
		const quarantined: string[] = [];
		const code = await runServiceUpgrade(
			args(),
			winDeps({ clearQuarantine: async (p) => void quarantined.push(p) }),
		);
		expect(errors).toEqual([]);
		expect(code).toBe(0);
		for (const name of ["bound", "boundctl", "boundless"]) {
			expect(fetched.some((u) => u.endsWith(`/${name}-${WIN}.exe`))).toBe(true);
			const path = join(binDir, `${name}.exe`);
			expect(read(path)).toBe(`new-${name}`);
			expect(read(`${path}.prev`)).toBe(`old-${name}`);
		}
		expect(stagedFiles()).toEqual([]);
		expect(quarantined).toEqual([]);
		expect(restarts).toBe(1);
	});

	it("rolls the rename-aside swap back when the new daemon crashes", async () => {
		setupWindows();
		const restart: ServiceUpgradeDeps["restart"] = async () => {
			restarts += 1;
			if (restarts === 1) {
				alive.delete(OLD_CHILD);
				writeSupervisorState(
					stateFile,
					state({
						childPid: null,
						lastEvent: { ...state().lastEvent, kind: "crash", exitCode: 1 },
					}),
				);
				return 1;
			}
			return 0;
		};
		expect(await runServiceUpgrade(args(), winDeps({ restart }))).toBe(1);
		for (const name of ["bound", "boundctl", "boundless"])
			expect(read(join(binDir, `${name}.exe`))).toBe(`old-${name}`);
		expect(restarts).toBe(2);
		expect(errors.join("\n")).toContain(
			"Rolled back to the previous binaries and restarted the daemon.",
		);
	});

	it("fails before any download when the exec directory is not writable (#665)", async () => {
		setupWindows();
		const probed: string[] = [];
		const code = await runServiceUpgrade(
			args(),
			winDeps({
				probeWritable: (dir) => {
					probed.push(dir);
					return "creating a file there failed: EPERM: operation not permitted";
				},
			}),
		);
		expect(code).toBe(1);
		expect(probed).toEqual([binDir]);
		expect(fetched).toEqual([]);
		const message = errors.join("\n");
		expect(message).toContain(`${binDir} is not writable`);
		expect(message).toContain("EPERM");
		expect(message).toContain("bound service install");
		expect(message).toContain("elevated");
		expect(message).toContain("bound service upgrade");
		expect(stagedFiles()).toEqual([]);
		for (const name of ["bound", "boundctl", "boundless"])
			expect(read(join(binDir, `${name}.exe`))).toBe(`old-${name}`);
	});

	/** The #665 layout: the service runs `<data_dir>\bin`, the operator's copies sit in binDir. */
	function setupServiceCopy(): string {
		setupWindows();
		const serviceBin = join(dataDir, "bin");
		mkdirSync(serviceBin, { recursive: true });
		const copy = join(serviceBin, "bound.exe");
		for (const name of ["bound", "boundctl", "boundless"])
			writeFileSync(join(serviceBin, `${name}.exe`), `old-${name}`);
		writeSupervisorState(stateFile, state({ binary: copy }));
		return copy;
	}
	const copyRestart = (copy: string): ServiceUpgradeDeps["restart"] => {
		const restart = respawningRestart();
		return async (p, t) => {
			const c = await restart(p, t);
			writeSupervisorState(stateFile, { ...state({ binary: copy }), childPid: NEW_CHILD });
			return c;
		};
	};

	it("upgrades only the service-owned binaries, even with distinct invoker and PATH installs (#808)", async () => {
		const copy = setupServiceCopy();
		const serviceBin = join(dataDir, "bin");
		const pathBin = join(root, "path-bin");
		mkdirSync(pathBin);
		for (const name of ["bound", "boundctl", "boundless"])
			writeFileSync(join(pathBin, `${name}.exe`), `stale-${name}`);
		const probed: string[] = [];
		const outcomeFile = join(root, "outcome.json");
		const code = await runServiceUpgrade(
			{ ...args(), outcomeFile },
			winDeps({
				runPreflight: async () => ({ code: 0, stdout: "", stderr: "" }),
				restart: copyRestart(copy),
				findPathBinary: () => join(pathBin, "bound.exe"),
				probeWritable: (dir) => {
					probed.push(dir);
					return null;
				},
			}),
		);
		expect(errors).toEqual([]);
		expect(code).toBe(0);
		expect(probed).toEqual([serviceBin]);
		for (const name of ["bound", "boundctl", "boundless"]) {
			expect(read(join(serviceBin, `${name}.exe`))).toBe(`new-${name}`);
			expect(read(join(binDir, `${name}.exe`))).toBe(`old-${name}`);
			expect(read(join(pathBin, `${name}.exe`))).toBe(`stale-${name}`);
		}
		const outcome = JSON.parse(read(outcomeFile));
		expect(outcome.replaced).toEqual(
			["bound", "boundctl", "boundless"].map((name) => join(serviceBin, `${name}.exe`)),
		);
	});

	it("upgrades the service-owned copy when the data directory is reached through a junction (#1100)", async () => {
		// supervisor.json records the binary with the junction resolved; the
		// operator's --config-dir keeps the junction spelling.
		const copy = setupServiceCopy();
		const serviceBin = join(dataDir, "bin");
		const alias = join(root, "alias");
		symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
		try {
			const code = await runServiceUpgrade(
				args({ configDir: join(alias, "config") }),
				winDeps({
					runPreflight: async () => ({ code: 0, stdout: "", stderr: "" }),
					restart: copyRestart(copy),
					probeWritable: () => null,
				}),
			);
			expect(errors).toEqual([]);
			expect(code).toBe(0);
			for (const name of ["bound", "boundctl", "boundless"]) {
				expect(read(join(serviceBin, `${name}.exe`))).toBe(`new-${name}`);
				expect(read(join(binDir, `${name}.exe`))).toBe(`old-${name}`);
			}
		} finally {
			unlinkSync(alias);
		}
	});

	it("renames a locked canonical boundless and its locked .prev aside during rollout (#808)", async () => {
		const copy = setupServiceCopy();
		const live = join(dataDir, "bin", "boundless.exe");
		const prev = `${live}.prev`;
		writeFileSync(prev, "older-boundless");
		const locked = new Set([live, prev]);
		const renames: [string, string][] = [];
		const win32Fs: Win32FsOps = {
			rmSync: (path, options) => {
				if (locked.has(path)) throw Object.assign(new Error(`EPERM: ${path}`), { code: "EPERM" });
				rmSync(path, options);
			},
			renameSync: (from, to) => {
				if (locked.has(to)) throw Object.assign(new Error(`EPERM: ${to}`), { code: "EPERM" });
				renameSync(from, to);
				if (locked.delete(from)) locked.add(to);
				renames.push([from, to]);
			},
			existsSync,
			readdirSync: (dir) => readdirSync(dir),
			now: () => 77,
		};
		const outcomeFile = join(root, "outcome.json");
		const code = await runServiceUpgrade(
			{ ...args(), outcomeFile },
			winDeps({
				execPath: copy,
				restart: copyRestart(copy),
				runPreflight: async () => ({ code: 0, stdout: "", stderr: "" }),
				win32Fs,
			}),
		);
		expect(errors).toEqual([]);
		expect(code).toBe(0);
		expect(renames).toContainEqual([prev, `${prev}.77.old`]);
		expect(renames).toContainEqual([live, prev]);
		expect(renames).toContainEqual([`${live}.next`, live]);
		expect(read(live)).toBe("new-boundless");
		expect(read(prev)).toBe("old-boundless");
		expect(read(`${prev}.77.old`)).toBe("older-boundless");
		expect(JSON.parse(read(outcomeFile)).replaced).toContain(live);
	});
});

describe("runServiceUpgrade writability probe off Windows", () => {
	it("fails before any download without Windows-specific advice", async () => {
		const code = await runServiceUpgrade(
			args(),
			deps({ probeWritable: () => "creating a file there failed: EACCES" }),
		);
		expect(code).toBe(1);
		expect(fetched).toEqual([]);
		const message = errors.join("\n");
		expect(message).toContain(`${binDir} is not writable`);
		expect(message).not.toContain("NT SERVICE");
		expect(read(execPath)).toBe("old-bound");
	});

	it("the default probe passes on a writable directory and leaves no file behind", async () => {
		expect(probeWritableDir(binDir)).toBeNull();
		expect(readdirSync(binDir).filter((f) => f.includes("probe"))).toEqual([]);
		expect(probeWritableDir(join(root, "missing-dir"))).toContain("creating a file there failed");
	});
});

describe("runServiceUpgrade free-space check (#753)", () => {
	it("cleans scratch and halts before staging when the volume cannot hold the new binaries and .prev copies", async () => {
		const probed: string[] = [];
		// new-bound (9 bytes staged) + old-bound (9 bytes copied to .prev) = 18.
		const code = await runServiceUpgrade(
			args(),
			deps({
				freeSpace: (dir) => {
					probed.push(dir);
					return 17;
				},
			}),
		);
		expect(code).toBe(1);
		expect(probed).toEqual([binDir]);
		const message = errors.join("\n");
		expect(message).toContain("not enough free space");
		expect(message).toContain(binDir);
		expect(message).toContain("18 bytes");
		expect(message).toContain("17 bytes");
		expect(stagedFiles()).toEqual([]);
		expect(readdirSync(binDir)).toEqual(["bound"]);
		expect(readdirSync(root).some((name) => name.startsWith("bound-upgrade-download-"))).toBe(
			false,
		);
		expect(read(execPath)).toBe("old-bound");
		expect(preflightCalls).toEqual([]);
		expect(restarts).toBe(0);
	});

	it("passes when the space exactly covers the requirement and cleans scratch before preflight", async () => {
		const runPreflight: ServiceUpgradeDeps["runPreflight"] = async (argv, cwd) => {
			expect(readdirSync(root).some((name) => name.startsWith("bound-upgrade-download-"))).toBe(
				false,
			);
			return inProcessPreflight(argv, cwd);
		};
		expect(await runServiceUpgrade(args(), deps({ freeSpace: () => 18, runPreflight }))).toBe(0);
		expect(read(execPath)).toBe("new-bound");
	});

	it("credits a leftover .next the staging replaces", async () => {
		// stale-next (10 bytes) covers new-bound (9); only the 9-byte .prev copy is new.
		writeFileSync(`${execPath}.next`, "stale-next");
		expect(await runServiceUpgrade(args(), deps({ freeSpace: () => 8 }))).toBe(1);
		expect(errors.join("\n")).toContain("needs 9 bytes");
		errors.length = 0;
		expect(await runServiceUpgrade(args(), deps({ freeSpace: () => 9 }))).toBe(0);
		expect(read(execPath)).toBe("new-bound");
	});

	it("counts only the staged binaries on Windows, where .prev is a rename", async () => {
		execPath = join(binDir, "bound.exe");
		writeFileSync(execPath, "old-bound");
		rmSync(join(binDir, "bound"));
		writeSupervisorState(stateFile, state());
		assets = new Map();
		publish("bound-windows-x64.exe", "new-bound");
		const winDeps = (freeSpace: number) =>
			deps({
				platform: "win32",
				arch: "x64",
				execPath,
				main: "B:/~BUN/root/bound.exe",
				freeSpace: () => freeSpace,
			});
		expect(await runServiceUpgrade(args(), winDeps(8))).toBe(1);
		const message = errors.join("\n");
		expect(message).toContain("9 bytes");
		expect(message).toContain("8 bytes");
		expect(read(execPath)).toBe("old-bound");
		errors.length = 0;
		expect(await runServiceUpgrade(args(), winDeps(9))).toBe(0);
		expect(read(execPath)).toBe("new-bound");
	});

	it("records both numbers in the rollout outcome file", async () => {
		const outcomeFile = join(root, "outcome.json");
		const code = await runServiceUpgrade({ ...args(), outcomeFile }, deps({ freeSpace: () => 17 }));
		expect(code).toBe(1);
		const outcome = JSON.parse(read(outcomeFile)) as { ok: boolean; error: string };
		expect(outcome.ok).toBe(false);
		expect(outcome.error).toContain("18 bytes");
		expect(outcome.error).toContain("17 bytes");
	});

	it("stages without the check when the free space cannot be read", async () => {
		expect(await runServiceUpgrade(args(), deps({ freeSpace: () => null }))).toBe(0);
		expect(logs.join("\n")).toContain("could not read the free space");
	});

	it("the default probe reads a real volume and returns null for a missing path", () => {
		expect(probeFreeSpace(binDir)).toBeGreaterThan(0);
		expect(probeFreeSpace(join(root, "missing-dir"))).toBeNull();
	});
});

describe("preflight database copy free-space check (#1081)", () => {
	/** A live WAL database with rows only in the WAL (no checkpoint yet). */
	function liveWalDb(): { db: Database; bytes: number } {
		const db = new Database(join(dataDir, "bound.db"));
		db.run("PRAGMA journal_mode = WAL");
		db.run("PRAGMA wal_autocheckpoint = 0");
		db.run("CREATE TABLE blob (v BLOB)");
		for (let i = 0; i < 50; i += 1) db.run("INSERT INTO blob VALUES (zeroblob(4000))");
		const pages = (db.query("PRAGMA page_count").get() as { page_count: number }).page_count;
		const size = (db.query("PRAGMA page_size").get() as { page_size: number }).page_size;
		return { db, bytes: pages * size };
	}

	function scratchRoot(): string {
		const dir = join(root, "scratch");
		mkdirSync(dir, { recursive: true });
		return dir;
	}

	const paths = (): ServicePaths =>
		({ configDir, dataDir, envFile: join(dataDir, "service.env") }) as ServicePaths;

	it("refuses before the copy when the scratch volume is short, naming the bytes to free", async () => {
		const { db, bytes } = liveWalDb();
		// Pages that exist only in the WAL still count: the main file holds far fewer.
		expect(statSync(join(dataDir, "bound.db")).size).toBeLessThan(bytes);
		const scratch = scratchRoot();
		const probed: string[] = [];
		try {
			const result = await preflight(
				{
					runPreflight: inProcessPreflight,
					scratchRoot: scratch,
					freeSpace: (dir) => {
						probed.push(dir);
						return bytes;
					},
					sameVolume: () => false,
				},
				paths(),
				"staged-bound",
			);
			expect(result.ok).toBe(false);
			const message = result.ok ? "" : result.error;
			expect(message).toContain("not enough free space");
			expect(message).toContain(`${bytes} bytes are available`);
			const needed = Number(/needs (\d+) bytes/.exec(message)?.[1]);
			expect(needed).toBeGreaterThan(bytes);
			expect(message).toContain(`Free at least ${needed - bytes} bytes`);
		} finally {
			db.close();
		}
		expect(probed).toEqual([scratch]);
		expect(preflightCalls).toEqual([]);
		expect(readdirSync(scratch)).toEqual([]);
	});

	it("copies and preflights when the space covers the copy and headroom", async () => {
		const { db, bytes } = liveWalDb();
		const scratch = scratchRoot();
		try {
			const result = await preflight(
				{
					runPreflight: inProcessPreflight,
					scratchRoot: scratch,
					freeSpace: () => bytes * 2,
					sameVolume: () => false,
				},
				paths(),
				"staged-bound",
			);
			expect(result).toEqual({ ok: true, value: undefined });
		} finally {
			db.close();
		}
		expect(preflightCalls).toHaveLength(1);
		expect(readdirSync(scratch)).toEqual([]);
	});

	it("keeps a margin for the running daemon when the scratch and data volumes are the same", async () => {
		const { db, bytes } = liveWalDb();
		const scratch = scratchRoot();
		const run = (sameVolume: boolean) =>
			preflight(
				{
					runPreflight: inProcessPreflight,
					scratchRoot: scratch,
					freeSpace: () => bytes * 2,
					sameVolume: () => sameVolume,
				},
				paths(),
				"staged-bound",
			);
		try {
			expect((await run(false)).ok).toBe(true);
			const shared = await run(true);
			expect(shared.ok).toBe(false);
			expect(shared.ok ? "" : shared.error).toContain("for the running daemon");
		} finally {
			db.close();
		}
		expect(readdirSync(scratch)).toEqual([]);
	});

	it("copies as before when the free space cannot be read", async () => {
		const { db } = liveWalDb();
		const scratch = scratchRoot();
		try {
			const result = await preflight(
				{ runPreflight: inProcessPreflight, scratchRoot: scratch, freeSpace: () => null },
				paths(),
				"staged-bound",
			);
			expect(result.ok).toBe(true);
		} finally {
			db.close();
		}
		expect(preflightCalls).toHaveLength(1);
	});

	it("leaves no scratch files behind when the copy fails", async () => {
		writeFileSync(join(dataDir, "bound.db"), "this is not a sqlite database".repeat(200));
		const scratch = scratchRoot();
		const result = await preflight(
			{ runPreflight: inProcessPreflight, scratchRoot: scratch, freeSpace: () => 1 << 30 },
			paths(),
			"staged-bound",
		);
		expect(result.ok).toBe(false);
		expect(result.ok ? "" : result.error).toContain("snapshotting");
		expect(preflightCalls).toEqual([]);
		expect(readdirSync(scratch)).toEqual([]);
	});

	it("runServiceUpgrade halts on a short scratch volume with the binaries unchanged", async () => {
		const { db, bytes } = liveWalDb();
		const probed: string[] = [];
		let code: number;
		try {
			code = await runServiceUpgrade(
				args(),
				deps({
					freeSpace: (dir) => {
						probed.push(dir);
						return dir === binDir ? 1 << 30 : bytes;
					},
				}),
			);
		} finally {
			db.close();
		}
		expect(code).toBe(1);
		expect(probed).toEqual([binDir, dataDir]);
		const message = errors.join("\n");
		expect(message).toContain("not enough free space");
		expect(message).toContain("unchanged");
		expect(stagedFiles()).toEqual([]);
		expect(read(execPath)).toBe("old-bound");
		expect(restarts).toBe(0);
		expect(readdirSync(dataDir).some((name) => name.startsWith(".bound-upgrade-preflight-"))).toBe(
			false,
		);
	});
});

describe("preflight scratch directory on the data volume (#1115)", () => {
	const SCRATCH_PREFIX = ".bound-upgrade-preflight-";
	const TMP_KEYS = ["TMPDIR", "TMP", "TEMP"] as const;
	let systemTmp: string;
	let savedTmp: Record<string, string | undefined>;

	beforeEach(() => {
		// A system temp dir separate from dataDir, standing in for another volume.
		systemTmp = join(root, "system-tmp");
		mkdirSync(systemTmp, { recursive: true });
		savedTmp = Object.fromEntries(TMP_KEYS.map((key) => [key, process.env[key]]));
		for (const key of TMP_KEYS) process.env[key] = systemTmp;
	});

	afterEach(() => {
		for (const key of TMP_KEYS) {
			const saved = savedTmp[key];
			if (saved === undefined) delete process.env[key];
			else process.env[key] = saved;
		}
	});

	const paths = (dir = dataDir): ServicePaths =>
		({ configDir, dataDir: dir, envFile: join(dir, "service.env") }) as ServicePaths;

	function liveDb(): Database {
		const db = new Database(join(dataDir, "bound.db"));
		db.run("PRAGMA journal_mode = WAL");
		db.run("CREATE TABLE blob (v BLOB)");
		for (let i = 0; i < 20; i += 1) db.run("INSERT INTO blob VALUES (zeroblob(4000))");
		return db;
	}

	const leftovers = (dir: string) =>
		readdirSync(dir)
			.filter((name) => name.includes("bound-upgrade-preflight-"))
			.sort();

	it("copies the live database into a scratch dir inside dataDir, not the system temp dir", async () => {
		expect(tmpdir()).toBe(systemTmp);
		const db = liveDb();
		let scratchDb = "";
		let copyExisted = false;
		const runPreflight = async (argv: string[], cwd: string) => {
			scratchDb = argv[argv.indexOf("--db-path") + 1] as string;
			copyExisted = existsSync(scratchDb);
			return inProcessPreflight(argv, cwd);
		};
		let result: Awaited<ReturnType<typeof preflight>>;
		try {
			result = await preflight({ runPreflight, freeSpace: () => null }, paths(), "staged-bound");
		} finally {
			db.close();
		}
		expect(result).toEqual({ ok: true, value: undefined });
		expect(copyExisted).toBe(true);
		expect(dirname(dirname(scratchDb))).toBe(dataDir);
		expect(basename(dirname(scratchDb)).startsWith(SCRATCH_PREFIX)).toBe(true);
		expect(leftovers(dataDir)).toEqual([]);
		expect(leftovers(systemTmp)).toEqual([]);
	});

	it("measures free space on dataDir's volume and keeps the daemon margin there", async () => {
		const db = liveDb();
		const probed: string[] = [];
		let result: Awaited<ReturnType<typeof preflight>>;
		try {
			result = await preflight(
				{
					runPreflight: inProcessPreflight,
					freeSpace: (dir) => {
						probed.push(dir);
						return 1024;
					},
				},
				paths(),
				"staged-bound",
			);
		} finally {
			db.close();
		}
		expect(probed).toEqual([dataDir]);
		expect(result.ok).toBe(false);
		const message = result.ok ? "" : result.error;
		expect(message).toContain(`the volume holding ${dataDir} `);
		expect(message).toContain("for the running daemon");
		expect(preflightCalls).toEqual([]);
		expect(leftovers(dataDir)).toEqual([]);
	});

	it("falls back to the system temp dir when dataDir does not exist yet", async () => {
		const missing = join(root, "not-yet");
		const result = await preflight(
			{ runPreflight: inProcessPreflight },
			paths(missing),
			"staged-bound",
		);
		expect(result).toEqual({ ok: true, value: undefined });
		const cwd = preflightCalls[0]?.cwd as string;
		expect(dirname(cwd)).toBe(systemTmp);
		expect(basename(cwd).startsWith(SCRATCH_PREFIX)).toBe(true);
		expect(existsSync(missing)).toBe(false);
		expect(leftovers(systemTmp)).toEqual([]);
	});

	it("sweeps scratch dirs a crashed preflight left, keeping live, fresh, and foreign entries", async () => {
		const deadPid = Bun.spawnSync([process.execPath, "-e", ""]).pid;
		const make = (name: string, owner: number | null): string => {
			const dir = join(dataDir, name);
			mkdirSync(dir);
			writeFileSync(join(dir, "bound.db"), "stale copy");
			if (owner !== null) writeFileSync(join(dir, "owner.pid"), `${owner}\n`);
			return dir;
		};
		make(`${SCRATCH_PREFIX}dead`, deadPid);
		const unowned = make(`${SCRATCH_PREFIX}unowned-old`, null);
		const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
		utimesSync(unowned, old, old);
		make(`${SCRATCH_PREFIX}live`, process.pid);
		make(`${SCRATCH_PREFIX}unowned-fresh`, null);
		mkdirSync(join(dataDir, "bound-upgrade-preflight-not-ours"));
		writeFileSync(join(dataDir, `${SCRATCH_PREFIX}file`), "not a directory");

		const result = await preflight({ runPreflight: inProcessPreflight }, paths(), "staged-bound");
		expect(result.ok).toBe(true);
		expect(leftovers(dataDir)).toEqual([
			`${SCRATCH_PREFIX}file`,
			`${SCRATCH_PREFIX}live`,
			`${SCRATCH_PREFIX}unowned-fresh`,
			"bound-upgrade-preflight-not-ours",
		]);
	});
});

describe("runServiceUpgrade leftover cleanup (#753)", () => {
	it("leaves exactly one .prev set and no .next files after a successful upgrade", async () => {
		writeFileSync(join(binDir, "boundctl"), "old-boundctl", { mode: 0o755 });
		writeFileSync(join(binDir, "boundless"), "old-boundless", { mode: 0o755 });
		for (const leftover of [
			"bound.prev.tmp",
			"bound.tmp",
			"bound.failed",
			"bound.prev.1700000000000.old",
			"boundless.failed.12.old",
			"boundctl.next",
		]) {
			writeFileSync(join(binDir, leftover), "stale");
		}
		writeFileSync(join(binDir, "notes.old"), "not ours");
		writeFileSync(join(binDir, "bound.config"), "not ours");
		const code = await runServiceUpgrade(args(), deps());
		expect(errors).toEqual([]);
		expect(code).toBe(0);
		expect(readdirSync(binDir).sort()).toEqual(
			[
				"bound",
				"bound.config",
				"bound.prev",
				"boundctl",
				"boundctl.prev",
				"boundless",
				"boundless.prev",
				"notes.old",
			].sort(),
		);
		for (const name of ["bound", "boundctl", "boundless"]) {
			expect(read(join(binDir, `${name}.prev`))).toBe(`old-${name}`);
		}
		// boundctl.next and bound.prev.tmp are reused by staging and the .prev copy.
		expect(logs.join("\n")).toContain("Removed 4 stale upgrade files");
	});

	it("removes a .prev that is not this run's rollback copy", async () => {
		// boundctl is no longer installed; its .prev is from an older upgrade.
		writeFileSync(join(binDir, "boundctl.prev"), "older-boundctl");
		expect(await runServiceUpgrade(args(), deps())).toBe(0);
		expect(readdirSync(binDir).sort()).toEqual(["bound", "bound.prev"]);
	});

	it("keeps every leftover when the upgrade rolls back", async () => {
		writeFileSync(join(binDir, "bound.failed"), "stale");
		const restart: ServiceUpgradeDeps["restart"] = async () => {
			restarts += 1;
			return restarts === 1 ? 1 : 0;
		};
		expect(await runServiceUpgrade(args(), deps({ restart }))).toBe(1);
		expect(existsSync(join(binDir, "bound.failed"))).toBe(true);
	});

	it("prunes Windows .exe leftovers and skips a file it cannot delete", () => {
		const dest = join(binDir, "bound.exe");
		for (const name of [
			"bound.exe",
			"bound.exe.prev",
			"bound.exe.next",
			"bound.exe.failed",
			"bound.exe.prev.42.old",
			"boundless.exe.prev",
			"bound.prev",
		]) {
			writeFileSync(join(binDir, name), "x");
		}
		const locked = join(binDir, "bound.exe.prev.42.old");
		const pruned = pruneUpgradeLeftovers(binDir, [dest], "win32", (path) => {
			if (path === locked) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
			rmSync(path, { force: true });
		});
		expect(pruned.bytes).toBe(3);
		expect(readdirSync(binDir).sort()).toEqual(
			["bound", "bound.exe", "bound.exe.prev", "bound.exe.prev.42.old", "bound.prev"].sort(),
		);
	});
});

describe("runServiceUpgrade --local", () => {
	let distDir: string;

	/** Writes `local-<name>` into dist/ under each given file name. */
	function build(names: readonly string[]): void {
		distDir = join(root, "dist");
		mkdirSync(distDir, { recursive: true });
		for (const name of names) {
			writeFileSync(join(distDir, name), `local-${name.replace(/(-[a-z0-9-]+)?(\.exe)?$/, "")}`, {
				mode: 0o755,
			});
		}
	}

	function installSiblings(exe = ""): void {
		writeFileSync(join(binDir, `boundctl${exe}`), "old-boundctl", { mode: 0o755 });
		writeFileSync(join(binDir, `boundless${exe}`), "old-boundless", { mode: 0o755 });
	}

	const crashOnFirstRestart: () => ServiceUpgradeDeps["restart"] = () => async () => {
		restarts += 1;
		if (restarts === 1) {
			alive.delete(OLD_CHILD);
			writeSupervisorState(
				stateFile,
				state({
					childPid: null,
					lastEvent: { ...state().lastEvent, kind: "crash", exitCode: 1 },
				}),
			);
			return 1;
		}
		return 0;
	};

	it("installs bound and its siblings from a dist/ directory without any network call", async () => {
		installSiblings();
		build(["bound", "boundctl", "boundless"]);
		const inodeBefore = statSync(execPath).ino;
		const runPreflight = async (argv: string[], cwd: string) => {
			expect(argv[0]).toBe(`${execPath}.next`);
			expect(read(argv[0] as string)).toBe("local-bound");
			return inProcessPreflight(argv, cwd);
		};
		const code = await runServiceUpgrade(args({ local: distDir }), deps({ runPreflight }));
		expect(errors).toEqual([]);
		expect(code).toBe(0);
		expect(fetched).toEqual([]);
		for (const name of ["bound", "boundctl", "boundless"]) {
			const path = join(binDir, name);
			expect(read(path)).toBe(`local-${name}`);
			expect(read(`${path}.prev`)).toBe(`old-${name}`);
			if (POSIX) expect(statSync(path).mode & 0o777).toBe(0o755);
			// The build output is copied, never moved.
			expect(read(join(distDir, name))).toBe(`local-${name}`);
		}
		if (POSIX) expect(statSync(execPath).ino).not.toBe(inodeBefore);
		expect(stagedFiles()).toEqual([]);
		expect(preflightCalls).toHaveLength(1);
		expect(restarts).toBe(1);
		const log = logs.join("\n");
		expect(log).toContain(`Upgrading to the local build in ${distDir}`);
		expect(log).not.toContain("SHA256SUMS");
		expect(log).toContain("complete.");
	});

	it("accepts a single bound binary and takes siblings from beside it", async () => {
		installSiblings();
		build(["bound", "boundctl", "boundless"]);
		const code = await runServiceUpgrade(args({ local: join(distDir, "bound") }), deps());
		expect(errors).toEqual([]);
		expect(code).toBe(0);
		for (const name of ["bound", "boundctl", "boundless"]) {
			expect(read(join(binDir, name))).toBe(`local-${name}`);
		}
	});

	it("leaves an installed sibling alone when a single binary has no counterpart beside it", async () => {
		installSiblings();
		distDir = join(root, "single");
		mkdirSync(distDir);
		const single = join(distDir, "bound-custom");
		writeFileSync(single, "local-bound", { mode: 0o755 });
		const outcomeFile = join(root, "outcome.json");
		const code = await runServiceUpgrade({ ...args({ local: single }), outcomeFile }, deps());
		expect(errors).toEqual([]);
		expect(code).toBe(0);
		expect(read(execPath)).toBe("local-bound");
		expect(read(join(binDir, "boundctl"))).toBe("old-boundctl");
		expect(existsSync(join(binDir, "boundctl.prev"))).toBe(false);
		expect(JSON.parse(read(outcomeFile))).toMatchObject({
			ok: true,
			replaced: [execPath],
			skipped: ["boundctl", "boundless"].map((name) => ({
				path: join(binDir, name),
				reason: `no ${name} build beside ${single}`,
			})),
		});
	});

	it("finds release-asset names in the directory", async () => {
		installSiblings();
		build([`bound-${TARGET}`, `boundctl-${TARGET}`, `boundless-${TARGET}`]);
		expect(await runServiceUpgrade(args({ local: distDir }), deps())).toBe(0);
		for (const name of ["bound", "boundctl", "boundless"]) {
			expect(read(join(binDir, name))).toBe(`local-${name}`);
		}
	});

	it("refuses a directory missing an installed sibling before staging anything", async () => {
		installSiblings();
		build(["bound", "boundctl"]);
		expect(await runServiceUpgrade(args({ local: distDir }), deps())).toBe(1);
		expect(errors.join("\n")).toContain(`${distDir} has no boundless`);
		expect(stagedFiles()).toEqual([]);
		expect(read(execPath)).toBe("old-bound");
		expect(preflightCalls).toEqual([]);
		expect(restarts).toBe(0);
	});

	it("refuses a missing path, a directory without bound, and the installed binaries themselves", async () => {
		expect(await runServiceUpgrade(args({ local: join(root, "nope") }), deps())).toBe(1);
		expect(errors.pop()).toContain(`${join(root, "nope")} does not exist`);

		build(["boundctl"]);
		expect(await runServiceUpgrade(args({ local: distDir }), deps())).toBe(1);
		expect(errors.pop()).toContain(`${distDir} has no bound`);

		expect(await runServiceUpgrade(args({ local: binDir }), deps())).toBe(1);
		expect(errors.pop()).toContain("is the installed binary");
		expect(await runServiceUpgrade(args({ local: execPath }), deps())).toBe(1);
		expect(errors.pop()).toContain("is the installed binary");

		expect(read(execPath)).toBe("old-bound");
		expect(stagedFiles()).toEqual([]);
		expect(fetched).toEqual([]);
		expect(restarts).toBe(0);
	});

	it("installs a local build on a host with no published release target", async () => {
		build(["bound"]);
		const code = await runServiceUpgrade(
			args({ local: distDir }),
			deps({ platform: "darwin", arch: "x64" }),
		);
		expect(errors).toEqual([]);
		expect(code).toBe(0);
		expect(read(execPath)).toBe("local-bound");
	});

	it("aborts before the swap when the local build fails preflight", async () => {
		build(["bound"]);
		breakModelBackends();
		expect(await runServiceUpgrade(args({ local: distDir }), deps())).toBe(1);
		expect(errors.join("\n")).toContain("preflight of the new binary exited 1");
		expect(stagedFiles()).toEqual([]);
		expect(read(execPath)).toBe("old-bound");
		expect(restarts).toBe(0);
	});

	it("rolls a POSIX local swap back when the new daemon crashes", async () => {
		installSiblings();
		build(["bound", "boundctl", "boundless"]);
		expect(
			await runServiceUpgrade(args({ local: distDir }), deps({ restart: crashOnFirstRestart() })),
		).toBe(1);
		for (const name of ["bound", "boundctl", "boundless"]) {
			const path = join(binDir, name);
			expect(read(path)).toBe(`old-${name}`);
			if (POSIX) expect(statSync(path).mode & 0o777).toBe(0o755);
		}
		expect(restarts).toBe(2);
		expect(errors.join("\n")).toContain(
			"Rolled back to the previous binaries and restarted the daemon.",
		);
	});

	describe("on Windows", () => {
		function setupWindows(): void {
			execPath = join(binDir, "bound.exe");
			writeFileSync(execPath, "old-bound");
			installSiblings(".exe");
			writeSupervisorState(stateFile, state());
			build(["bound.exe", "boundctl.exe", "boundless.exe"]);
		}
		const winDeps = (o: Partial<ServiceUpgradeDeps> = {}) =>
			deps({ platform: "win32", arch: "x64", execPath, main: "B:/~BUN/root/bound.exe", ...o });

		it("locates the .exe builds and swaps them in by renaming the live binaries aside", async () => {
			setupWindows();
			const code = await runServiceUpgrade(args({ local: distDir }), winDeps());
			expect(errors).toEqual([]);
			expect(code).toBe(0);
			expect(fetched).toEqual([]);
			for (const name of ["bound", "boundctl", "boundless"]) {
				const path = join(binDir, `${name}.exe`);
				expect(read(path)).toBe(`local-${name}`);
				expect(read(`${path}.prev`)).toBe(`old-${name}`);
			}
			expect(stagedFiles()).toEqual([]);
			expect(restarts).toBe(1);
		});

		it("accepts a single bound.exe and finds its .exe siblings", async () => {
			setupWindows();
			expect(await runServiceUpgrade(args({ local: join(distDir, "bound.exe") }), winDeps())).toBe(
				0,
			);
			for (const name of ["bound", "boundctl", "boundless"]) {
				expect(read(join(binDir, `${name}.exe`))).toBe(`local-${name}`);
			}
		});

		it("rolls the rename-aside local swap back when the new daemon crashes", async () => {
			setupWindows();
			expect(
				await runServiceUpgrade(
					args({ local: distDir }),
					winDeps({ restart: crashOnFirstRestart() }),
				),
			).toBe(1);
			for (const name of ["bound", "boundctl", "boundless"]) {
				expect(read(join(binDir, `${name}.exe`))).toBe(`old-${name}`);
			}
			expect(restarts).toBe(2);
			expect(errors.join("\n")).toContain(
				"Rolled back to the previous binaries and restarted the daemon.",
			);
		});
	});
});

describe("daemonStatusUrl", () => {
	it("prefers service.env, then the environment, then localhost:3001", () => {
		expect(daemonStatusUrl(new Map(), {})).toBe("http://localhost:3001/api/status");
		expect(daemonStatusUrl(new Map([["WEB_PORT", "4000"]]), { WEB_PORT: "5000" })).toBe(
			"http://localhost:4000/api/status",
		);
		expect(daemonStatusUrl(new Map(), { WEB_BIND_HOST: "0.0.0.0" })).toBe(
			"http://127.0.0.1:3001/api/status",
		);
		expect(daemonStatusUrl(new Map([["WEB_BIND_HOST", "::"]]), {})).toBe(
			"http://[::1]:3001/api/status",
		);
	});
});

describe("swap journal and interrupted-swap recovery (#617)", () => {
	const journal = () => swapJournalPath(binDir);
	const writeJournal = (dests: string[]) =>
		writeFileSync(
			journal(),
			JSON.stringify({ version: 1, platform: "darwin", dests, started_at: "2026-12-12T00:00:00Z" }),
		);

	it("is a no-op without a journal", () => {
		expect(reconcileInterruptedSwap(binDir, "darwin")).toEqual({ ok: true, value: [] });
	});

	it("restores every journaled slot from .prev and removes the journal", () => {
		const ctl = join(binDir, "boundctl");
		// Interrupted after bound was swapped but before boundctl.
		writeFileSync(execPath, "new-bound");
		writeFileSync(`${execPath}.prev`, "old-bound");
		writeFileSync(ctl, "old-boundctl");
		writeFileSync(`${ctl}.prev`, "old-boundctl");
		writeFileSync(`${ctl}.next`, "new-boundctl");
		writeJournal([execPath, ctl]);
		const result = reconcileInterruptedSwap(binDir, "darwin");
		expect(result).toEqual({ ok: true, value: [execPath, ctl] });
		expect(read(execPath)).toBe("old-bound");
		expect(read(ctl)).toBe("old-boundctl");
		expect(existsSync(`${ctl}.next`)).toBe(false);
		expect(existsSync(journal())).toBe(false);
	});

	it("reports an unreadable journal and leaves it for inspection", () => {
		writeFileSync(journal(), "{not json");
		const result = reconcileInterruptedSwap(binDir, "darwin");
		expect(!result.ok && result.error).toContain("is unreadable");
		expect(existsSync(journal())).toBe(true);
	});

	it("restores on Windows by renaming .prev back over a missing or new binary", () => {
		const dir = "C:\\bin";
		const a = join(dir, "bound.exe");
		const b = join(dir, "boundctl.exe");
		const files = new Map<string, string>([
			[`${a}.prev`, "old-a"],
			[a, "new-a"],
			// b was mid-swap: renamed to .prev, new one not yet in place.
			[`${b}.prev`, "old-b"],
			[`${b}.next`, "new-b"],
		]);
		const ops: Win32FsOps = {
			rmSync: (path) => void files.delete(path),
			renameSync: (from, to) => {
				const v = files.get(from);
				if (v === undefined) throw new Error(`ENOENT: ${from}`);
				files.delete(from);
				files.set(to, v);
			},
			existsSync: (path) => files.has(path),
			readdirSync: () => [],
			now: () => 1,
		};
		// The journal itself lives on the real filesystem.
		const realDir = join(root, "winbin");
		mkdirSync(realDir);
		writeFileSync(
			swapJournalPath(realDir),
			JSON.stringify({ version: 1, platform: "win32", dests: [a, b], started_at: "x" }),
		);
		const result = reconcileInterruptedSwap(realDir, "win32", ops);
		expect(result).toEqual({ ok: true, value: [a, b] });
		expect(files.get(a)).toBe("old-a");
		expect(files.get(b)).toBe("old-b");
		expect(files.has(`${b}.next`)).toBe(false);
		expect(existsSync(swapJournalPath(realDir))).toBe(false);
	});

	it("recovers an interrupted swap before the next upgrade starts", async () => {
		writeFileSync(execPath, "half-new-bound");
		writeFileSync(`${execPath}.prev`, "old-bound");
		writeJournal([execPath]);
		const seen: string[] = [];
		const code = await runServiceUpgrade(
			args(),
			deps({
				runPreflight: async (argv, cwd) => {
					seen.push(read(execPath));
					return inProcessPreflight(argv, cwd);
				},
			}),
		);
		expect(code).toBe(0);
		expect(logs.join("\n")).toContain(`Recovered an interrupted upgrade: restored ${execPath}`);
		expect(seen).toEqual(["old-bound"]);
		expect(read(`${execPath}.prev`)).toBe("old-bound");
		expect(read(execPath)).toBe("new-bound");
		expect(existsSync(journal())).toBe(false);
	});

	it("refuses to upgrade over a journal it cannot reconcile", async () => {
		writeFileSync(journal(), "garbage");
		expect(await runServiceUpgrade(args(), deps())).toBe(1);
		expect(errors.join("\n")).toContain("is unreadable");
		expect(read(execPath)).toBe("old-bound");
		expect(preflightCalls).toEqual([]);
	});

	it("writes the journal before the first rename and removes it after a clean swap", async () => {
		let journalDuringRestart: boolean | null = null;
		const restart = respawningRestart();
		const code = await runServiceUpgrade(
			args(),
			deps({
				restart: async (p, t) => {
					journalDuringRestart = existsSync(journal());
					return restart(p, t);
				},
			}),
		);
		expect(code).toBe(0);
		expect(journalDuringRestart).toBe(false);
		expect(existsSync(journal())).toBe(false);
	});
});

describe("rollback recovery when the supervisor is gone (#617)", () => {
	/** First restart: the new daemon crashes and the supervisor gives up. Second: the restart fails. */
	function stormThenFail(kind: "restart-storm" | "stop" = "restart-storm") {
		return (async () => {
			restarts += 1;
			if (restarts === 1) {
				alive.delete(OLD_CHILD);
				alive.delete(SUPERVISOR);
				writeSupervisorState(
					stateFile,
					state({ childPid: null, lastEvent: { ...state().lastEvent, kind, exitCode: 75 } }),
				);
			}
			return 1;
		}) satisfies ServiceUpgradeDeps["restart"];
	}

	it("starts the service through the service manager and verifies the daemon came back", async () => {
		const started: string[] = [];
		const code = await runServiceUpgrade(
			args(),
			deps({
				restart: stormThenFail(),
				startService: async (paths) => {
					started.push(paths.execPath);
					alive.add(SUPERVISOR);
					alive.add(NEW_CHILD);
					writeSupervisorState(stateFile, state({ childPid: NEW_CHILD }));
					return { ok: true, value: undefined };
				},
			}),
		);
		expect(code).toBe(1);
		expect(read(execPath)).toBe("old-bound");
		expect(started).toEqual([execPath]);
		const message = errors.join("\n");
		expect(message).toContain("is not running");
		expect(message).toContain("starting the service through the service manager");
		expect(message).toContain(`daemon pid ${NEW_CHILD} is running`);
	});

	it("also recovers a live supervisor that recorded a stop", async () => {
		let calls = 0;
		const restart: ServiceUpgradeDeps["restart"] = async () => {
			restarts += 1;
			if (restarts === 1) {
				writeSupervisorState(
					stateFile,
					state({ childPid: null, lastEvent: { ...state().lastEvent, kind: "stop", exitCode: 0 } }),
				);
			}
			return 1;
		};
		const code = await runServiceUpgrade(
			args(),
			deps({
				restart,
				startService: async () => {
					calls++;
					writeSupervisorState(stateFile, state({ childPid: OLD_CHILD }));
					return { ok: true, value: undefined };
				},
			}),
		);
		expect(code).toBe(1);
		expect(calls).toBe(1);
		expect(errors.join("\n")).toContain('the supervisor reported "stop"');
	});

	it("reports a failed service-manager start clearly", async () => {
		const code = await runServiceUpgrade(
			args(),
			deps({
				restart: stormThenFail(),
				startService: async () => ({ ok: false, error: "launchd start failed: exited 5" }),
			}),
		);
		expect(code).toBe(1);
		const message = errors.join("\n");
		expect(message).toContain(
			"rollback recovery failed: starting the service failed: launchd start failed",
		);
		expect(message).toContain("run `bound service start`");
	});

	it("fails the recovery when no supervised daemon comes up after the start", async () => {
		const code = await runServiceUpgrade(
			args(),
			deps({
				restart: stormThenFail(),
				startService: async () => ({ ok: true, value: undefined }),
			}),
		);
		expect(code).toBe(1);
		expect(errors.join("\n")).toContain("no supervised daemon came up within 1000ms");
	});

	it("leaves a live supervisor to respawn the daemon without calling the service manager", async () => {
		let calls = 0;
		const restart: ServiceUpgradeDeps["restart"] = async () => {
			restarts += 1;
			return 1;
		};
		const code = await runServiceUpgrade(
			args(),
			deps({
				restart,
				startService: async () => {
					calls++;
					return { ok: true, value: undefined };
				},
			}),
		);
		expect(code).toBe(1);
		expect(calls).toBe(0);
		expect(errors.join("\n")).toContain("the supervisor is still running");
	});
});

describe("preflight read-only fast path (#1116)", () => {
	const liveDbPath = () => join(dataDir, "bound.db");
	const paths = (): ServicePaths =>
		({ configDir, dataDir, envFile: join(dataDir, "service.env") }) as ServicePaths;

	/** A live database migrated by this build, as `bound start` leaves it. */
	async function migratedLiveDb(): Promise<void> {
		expect(await runServicePreflight({ configDir, dbPath: liveDbPath() }, { io })).toBe(0);
		logs.length = 0;
	}

	const tightSpace = () => 1024;

	it("passes without copying the database, even when the volume cannot hold a copy", async () => {
		await migratedLiveDb();
		const before = statSync(liveDbPath()).mtimeMs;
		const result = await preflight(
			{ runPreflight: inProcessPreflight, freeSpace: tightSpace, sameVolume: () => true },
			paths(),
			"staged-bound",
		);
		expect(result).toEqual({ ok: true, value: undefined });
		expect(fastCalls).toHaveLength(1);
		expect(fastCalls[0]?.argv).toContain(liveDbPath());
		expect(preflightCalls).toEqual([]);
		expect(statSync(liveDbPath()).mtimeMs).toBe(before);
		expect(readdirSync(dataDir).some((name) => name.startsWith(".bound-upgrade-preflight-"))).toBe(
			false,
		);
	});

	it("runServiceUpgrade swaps on the fast path with a tight data volume", async () => {
		await migratedLiveDb();
		const code = await runServiceUpgrade(
			args(),
			deps({ freeSpace: (dir) => (dir === binDir ? 1 << 30 : 1024) }),
		);
		expect(errors).toEqual([]);
		expect(code).toBe(0);
		expect(preflightCalls).toEqual([]);
		expect(read(execPath)).toBe("new-bound");
	});

	for (const [name, mutate] of [
		[
			"a mismatched fingerprint",
			(db: Database) =>
				db.run("UPDATE host_meta SET value = 'old' WHERE key = 'schema_migration_fingerprint'"),
		],
		[
			"a missing fingerprint",
			(db: Database) => db.run("DELETE FROM host_meta WHERE key = 'schema_migration_fingerprint'"),
		],
		[
			"a legacy relay_outbox table",
			(db: Database) =>
				db.run(
					"CREATE TABLE relay_outbox (id TEXT PRIMARY KEY, target_site_id TEXT, kind TEXT, payload TEXT, created_at TEXT, expires_at TEXT, delivered INTEGER)",
				),
		],
		[
			"a dropped digest-bucket index",
			(db: Database) => db.run("DROP INDEX idx_turns_digest_bucket"),
		],
		[
			"a digest-bucket index missing its covering columns",
			(db: Database) => {
				const row = db
					.query<{ sql: string }, []>(
						"SELECT sql FROM sqlite_master WHERE name = 'idx_turns_digest_bucket'",
					)
					.get();
				db.run("DROP INDEX idx_turns_digest_bucket");
				db.run((row?.sql ?? "").replace(", modified_at)", ")"));
			},
		],
		["a dropped tbd_inv trigger", (db: Database) => db.run("DROP TRIGGER tbd_inv_tasks_delete")],
		["a dropped rsh_inv trigger", (db: Database) => db.run("DROP TRIGGER rsh_inv_threads_update")],
		["a dropped rhe_inv trigger", (db: Database) => db.run("DROP TRIGGER rhe_inv_messages_delete")],
	] as const) {
		it(`falls back to the checked copy on ${name}`, async () => {
			await migratedLiveDb();
			const db = new Database(liveDbPath());
			mutate(db);
			db.close();

			const direct = await runServicePreflight(
				{ configDir, dbPath: liveDbPath(), readOnlyLive: true },
				{ io },
			);
			expect(direct).toBe(2);
			expect(logs.join("\n")).toContain("Full snapshot preflight required");

			const tight = await preflight(
				{ runPreflight: inProcessPreflight, freeSpace: tightSpace, sameVolume: () => false },
				paths(),
				"staged-bound",
			);
			expect(tight.ok).toBe(false);
			expect(tight.ok ? "" : tight.error).toContain("not enough free space");
			expect(preflightCalls).toEqual([]);

			const roomy = await preflight(
				{ runPreflight: inProcessPreflight, freeSpace: () => 1 << 30, sameVolume: () => false },
				paths(),
				"staged-bound",
			);
			expect(roomy).toEqual({ ok: true, value: undefined });
			expect(preflightCalls).toHaveLength(1);
			expect(preflightCalls[0]?.argv).not.toContain(liveDbPath());
		});
	}

	it("reports auto_vacuum = 0 and a missing database as needing the full preflight", async () => {
		const plain = new Database(liveDbPath());
		plain.run("CREATE TABLE marker (v TEXT)");
		plain.close();
		expect(
			await runServicePreflight({ configDir, dbPath: liveDbPath(), readOnlyLive: true }, { io }),
		).toBe(2);
		expect(logs.join("\n")).toContain("auto_vacuum is 0");
		const missing = join(root, "missing.db");
		expect(
			await runServicePreflight({ configDir, dbPath: missing, readOnlyLive: true }, { io }),
		).toBe(2);
		expect(existsSync(missing)).toBe(false);
	});

	it("aborts on a config failure without copying the database", async () => {
		await migratedLiveDb();
		breakModelBackends();
		const result = await preflight(
			{ runPreflight: inProcessPreflight, freeSpace: () => 1 << 30 },
			paths(),
			"staged-bound",
		);
		expect(result.ok).toBe(false);
		expect(result.ok ? "" : result.error).toContain("preflight of the new binary exited 1");
		expect(fastCalls).toHaveLength(1);
		expect(preflightCalls).toEqual([]);
	});

	it("aborts on a malformed service.env in the fast path", async () => {
		await migratedLiveDb();
		writeFileSync(join(dataDir, "service.env"), "BAD_LINE\n", { mode: 0o600 });
		expect(
			await runServicePreflight({ configDir, dbPath: liveDbPath(), readOnlyLive: true }, { io }),
		).toBe(1);
		expect(errors.pop()).toContain("expected KEY=VALUE");
	});

	it("falls back to the copy when an older binary rejects --read-only-live", async () => {
		await migratedLiveDb();
		const seen: string[][] = [];
		const olderBinary: ServiceUpgradeDeps["runPreflight"] = async (argv, cwd) => {
			seen.push(argv);
			if (argv.includes("--read-only-live")) {
				return { code: 1, stdout: "", stderr: "No flag registered for --read-only-live" };
			}
			return inProcessPreflight(argv, cwd);
		};
		const result = await preflight(
			{ runPreflight: olderBinary, freeSpace: () => 1 << 30, sameVolume: () => false },
			paths(),
			"staged-bound",
		);
		expect(result).toEqual({ ok: true, value: undefined });
		expect(seen).toHaveLength(2);
		expect(preflightCalls).toHaveLength(1);

		const tight = await preflight(
			{ runPreflight: olderBinary, freeSpace: tightSpace, sameVolume: () => false },
			paths(),
			"staged-bound",
		);
		expect(tight.ok ? "" : tight.error).toContain("not enough free space");
	});
});
