import { expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import fc from "fast-check";
import { RESTART_EXIT_CODE } from "../exit-codes";
import { resolveServicePaths } from "../paths";
import { runSupervisor, type SupervisorSignal } from "../supervisor";
import {
	readSupervisorState,
	type SupervisorState,
	writeSupervisorState,
} from "../supervisor-state";

const stamp = (ms: number) => new Date(ms).toISOString();
const eventKind = fc.constantFrom("start", "restart", "crash", "stop", "restart-storm" as const);
const validState = fc.record({
	supervisorPid: fc.integer({ min: 1, max: 10000 }),
	childPid: fc.option(fc.integer({ min: 1, max: 10000 })),
	binary: fc.constantFrom("bound", "bound #/= 雪", "0", ""),
	commit: fc.constantFrom("abc", "-1", "unknown"),
	startedAt: fc.nat().map(stamp),
	restartCount: fc.nat({ max: 12 }),
	lastEvent: fc.record({
		kind: eventKind,
		at: fc.nat().map(stamp),
		exitCode: fc.option(fc.nat({ max: 255 })),
		signal: fc.constantFrom(null, "SIGTERM"),
	}),
});

it("observes only the latest valid supervisor snapshot across overwrite, corruption, and removal", () => {
	const invalidCounter = fc
		.tuple(
			validState,
			fc.constantFrom("supervisorPid", "childPid", "restartCount"),
			fc.constantFrom(-1, -0.5, 0.5),
		)
		.map(([state, field, value]) => ({ raw: JSON.stringify({ ...state, [field]: value }) }));
	const edit = fc.oneof(
		invalidCounter,
		validState.map((value) => ({ state: value })),
		fc.constantFrom(
			{ raw: "{" },
			{ raw: "[]" },
			{ raw: '{"lastEvent":null}' },
			{ raw: "null" },
			{ remove: true },
			{ read: true },
		),
	);
	fc.assert(
		fc.property(fc.array(edit, { minLength: 3, maxLength: 12 }), (steps) => {
			const dir = mkdtempSync(join(tmpdir(), "supervisor-state-property-"));
			try {
				const path = join(dir, "supervisor.json");
				let model: SupervisorState | null = null;
				for (const step of steps) {
					if ("state" in step) {
						writeSupervisorState(path, step.state);
						model = step.state;
					} else if ("raw" in step) {
						writeFileSync(path, step.raw);
						model = null;
					} else if ("remove" in step) {
						rmSync(path, { force: true });
						model = null;
					} else expect(readSupervisorState(path)).toEqual(model);
				}
				expect(readSupervisorState(path)).toEqual(model);
			} finally {
				cleanupTmpDirSync(dir);
			}
		}),
		{ numRuns: 35 },
	);
});

it("matches restart history accounting at the 60s cutoff and hands crashes to the manager", async () => {
	const elapsed = fc.constantFrom(0, 1, 11999, 12000, 12001, 59999, 60000, 60001);
	const terminal = fc.constantFrom("clean", "crash", "signal", "forced-stop", "bad-spawn");
	await fc.assert(
		fc.asyncProperty(
			fc.array(elapsed, { minLength: 2, maxLength: 11 }),
			terminal,
			async (gaps, end) => {
				const dir = mkdtempSync(join(tmpdir(), "supervisor-restart-property-"));
				try {
					const paths = resolveServicePaths(join(dir, "config"));
					let now = 0;
					let index = 0;
					const snapshots: Array<SupervisorState | null> = [];
					const handlers = new Map<SupervisorSignal, () => void>();
					const result = await runSupervisor(paths, {
						platform: "linux",
						processEnv: {},
						commit: async () => "abc",
						now: () => new Date(now),
						io: { log: () => {}, error: () => {} },
						onSignal: (signal, callback) => {
							handlers.set(signal, callback);
							return () => handlers.delete(signal);
						},
						spawn: () => {
							const child = index++;
							const gap = gaps[child];
							if (gap === undefined && end === "bad-spawn") throw new Error("failed spawn");
							const signalCode = gap === undefined && end === "signal" ? "SIGTERM" : null;
							return {
								pid: child + 101,
								signalCode,
								kill: () => {},
								exited: Promise.resolve().then(() => {
									snapshots.push(readSupervisorState(paths.stateFile));
									if (gap !== undefined) {
										now += gap;
										return RESTART_EXIT_CODE;
									}
									if (end === "forced-stop") handlers.get("SIGTERM")?.();
									return signalCode ? 143 : end === "clean" ? 0 : 3;
								}),
							};
						},
					});
					let elapsed = 0;
					const exits = gaps.map((gap) => (elapsed += gap));
					const storm = exits.findIndex(
						(at, i) => exits.slice(0, i + 1).filter((t) => t >= at - 60_000).length > 5,
					);
					const count = storm < 0 ? gaps.length : storm;
					const finalKind =
						storm >= 0
							? "restart-storm"
							: end === "clean" || end === "forced-stop"
								? "stop"
								: "crash";
					const finalCode =
						storm >= 0
							? RESTART_EXIT_CODE
							: end === "clean"
								? 0
								: end === "signal"
									? 143
									: end === "bad-spawn"
										? null
										: 3;
					expect(snapshots).toEqual(
						Array.from({ length: count + (storm < 0 && end === "bad-spawn" ? 0 : 1) }, (_, i) => ({
							supervisorPid: process.pid,
							childPid: i + 101,
							binary: paths.execPath,
							commit: "abc",
							startedAt: stamp(0),
							restartCount: i,
							lastEvent: {
								kind: i === 0 ? "start" : "restart",
								at: stamp(exits[i - 1] ?? 0),
								exitCode: i === 0 ? null : RESTART_EXIT_CODE,
								signal: null,
							},
							capabilities: ["env-reread", "reexec"],
						})),
					);
					expect(readSupervisorState(paths.stateFile)).toMatchObject({
						childPid: null,
						restartCount: count,
						lastEvent: {
							kind: finalKind,
							at: stamp(exits[storm < 0 ? count - 1 : storm] ?? 0),
							exitCode: finalCode,
							signal: storm < 0 && end === "signal" ? "SIGTERM" : null,
						},
					});
					expect(result).toBe(
						finalKind === "stop" ? 0 : finalKind === "restart-storm" ? 1 : (finalCode ?? 1),
					);
					expect(handlers.size).toBe(0);
				} finally {
					cleanupTmpDirSync(dir);
				}
			},
		),
		{
			numRuns: 35,
			examples: [
				[Array(6).fill(12000), "crash"],
				[[0, 12000, 12000, 12000, 12000, 12001], "clean"],
				[[0, 12000, 12000, 12000, 12000, 12000], "clean"],
			],
		},
	);
});
