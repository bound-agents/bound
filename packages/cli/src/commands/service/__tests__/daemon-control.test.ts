import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentTools } from "@bound/agent";
import type { Result } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	createDaemonControl,
	type DaemonControlDeps,
	type DaemonControlOptions,
	daemonRolloverLogPath,
	daemonRolloverOutcomePath,
	evaluateServiceEnvCheck,
	isNativeExecutableHeader,
	readOutcomeJson,
	readServiceEnvCheck,
	serviceEnvCheckPath,
} from "../daemon-control";
import { writeServiceEnvFile } from "../env-file";
import { createLaunchdManager, renderLaunchdPlist } from "../launchd";
import {
	type BinaryVersion,
	resolveServicePaths,
	type ServicePaths,
	supervisorReexecFile,
} from "../paths";
import { daemonRolloverHandoffPath, type RolloverHandoff } from "../rollover-notice";
import type { SupervisorState } from "../supervisor-state";
import { createSystemdManager, renderSystemdUnit } from "../systemd";
import { mockRunner } from "./mock-runner";

const ELF = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
const DAEMON_PID = 4242;
const SUPERVISOR_PID = 4141;
const COMPILED_MAIN = "/$bunfs/root/bound";

interface Harness {
	deps: Partial<DaemonControlDeps>;
	signals: number[];
	restartFiles: Array<[string, number]>;
	launches: Array<{ execPath: string; argv: string[]; logFile: string }>;
	preflights: string[];
	probes: string[][];
	handoffs: Array<{ path: string; handoff: RolloverHandoff }>;
	removedHandoffs: string[];
	flush: () => void;
}

function harness(
	state: SupervisorState | null,
	overrides: Partial<DaemonControlDeps> = {},
): Harness {
	const h: Harness = {
		deps: {},
		signals: [],
		restartFiles: [],
		launches: [],
		preflights: [],
		probes: [],
		handoffs: [],
		removedHandoffs: [],
		flush: () => {},
	};
	const deferred: Array<() => void> = [];
	h.flush = () => {
		for (const fn of deferred.splice(0)) fn();
	};
	h.deps = {
		readState: () => state,
		isAlive: (pid) => pid === SUPERVISOR_PID || pid === DAEMON_PID,
		signalRestart: (pid) => h.signals.push(pid),
		writeRestartFile: (path, pid) => h.restartFiles.push([path, pid]),
		run: async (argv) => {
			h.probes.push(argv);
			return { code: 0, stdout: "bound 0.0.300 (abc1234, built now)\n", stderr: "" };
		},
		preflight: async (_paths: ServicePaths, binary: string): Promise<Result<void, string>> => {
			h.preflights.push(binary);
			return { ok: true, value: undefined };
		},
		launch: (execPath, argv, logFile) => h.launches.push({ execPath, argv, logFile }),
		readOutcome: () => null,
		removeOutcome: () => {},
		writeHandoff: (path, handoff) => h.handoffs.push({ path, handoff }),
		removeHandoff: (path) => h.removedHandoffs.push(path),
		buildInfo: () => ({ version: "0.0.299", commitHash: "old1234" }),
		now: () => new Date("2026-12-10T08:00:00.000Z"),
		newId: () => "handoff-1",
		defer: (fn) => deferred.push(fn),
		...overrides,
	};
	return h;
}

describe("daemon control (#532)", () => {
	let root: string;
	let configDir: string;
	let dataDir: string;
	let installed: string;
	let dist: string;
	let options: DaemonControlOptions;
	let state: SupervisorState;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "bound-daemon-control-"));
		configDir = join(root, "config");
		dataDir = join(root, "data");
		mkdirSync(configDir, { recursive: true });
		mkdirSync(dataDir, { recursive: true });
		const binDir = join(root, "bin");
		mkdirSync(binDir);
		installed = join(binDir, "bound");
		writeFileSync(installed, ELF);
		dist = join(root, "repo", "dist");
		mkdirSync(dist, { recursive: true });
		writeFileSync(join(dist, "bound"), ELF);
		options = {
			configDir,
			execPath: installed,
			main: COMPILED_MAIN,
			env: { BOUND_SUPERVISED: "1" },
			platform: "linux",
			arch: "x64",
			pid: DAEMON_PID,
		};
		state = {
			supervisorPid: SUPERVISOR_PID,
			childPid: DAEMON_PID,
			binary: installed,
			commit: "abc",
			startedAt: new Date().toISOString(),
			restartCount: 0,
			lastEvent: { kind: "start", at: new Date().toISOString(), exitCode: null, signal: null },
		};
	});

	afterEach(() => {
		cleanupTmpDirSync(root);
	});

	describe("supervision guardrail", () => {
		it("refuses restart and rollover without BOUND_SUPERVISED", async () => {
			const h = harness(state);
			const control = createDaemonControl({ ...options, env: {} }, h.deps);
			const restart = await control.restart();
			expect(restart).toMatchObject({ ok: false, kind: "refused" });
			expect(!restart.ok && restart.error).toContain("bound supervise");
			const rollover = await control.rollover(dist);
			expect(rollover).toMatchObject({ ok: false, kind: "refused" });
			h.flush();
			expect(h.signals).toEqual([]);
			expect(h.launches).toEqual([]);
			expect(control.status()).toMatchObject({ supervised: false, pid: DAEMON_PID });
		});

		it("refuses when supervisor.json is missing", async () => {
			const h = harness(null);
			const result = await createDaemonControl(options, h.deps).restart();
			expect(!result.ok && result.error).toContain("no supervisor state");
		});

		it("refuses when supervisor.json names another daemon", async () => {
			const h = harness({ ...state, childPid: 999 });
			const result = await createDaemonControl(options, h.deps).restart();
			expect(!result.ok && result.error).toContain("pid 999");
		});

		it("refuses when the supervisor process is gone", async () => {
			const h = harness(state, { isAlive: (pid) => pid === DAEMON_PID });
			const result = await createDaemonControl(options, h.deps).restart();
			expect(!result.ok && result.error).toContain("supervisor");
			expect(h.signals).toEqual([]);
		});
	});

	describe("restart", () => {
		it("signals SIGUSR2 to itself after the reply, once", async () => {
			const h = harness(state);
			const control = createDaemonControl(options, h.deps);
			const result = await control.restart();
			expect(result.ok).toBe(true);
			// Deferred: nothing sent until the caller's reply is out.
			expect(h.signals).toEqual([]);
			h.flush();
			expect(h.signals).toEqual([DAEMON_PID]);

			const again = await control.restart();
			expect(again).toMatchObject({ ok: false, kind: "refused" });
			expect(!again.ok && again.error).toContain("already in progress");
			expect(control.status().reason).toContain("already in progress");
		});

		it("writes the restart control file on Windows", async () => {
			const h = harness(state);
			const control = createDaemonControl({ ...options, platform: "win32" }, h.deps);
			expect((await control.restart()).ok).toBe(true);
			h.flush();
			expect(h.signals).toEqual([]);
			expect(h.restartFiles).toHaveLength(1);
			expect(h.restartFiles[0]?.[0]).toMatch(/daemon\.restart$/);
			expect(h.restartFiles[0]?.[1]).toBe(DAEMON_PID);
		});
	});

	describe("rollover validation", () => {
		it("refuses a daemon running from source", async () => {
			const h = harness(state);
			const control = createDaemonControl({ ...options, main: "/repo/bound.ts" }, h.deps);
			const result = await control.rollover(dist);
			expect(!result.ok && result.error).toContain("from source");
		});

		it("refuses when the supervisor runs another binary", async () => {
			const h = harness({ ...state, binary: "/elsewhere/bound" });
			const result = await createDaemonControl(options, h.deps).rollover(dist);
			expect(!result.ok && result.error).toContain("/elsewhere/bound");
		});

		it("rejects relative and missing paths", async () => {
			const h = harness(state);
			const control = createDaemonControl(options, h.deps);
			expect(await control.rollover("dist")).toMatchObject({ ok: false, kind: "invalid" });
			const missing = await control.rollover(join(root, "nope"));
			expect(!missing.ok && missing.error).toContain("does not exist");
		});

		it("rejects a directory with no bound binary", async () => {
			const empty = join(root, "empty");
			mkdirSync(empty);
			const h = harness(state);
			const result = await createDaemonControl(options, h.deps).rollover(empty);
			expect(!result.ok && result.error).toContain("has no bound");
		});

		it("rejects the installed binary itself", async () => {
			const h = harness(state);
			const result = await createDaemonControl(options, h.deps).rollover(installed);
			expect(!result.ok && result.error).toContain("is the installed binary");
		});

		it("rejects a script that is not a compiled executable", async () => {
			const script = join(root, "fake-bound");
			writeFileSync(script, "#!/bin/sh\necho bound 1.0.0\n");
			const h = harness(state);
			const result = await createDaemonControl(options, h.deps).rollover(script);
			expect(!result.ok && result.error).toContain("not a compiled executable");
			expect(h.probes).toEqual([]);
		});

		it("rejects an executable whose --version is not bound", async () => {
			const h = harness(state, {
				run: async () => ({ code: 0, stdout: "node v22\n", stderr: "" }),
			});
			const result = await createDaemonControl(options, h.deps).rollover(dist);
			expect(!result.ok && result.error).toContain("is not a bound binary");
			expect(h.launches).toEqual([]);
		});

		it("refuses a build that fails service preflight and leaves everything alone", async () => {
			const h = harness(state, {
				preflight: async () => ({ ok: false, error: "schema migration refused" }),
			});
			const control = createDaemonControl(options, h.deps);
			const result = await control.rollover(dist);
			expect(result).toMatchObject({ ok: false, kind: "refused" });
			expect(!result.ok && result.error).toContain("schema migration refused");
			expect(h.launches).toEqual([]);
			h.flush();
			expect(h.signals).toEqual([]);
			// A refused rollover does not block a later attempt.
			expect(control.status().reason).toBeNull();
		});
	});

	describe("rollover end to end (mocked supervisor)", () => {
		it("probes, preflights, then launches a detached local upgrade from the installed binary", async () => {
			const removed: string[] = [];
			const h = harness(state, { removeOutcome: (path) => removed.push(path) });
			const control = createDaemonControl(options, h.deps);
			expect(control.status()).toMatchObject({ supervised: true, reason: null });

			const result = await control.rollover(dist);
			expect(result.ok).toBe(true);
			expect(result.ok && result.message).toContain("bound 0.0.300");

			const binary = join(dist, "bound");
			expect(h.probes).toEqual([[binary, "--version"]]);
			expect(h.preflights).toEqual([binary]);
			// The harness declares `platform: "linux"`, so the control derives its
			// service paths in the posix flavor even on a Windows runner; expect
			// exactly what that flavor yields rather than the host-native temp paths.
			const paths = resolveServicePaths(configDir, installed, COMPILED_MAIN, options.platform);
			const outcome = daemonRolloverOutcomePath(paths.dataDir);
			expect(removed).toEqual([outcome]);
			expect(h.launches).toEqual([
				{
					execPath: installed,
					argv: [
						"service",
						"upgrade",
						"--config-dir",
						paths.configDir,
						"--local",
						dist,
						"--version",
						"0.0.300",
						"--outcome-file",
						outcome,
					],
					logFile: daemonRolloverLogPath(paths.dataDir),
				},
			]);
			// The upgrade process restarts the daemon itself; no direct signal.
			h.flush();
			expect(h.signals).toEqual([]);

			const second = await control.rollover(dist);
			expect(!second.ok && second.error).toContain("already in progress");
			expect(await control.restart()).toMatchObject({ ok: false, kind: "refused" });
		});

		it("accepts a single binary file and a release-asset name in a directory", async () => {
			const single = join(root, "single-bound");
			writeFileSync(single, ELF);
			const h1 = harness(state);
			expect((await createDaemonControl(options, h1.deps).rollover(single)).ok).toBe(true);
			expect(h1.preflights).toEqual([single]);

			const assetDir = join(root, "assets");
			mkdirSync(assetDir);
			writeFileSync(join(assetDir, "bound-linux-amd64"), ELF);
			const h2 = harness(state);
			expect((await createDaemonControl(options, h2.deps).rollover(assetDir)).ok).toBe(true);
			expect(h2.preflights).toEqual([join(assetDir, "bound-linux-amd64")]);
		});

		it("reports a launch failure without marking a rollover in progress", async () => {
			const h = harness(state, {
				launch: () => {
					throw new Error("EACCES");
				},
			});
			const control = createDaemonControl(options, h.deps);
			const result = await control.rollover(dist);
			expect(result).toMatchObject({ ok: false, kind: "failed" });
			expect(control.status().reason).toBeNull();
		});

		it("reserves the rollover slot before the first await (#617)", async () => {
			let release: () => void = () => {};
			const gate = new Promise<void>((r) => {
				release = r;
			});
			const h = harness(state, {
				run: async (argv) => {
					h.probes.push(argv);
					await gate;
					return { code: 0, stdout: "bound 0.0.300 (abc1234, built now)\n", stderr: "" };
				},
			});
			const control = createDaemonControl(options, h.deps);
			const first = control.rollover(dist);
			// While the first rollover waits on `--version`, a second one and a restart are refused.
			const second = await control.rollover(dist);
			expect(second).toMatchObject({ ok: false, kind: "refused" });
			expect(!second.ok && second.error).toContain("a rollover is already in progress");
			expect(await control.restart()).toMatchObject({ ok: false, kind: "refused" });
			expect(control.status().reason).toBe("a rollover is already in progress");
			release();
			expect((await first).ok).toBe(true);
			expect(h.launches).toHaveLength(1);
			expect(h.probes).toHaveLength(1);
			expect((await control.rollover(dist)).ok).toBe(false);
		});

		it("clears the reserved slot when preparation fails or throws", async () => {
			const h = harness(state, {
				preflight: async () => ({ ok: false, error: "schema mismatch" }),
			});
			const control = createDaemonControl(options, h.deps);
			expect(await control.rollover(dist)).toMatchObject({ ok: false, kind: "refused" });
			expect(control.status().reason).toBeNull();

			const bad = createDaemonControl(options, h.deps);
			expect(await bad.rollover("relative/path")).toMatchObject({ ok: false, kind: "invalid" });
			expect(bad.status().reason).toBeNull();

			const throwing = harness(state, {
				run: async () => {
					throw new Error("spawn exploded");
				},
			});
			const boom = createDaemonControl(options, throwing.deps);
			await expect(boom.rollover(dist)).rejects.toThrow("spawn exploded");
			expect(boom.status().reason).toBeNull();
		});

		it("surfaces the recorded outcome in status", () => {
			const outcome = {
				version: "0.0.300",
				ok: false,
				error: "the new daemon exited",
				finished_at: "2026-12-09T00:00:00.000Z",
			};
			const h = harness(state, { readOutcome: () => outcome });
			expect(createDaemonControl(options, h.deps).status().lastRollover).toEqual(outcome);
		});
	});

	describe("rollover caller handoff (#577)", () => {
		const caller = { threadId: "thread-1", userId: "user-1" };

		it("records the calling thread, user, and both commits before launching", async () => {
			const order: string[] = [];
			let launched = 0;
			const h = harness(state, {
				removeOutcome: () => order.push("removeOutcome"),
				launch: () => {
					launched++;
					order.push("launch");
				},
			});
			const baseWrite = h.deps.writeHandoff;
			h.deps.writeHandoff = (path, handoff) => {
				order.push("writeHandoff");
				baseWrite?.(path, handoff);
			};
			const onRolloverLaunched = () => order.push("onRolloverLaunched");
			const control = createDaemonControl({ ...options, onRolloverLaunched }, h.deps);
			const result = await control.rollover(dist, caller);
			expect(result.ok).toBe(true);
			expect(result.ok && result.message).toContain("wakes thread thread-1 once");
			expect(launched).toBe(1);
			expect(order).toEqual(["removeOutcome", "writeHandoff", "launch", "onRolloverLaunched"]);

			const paths = resolveServicePaths(configDir, installed, COMPILED_MAIN, options.platform);
			const handoffPath = daemonRolloverHandoffPath(paths.dataDir);
			expect(h.removedHandoffs).toEqual([handoffPath]);
			expect(h.handoffs).toEqual([
				{
					path: handoffPath,
					handoff: {
						id: "handoff-1",
						thread_id: "thread-1",
						user_id: "user-1",
						previous_version: "0.0.299",
						previous_commit: "old1234",
						target_version: "0.0.300",
						target_commit: "abc1234",
						started_at: "2026-12-10T08:00:00.000Z",
						handled_at: null,
						disposition: null,
						disposition_reason: null,
					},
				},
			]);
		});

		it("writes no handoff and skips the hook without a caller, clearing a stale one", async () => {
			let hooked = 0;
			const h = harness(state);
			const control = createDaemonControl(
				{ ...options, onRolloverLaunched: () => hooked++ },
				h.deps,
			);
			expect((await control.rollover(dist)).ok).toBe(true);
			expect(h.handoffs).toEqual([]);
			expect(h.removedHandoffs).toHaveLength(1);
			expect(hooked).toBe(0);
		});

		it("removes the handoff when the launch fails", async () => {
			let hooked = 0;
			const h = harness(state, {
				launch: () => {
					throw new Error("EACCES");
				},
			});
			const control = createDaemonControl(
				{ ...options, onRolloverLaunched: () => hooked++ },
				h.deps,
			);
			expect(await control.rollover(dist, caller)).toMatchObject({ ok: false, kind: "failed" });
			expect(h.handoffs).toHaveLength(1);
			expect(h.removedHandoffs).toHaveLength(2);
			expect(hooked).toBe(0);
		});

		it("records no handoff when validation refuses the rollover", async () => {
			const h = harness(state, {
				preflight: async () => ({ ok: false, error: "nope" }),
			});
			expect((await createDaemonControl(options, h.deps).rollover(dist, caller)).ok).toBe(false);
			expect(h.handoffs).toEqual([]);
			expect(h.removedHandoffs).toEqual([]);
		});

		it("leaves target_commit null when --version prints no commit", async () => {
			const h = harness(state, {
				run: async () => ({ code: 0, stdout: "bound 0.0.301\n", stderr: "" }),
			});
			expect((await createDaemonControl(options, h.deps).rollover(dist, caller)).ok).toBe(true);
			expect(h.handoffs[0]?.handoff).toMatchObject({
				target_version: "0.0.301",
				target_commit: null,
			});
		});
	});

	it("recognizes native executable headers", () => {
		expect(isNativeExecutableHeader(ELF)).toBe(true);
		expect(isNativeExecutableHeader(new Uint8Array([0xcf, 0xfa, 0xed, 0xfe]))).toBe(true);
		expect(isNativeExecutableHeader(new Uint8Array([0xca, 0xfe, 0xba, 0xbe]))).toBe(true);
		expect(isNativeExecutableHeader(new Uint8Array([0x4d, 0x5a, 0x90, 0]))).toBe(true);
		expect(isNativeExecutableHeader(new TextEncoder().encode("#!/b"))).toBe(false);
		expect(isNativeExecutableHeader(new Uint8Array([]))).toBe(false);
	});

	it("readOutcomeJson handles missing, malformed, and valid outcome files", () => {
		expect(readOutcomeJson(join(root, "does-not-exist.json"))).toBeNull();
		const bad = join(root, "bad.json");
		writeFileSync(bad, "{not json");
		expect(readOutcomeJson(bad)).toBeNull();
		const incomplete = join(root, "incomplete.json");
		writeFileSync(incomplete, JSON.stringify({ version: 123 }));
		expect(readOutcomeJson(incomplete)).toBeNull();
		const valid = join(root, "valid.json");
		writeFileSync(
			valid,
			JSON.stringify({
				version: "0.0.300",
				ok: true,
				error: null,
				finished_at: "2026-12-10T08:05:00.000Z",
			}),
		);
		expect(readOutcomeJson(valid)).toEqual({
			version: "0.0.300",
			ok: true,
			error: null,
			finished_at: "2026-12-10T08:05:00.000Z",
		});
	});

	it("clears in-progress state when deferred restart signaling throws", async () => {
		const h = harness(state, {
			signalRestart: () => {
				throw new Error("ESRCH");
			},
		});
		const control = createDaemonControl(options, h.deps);
		expect((await control.restart()).ok).toBe(true);
		h.flush();
		expect(control.status().reason).toBeNull();
	});

	it("default productionDeps handles status without overrides", () => {
		const control = createDaemonControl(options);
		expect(control.status().supervised).toBe(false);
	});

	describe("setServiceEnv (#654)", () => {
		const envFile = () => join(dataDir, "service.env");

		// POSIX only: production refuses setServiceEnv on win32, and these options
		// say platform "linux", so on a Windows runner resolveServicePaths would
		// posix-resolve the C:\ tmp dir under the cwd and write service.env elsewhere.
		it.skipIf(process.platform === "win32")(
			"merges allowlisted keys into service.env at 0600, keeps other keys, and restarts",
			async () => {
				writeServiceEnvFile(
					envFile(),
					new Map([
						["OPENAI_API_KEY", "sk-keep"],
						["BOUND_HEAP_SNAPSHOT_DIR", "/old"],
					]),
				);
				const h = harness(state);
				const control = createDaemonControl(options, h.deps);
				const result = await control.setServiceEnv({
					set: ["BOUND_MEMORY_LOG_MS=30000"],
					unset: ["BOUND_HEAP_SNAPSHOT_DIR", "BOUND_LOG_MAX_SIZE"],
				});
				expect(result.ok).toBe(true);
				const message = result.ok ? result.message : "";
				expect(message).toContain("set BOUND_MEMORY_LOG_MS");
				expect(message).toContain("absent keys left as they were");
				expect(message).not.toContain("30000");
				expect(message).not.toContain("sk-keep");
				expect(readFileSync(envFile(), "utf-8")).toBe(
					"BOUND_MEMORY_LOG_MS=30000\nOPENAI_API_KEY=sk-keep\n",
				);
				expect(statSync(envFile()).mode & 0o777).toBe(0o600);
				h.flush();
				expect(h.signals).toEqual([DAEMON_PID]);
				// The restart slot is taken: a second change is refused until respawn.
				const again = await control.setServiceEnv({ set: ["BOUND_MEMORY_LOG_MS=1"], unset: [] });
				expect(again).toMatchObject({ ok: false, kind: "refused" });
			},
		);

		it("refuses non-allowlisted keys before touching the file or restarting", async () => {
			const h = harness(state);
			const result = await createDaemonControl(options, h.deps).setServiceEnv({
				set: ["OPENAI_API_KEY=sk-new"],
				unset: [],
			});
			expect(result).toMatchObject({ ok: false, kind: "invalid" });
			expect(!result.ok && result.error).not.toContain("sk-new");
			expect(existsSync(envFile())).toBe(false);
			h.flush();
			expect(h.signals).toEqual([]);
		});

		it("refuses when unsupervised, on Windows, or when service.env is unreadable", async () => {
			const change = { set: ["BOUND_MEMORY_LOG_MS=30000"], unset: [] };
			const h = harness(state);
			const unsupervised = await createDaemonControl({ ...options, env: {} }, h.deps).setServiceEnv(
				change,
			);
			expect(unsupervised).toMatchObject({ ok: false, kind: "refused" });
			const windows = await createDaemonControl(
				{ ...options, platform: "win32" },
				h.deps,
			).setServiceEnv(change);
			expect(!windows.ok && windows.error).toContain("Windows");
			const badRead = harness(state, {
				readEnvFile: () => ({ ok: false, error: "service.env has mode 644" }),
			});
			const unreadable = await createDaemonControl(options, badRead.deps).setServiceEnv(change);
			expect(!unreadable.ok && unreadable.error).toContain("mode 644");
			const badWrite = harness(state, {
				writeEnvFile: () => {
					throw new Error("EPERM");
				},
			});
			const control = createDaemonControl(options, badWrite.deps);
			const unwritable = await control.setServiceEnv(change);
			expect(unwritable).toMatchObject({ ok: false, kind: "failed" });
			for (const x of [h, badRead, badWrite]) x.flush();
			expect([...h.signals, ...badRead.signals, ...badWrite.signals]).toEqual([]);
			expect(control.status().reason).toBeNull();
		});

		it("keeps a pasted token out of the reply and the daemon tool's audit log (real planner)", async () => {
			const logged: unknown[] = [];
			const record = (...args: unknown[]) => logged.push(args);
			const h = harness(state);
			const control = createDaemonControl(options, h.deps);
			const ctx = {
				db: {},
				siteId: "site",
				eventBus: { emit: () => {} },
				logger: { debug: record, info: record, warn: record, error: record },
				threadId: "thread-1",
				daemonControl: control,
			} as unknown as Parameters<typeof createAgentTools>[0];
			const tool = createAgentTools(ctx).find((t) => t.toolDefinition.function.name === "daemon");
			expect(tool).toBeDefined();
			const token = "ghp_abc123SECRET";
			for (const change of [
				{ set: [token], unset: [] },
				{ set: [`${token}=1`], unset: [] },
				{ set: [], unset: [token] },
				{ set: [], unset: ["ghp_another-secret"] },
			]) {
				const reply = await tool?.execute({ action: "service_env", ...change });
				expect(String(reply)).toStartWith("Error:");
				expect(String(reply)).not.toContain("abc123SECRET");
				expect(String(reply)).not.toContain("another-secret");
			}
			const audit = JSON.stringify(logged);
			expect(audit).toContain("Service environment change refused");
			expect(audit).not.toContain("abc123SECRET");
			expect(audit).not.toContain("another-secret");
			expect(existsSync(envFile())).toBe(false);
			h.flush();
			expect(h.signals).toEqual([]);
		});

		describe("post-respawn verification (#751)", () => {
			const posix = it.skipIf(process.platform === "win32");
			const capable = (): SupervisorState => ({ ...state, capabilities: ["env-reread", "reexec"] });

			posix(
				"says the change applies at next supervisor restart for a pre-#751 supervisor",
				async () => {
					const h = harness(state);
					const result = await createDaemonControl(options, h.deps).setServiceEnv({
						set: ["BOUND_MEMORY_LOG_MS=30000"],
						unset: [],
					});
					const message = result.ok ? result.message : "";
					expect(message).toContain("applies at next supervisor restart");
					expect(message).toContain(`pid ${SUPERVISOR_PID}`);
					expect(message).not.toContain("respawns it with the new environment");
				},
			);

			posix("records digests, then the respawned daemon reports applied or mismatch", async () => {
				writeServiceEnvFile(envFile(), new Map([["BOUND_LOG_MAX_SIZE", "10m"]]));
				const h = harness(capable());
				const result = await createDaemonControl(options, h.deps).setServiceEnv({
					set: ["BOUND_MEMORY_LOG_MS=30000"],
					unset: ["BOUND_LOG_MAX_SIZE"],
				});
				expect(result.ok && result.message).toContain("respawns it with the new environment");
				const checkFile = serviceEnvCheckPath(dataDir);
				const raw = readFileSync(checkFile, "utf-8");
				expect(raw).not.toContain("30000");
				expect(statSync(checkFile).mode & 0o777).toBe(0o600);
				expect(readServiceEnvCheck(checkFile)?.status).toBe("pending");
				// Same process: nothing to check yet.
				const before = createDaemonControl(options, h.deps).status().lastServiceEnv;
				expect(before?.status).toBe("pending");
				expect(before?.keys).toEqual(["BOUND_LOG_MAX_SIZE", "BOUND_MEMORY_LOG_MS"]);

				// A respawn that kept the old environment (stale supervisor).
				const logs: Array<[string, string, Record<string, unknown>]> = [];
				const stale = createDaemonControl(
					{
						...options,
						pid: DAEMON_PID + 1,
						env: { BOUND_SUPERVISED: "1", BOUND_LOG_MAX_SIZE: "10m" },
						log: (level, message, meta) => logs.push([level, message, meta]),
					},
					h.deps,
				);
				const seen = stale.status().lastServiceEnv;
				expect(seen?.status).toBe("mismatch");
				expect(seen?.mismatched).toEqual(["BOUND_LOG_MAX_SIZE", "BOUND_MEMORY_LOG_MS"]);
				expect(seen?.checked_pid).toBe(DAEMON_PID + 1);
				expect(logs[0]?.[0]).toBe("warn");
				expect(logs[0]?.[1]).toContain("applies at next supervisor restart");
				expect(JSON.stringify(logs)).not.toContain("30000");

				// A checked record is not re-evaluated by a later boot.
				const later = createDaemonControl(
					{ ...options, pid: DAEMON_PID + 2, env: { BOUND_SUPERVISED: "1" } },
					h.deps,
				);
				expect(later.status().lastServiceEnv?.checked_pid).toBe(DAEMON_PID + 1);
			});

			it("evaluates applied, missing, and unset keys against the respawned env", () => {
				const digest = (v: string) => new Bun.CryptoHasher("sha256").update(v).digest("hex");
				const record = {
					requested_at: "t",
					requested_by_pid: 1,
					expected: { A: digest("1"), B: null },
					status: "pending" as const,
					mismatched: [],
					checked_at: null,
					checked_pid: null,
				};
				const now = new Date("2026-12-15T23:00:00Z");
				expect(evaluateServiceEnvCheck(record, { A: "1" }, 2, now)?.status).toBe("applied");
				expect(evaluateServiceEnvCheck(record, { A: "2", B: "x" }, 2, now)?.mismatched).toEqual([
					"A",
					"B",
				]);
				expect(evaluateServiceEnvCheck(record, {}, 1, now)).toBeNull();
				expect(evaluateServiceEnvCheck(null, {}, 2, now)).toBeNull();
				expect(readServiceEnvCheck(join(root, "none.json"))).toBeNull();
			});
		});
	});

	describe("status reports the supervisor (#751)", () => {
		it("names the supervisor pid, start time, commit, and flags a stale one", () => {
			const h = harness({ ...state, capabilities: ["env-reread"] });
			const status = createDaemonControl(options, h.deps).status();
			expect(status.commit).toBe("old1234");
			expect(status.supervisor).toEqual({
				pid: SUPERVISOR_PID,
				startedAt: state.startedAt,
				commit: "abc",
				capabilities: ["env-reread"],
				stale: true,
			});
			const same = harness({ ...state, commit: "old1234" });
			expect(createDaemonControl(options, same.deps).status().supervisor).toMatchObject({
				stale: false,
				capabilities: [],
			});
			expect(createDaemonControl(options, harness(null).deps).status().supervisor).toBeNull();
		});
	});

	describe("service_reinstall (#654)", () => {
		const mgrCtx = () => ({ runner: mockRunner(), uid: 501, home: root, user: "user" });

		function reinstallHarness(
			unitText: (paths: ServicePaths) => string | null,
			opts: {
				platform?: NodeJS.Platform;
				state?: SupervisorState | null;
				probe?: BinaryVersion | null;
				deps?: Partial<DaemonControlDeps>;
			} = {},
		) {
			const platform = opts.platform ?? "linux";
			const mgr =
				platform === "darwin" ? createLaunchdManager(mgrCtx()) : createSystemdManager(mgrCtx());
			const paths = resolveServicePaths(configDir, installed, COMPILED_MAIN, platform);
			const writes: Array<[string, string]> = [];
			const reexecs: string[] = [];
			const probed: string[] = [];
			const h = harness(
				opts.state === undefined ? { ...state, capabilities: ["reexec"] } : opts.state,
				{
					serviceManager: () => ({ ok: true, value: mgr }),
					readUnitText: () => unitText(paths),
					writeUnit: (path, text) => writes.push([path, text]),
					probeVersion: async (binary) => {
						probed.push(binary);
						return opts.probe ?? null;
					},
					requestReexec: (path) => reexecs.push(path),
					...opts.deps,
				},
			);
			const control = createDaemonControl({ ...options, platform }, h.deps);
			return { h, mgr, paths, writes, reexecs, probed, control };
		}

		const env = { home: "/old-home", path: "/old/bin" };

		it("rewrites a stale systemd unit, reloads systemd, and asks the supervisor to re-exec", async () => {
			const t = reinstallHarness((p) => renderSystemdUnit(p, env));
			const result = await t.control.reinstallService();
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.message).toContain("Rewrote");
			expect(result.message).toContain("Re-exec requested");
			expect(t.writes).toHaveLength(1);
			expect(t.writes[0]?.[0]).toBe(t.mgr.unitPath);
			expect(t.mgr.parseInstalled(t.writes[0]?.[1] ?? "")).toEqual({
				execPath: installed,
				configDir: t.paths.configDir,
			});
			expect(t.h.probes).toContainEqual(["systemctl", "--user", "daemon-reload"]);
			// The same binary: no version probe of the unit's binary.
			expect(t.probed).toEqual([]);
			expect(t.reexecs).toEqual([]);
			t.h.flush();
			// The control posix-resolves its paths for platform "linux"; on a Windows
			// runner that puts the data dir under the cwd, not the C:\ tmp root.
			expect(t.reexecs).toEqual([supervisorReexecFile(t.paths.dataDir)]);
			if (process.platform !== "win32") expect(t.paths.dataDir).toBe(dataDir);
			expect(t.h.signals).toEqual([]);
			// The slot is taken until the re-exec lands.
			expect((await t.control.restart()).ok).toBe(false);
		});

		it("leaves a matching launchd plist alone and still re-execs", async () => {
			const paths = resolveServicePaths(configDir, installed, COMPILED_MAIN, "darwin");
			const current = renderLaunchdPlist(paths, {
				home: homedir(),
				path: "/usr/local/bin:/usr/bin:/bin",
			});
			const same = reinstallHarness(() => current, { platform: "darwin" });
			const result = await same.control.reinstallService();
			expect(result.ok && result.message).toContain("left it unchanged");
			expect(same.writes).toEqual([]);
			same.h.flush();
			expect(same.reexecs).toHaveLength(1);
		});

		it("refuses to point the unit at an older build than the one it runs (#776)", async () => {
			const other = join(root, "other", "bound");
			const t = reinstallHarness((p) => renderSystemdUnit({ ...p, execPath: other }, env), {
				probe: { version: "0.0.316", commit: "a4fa2ef" },
			});
			const result = await t.control.reinstallService();
			expect(result.ok).toBe(false);
			if (result.ok) return;
			expect(result.kind).toBe("refused");
			expect(result.error).toContain("0.0.316");
			expect(result.error).toContain("0.0.299");
			expect(result.error).toContain("bound service upgrade");
			expect(t.probed).toEqual([other]);
			expect(t.writes).toEqual([]);
			t.h.flush();
			expect(t.reexecs).toEqual([]);
		});

		it("replaces a unit naming an older binary and names both versions", async () => {
			const other = join(root, "other", "bound");
			const t = reinstallHarness((p) => renderSystemdUnit({ ...p, execPath: other }, env), {
				probe: { version: "0.0.200", commit: "0ld0000" },
			});
			const result = await t.control.reinstallService();
			expect(result.ok && result.message).toContain(`replacing ${other} (bound 0.0.200 (0ld0000))`);
			expect(t.writes).toHaveLength(1);
		});

		it("falls back to a drained daemon restart under a supervisor without re-exec", async () => {
			const t = reinstallHarness((p) => renderSystemdUnit(p, env), { state });
			const result = await t.control.reinstallService();
			expect(result.ok && result.message).toContain("cannot re-exec itself");
			t.h.flush();
			expect(t.reexecs).toEqual([]);
			expect(t.h.signals).toEqual([DAEMON_PID]);
		});

		it("refuses on Windows, without a unit, for a foreign unit, and when unsupervised", async () => {
			const win = await reinstallHarness(() => "x", {
				platform: "win32",
			}).control.reinstallService();
			expect(!win.ok && win.error).toContain("elevat");

			const none = await reinstallHarness(() => null).control.reinstallService();
			expect(!none.ok && none.error).toContain("bound service install` first");

			const foreign = await reinstallHarness(
				() => "[Service]\nExecStart=/usr/bin/other\n",
			).control.reinstallService();
			expect(!foreign.ok && foreign.error).toContain("not written by bound");

			const elsewhere = await reinstallHarness((p) =>
				renderSystemdUnit({ ...p, configDir: "/elsewhere/config" }, env),
			).control.reinstallService();
			expect(!elsewhere.ok && elsewhere.error).toContain("/elsewhere/config");

			const t = reinstallHarness((p) => renderSystemdUnit(p, env));
			const unsupervised = await createDaemonControl(
				{ ...options, env: {} },
				t.h.deps,
			).reinstallService();
			expect(!unsupervised.ok && unsupervised.error).toContain("bound supervise");
			expect(t.writes).toEqual([]);
		});

		const BUSY = "a service reinstall is already in progress";

		async function expectAllRefused(control: ReturnType<typeof createDaemonControl>) {
			const results = [
				await control.restart(),
				await control.rollover(dist),
				await control.setServiceEnv({ set: ["BOUND_MEMORY_LOG_MS=1"], unset: [] }),
				await control.reinstallService(),
			];
			for (const r of results) {
				expect(r.ok).toBe(false);
				expect(!r.ok && r.error).toContain(BUSY);
			}
			expect(control.status().reason).toBe(BUSY);
		}

		it("reserves the slot before the version probe and releases it on a refusal", async () => {
			const other = join(root, "other", "bound");
			let answer: (v: BinaryVersion | null) => void = () => {};
			const t = reinstallHarness((p) => renderSystemdUnit({ ...p, execPath: other }, env), {
				deps: {
					probeVersion: () =>
						new Promise<BinaryVersion | null>((resolve) => {
							answer = resolve;
						}),
				},
			});
			const first = t.control.reinstallService();
			await expectAllRefused(t.control);
			answer({ version: "0.0.316", commit: "a4fa2ef" });
			const result = await first;
			expect(result).toMatchObject({ ok: false, kind: "refused" });
			expect(t.h.launches).toEqual([]);
			expect(t.writes).toEqual([]);
			// Released: the next request goes through.
			expect(t.control.status().reason).toBeNull();
			expect((await t.control.restart()).ok).toBe(true);
		});

		it("holds the slot through daemon-reload and keeps it for the re-exec", async () => {
			let finish: (code: number) => void = () => {};
			const t = reinstallHarness((p) => renderSystemdUnit(p, env), {
				deps: {
					run: (argv) =>
						new Promise((resolve) => {
							finish = (code) => resolve({ code, stdout: argv.join(" "), stderr: "" });
						}),
				},
			});
			const first = t.control.reinstallService();
			// Let it reach the reload.
			for (let i = 0; i < 5; i++) await Promise.resolve();
			expect(t.writes).toHaveLength(1);
			await expectAllRefused(t.control);
			finish(1);
			const result = await first;
			expect(result.ok && result.message).toContain("exited 1");
			expect(t.writes).toHaveLength(1);
			t.h.flush();
			expect(t.reexecs).toHaveLength(1);
			expect(t.control.status().reason).toBe(BUSY);
		});

		it("releases the slot when a step throws or a write fails", async () => {
			const thrower = reinstallHarness((p) => renderSystemdUnit(p, env), {
				deps: {
					serviceManager: () => {
						throw new Error("no uid");
					},
				},
			});
			await expect(thrower.control.reinstallService()).rejects.toThrow("no uid");
			expect(thrower.control.status().reason).toBeNull();

			const other = join(root, "other", "bound");
			const probeThrows = reinstallHarness(
				(p) => renderSystemdUnit({ ...p, execPath: other }, env),
				{
					deps: {
						probeVersion: async () => {
							throw new Error("spawn EACCES");
						},
					},
				},
			);
			await expect(probeThrows.control.reinstallService()).rejects.toThrow("EACCES");
			expect((await probeThrows.control.restart()).ok).toBe(true);

			const unwritable = reinstallHarness((p) => renderSystemdUnit(p, env), {
				deps: {
					writeUnit: () => {
						throw new Error("EPERM");
					},
				},
			});
			expect(await unwritable.control.reinstallService()).toMatchObject({
				ok: false,
				kind: "failed",
			});
			unwritable.h.flush();
			expect(unwritable.reexecs).toEqual([]);
			expect((await unwritable.control.restart()).ok).toBe(true);

			// A deferred re-exec request that throws frees the slot too.
			const reexecFails = reinstallHarness((p) => renderSystemdUnit(p, env), {
				deps: {
					requestReexec: () => {
						throw new Error("EROFS");
					},
				},
			});
			expect((await reexecFails.control.reinstallService()).ok).toBe(true);
			expect(reexecFails.control.status().reason).toBe(BUSY);
			reexecFails.h.flush();
			expect(reexecFails.control.status().reason).toBeNull();
		});

		describe("with a service_env change", () => {
			const posix = it.skipIf(process.platform === "win32");
			const envFile = () => join(dataDir, "service.env");

			posix("applies it with the unit in one drain and keeps other keys", async () => {
				writeServiceEnvFile(
					envFile(),
					new Map([
						["OPENAI_API_KEY", "sk-keep"],
						["BOUND_LOG_MAX_SIZE", "10m"],
					]),
				);
				const t = reinstallHarness((p) => renderSystemdUnit(p, env));
				const result = await t.control.reinstallService({
					set: ["BOUND_MEMORY_LOG_MS=30000"],
					unset: ["BOUND_LOG_MAX_SIZE"],
				});
				expect(result.ok).toBe(true);
				const message = result.ok ? result.message : "";
				expect(message).toContain("set BOUND_MEMORY_LOG_MS");
				expect(message).toContain("unset BOUND_LOG_MAX_SIZE");
				expect(message).not.toContain("30000");
				expect(message).not.toContain("sk-keep");
				expect(readFileSync(envFile(), "utf-8")).toBe(
					"BOUND_MEMORY_LOG_MS=30000\nOPENAI_API_KEY=sk-keep\n",
				);
				expect(statSync(envFile()).mode & 0o777).toBe(0o600);
				expect(readServiceEnvCheck(serviceEnvCheckPath(dataDir))?.status).toBe("pending");
				expect(t.writes).toHaveLength(1);
				t.h.flush();
				// One drain: the re-exec only, no separate restart signal.
				expect(t.reexecs).toHaveLength(1);
				expect(t.h.signals).toEqual([]);
			});

			posix("refuses an invalid change before writing the unit or service.env", async () => {
				writeServiceEnvFile(envFile(), new Map([["OPENAI_API_KEY", "sk-keep"]]));
				const before = readFileSync(envFile(), "utf-8");
				const t = reinstallHarness((p) => renderSystemdUnit(p, env));
				for (const change of [
					{ set: ["OPENAI_API_KEY=sk-new"], unset: [] },
					{ set: ["BOUND_MEMORY_LOG_MS=soon"], unset: [] },
					{ set: ["ghp_pastedSECRET"], unset: [] },
					{ set: [], unset: ["PATH"] },
				]) {
					const result = await t.control.reinstallService(change);
					expect(result).toMatchObject({ ok: false, kind: "invalid" });
					expect(!result.ok && result.error).not.toContain("sk-new");
					expect(!result.ok && result.error).not.toContain("pastedSECRET");
				}
				expect(t.writes).toEqual([]);
				expect(readFileSync(envFile(), "utf-8")).toBe(before);
				t.h.flush();
				expect(t.reexecs).toEqual([]);
				expect(t.h.signals).toEqual([]);
				expect(t.control.status().reason).toBeNull();
			});

			it("refuses when service.env is unreadable, and when the unit check fails, writing nothing", async () => {
				const envWrites: unknown[] = [];
				const badRead = reinstallHarness((p) => renderSystemdUnit(p, env), {
					deps: {
						readEnvFile: () => ({ ok: false, error: "service.env has mode 644" }),
						writeEnvFile: (...args) => envWrites.push(args),
					},
				});
				const unreadable = await badRead.control.reinstallService({
					set: ["BOUND_MEMORY_LOG_MS=30000"],
					unset: [],
				});
				expect(!unreadable.ok && unreadable.error).toContain("mode 644");
				expect(badRead.writes).toEqual([]);

				const foreign = reinstallHarness(() => "[Service]\nExecStart=/usr/bin/other\n", {
					deps: {
						readEnvFile: () => ({ ok: true, value: new Map() }),
						writeEnvFile: (...args) => envWrites.push(args),
					},
				});
				const refusedUnit = await foreign.control.reinstallService({
					set: ["BOUND_MEMORY_LOG_MS=30000"],
					unset: [],
				});
				expect(!refusedUnit.ok && refusedUnit.error).toContain("not written by bound");
				expect(envWrites).toEqual([]);
				expect(foreign.control.status().reason).toBeNull();
			});

			it("treats an empty change as a plain reinstall", async () => {
				const envWrites: unknown[] = [];
				const t = reinstallHarness((p) => renderSystemdUnit(p, env), {
					deps: { writeEnvFile: (...args) => envWrites.push(args) },
				});
				expect((await t.control.reinstallService({ set: [], unset: [] })).ok).toBe(true);
				expect(envWrites).toEqual([]);
			});
		});
	});
});
