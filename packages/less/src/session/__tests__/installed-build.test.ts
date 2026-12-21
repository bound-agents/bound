import { describe, expect, it } from "bun:test";
import {
	buildMatches,
	createInstalledBuildCheck,
	type ProbedBuild,
	parseVersionLine,
	waitForInstalledBuild,
} from "../installed-build";
import { UpgradeReexecGate } from "../upgrade-reexec";

const target = { version: "0.0.331", commit_hash: "15ae975" };
const oldBuild: ProbedBuild = { version: "0.0.330", commitHash: "6853ebf" };
const newBuild: ProbedBuild = { version: "0.0.331", commitHash: "15ae975" };

/** A fake clock whose sleep advances time instantly and records each delay. */
function fakeClock() {
	let t = 0;
	const sleeps: number[] = [];
	return {
		sleeps,
		now: () => t,
		sleep: async (ms: number) => {
			sleeps.push(ms);
			t += ms;
		},
	};
}

function deferred<T>() {
	let resolve: (value: T) => void = () => {};
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

describe("parseVersionLine", () => {
	it("reads version and commit from the shared --version line", () => {
		expect(parseVersionLine("boundless 0.0.331 (15ae975, built 2026-12-20T23:40:00Z)\n")).toEqual(
			newBuild,
		);
		expect(parseVersionLine("boundless dev (dev, built unknown)")).toEqual({
			version: "dev",
			commitHash: "dev",
		});
		expect(parseVersionLine("garbage")).toBeNull();
	});
});

describe("buildMatches", () => {
	it("requires both version and commit for release builds", () => {
		expect(buildMatches(newBuild, target)).toBe(true);
		expect(buildMatches(oldBuild, target)).toBe(false);
		expect(buildMatches({ version: "0.0.331", commitHash: "6853ebf" }, target)).toBe(false);
		// Short and full SHAs of the same commit match.
		expect(
			buildMatches(newBuild, { version: "0.0.331", commit_hash: "15ae9754aaaabbbbccccdddd" }),
		).toBe(true);
	});

	it("compares dev builds by commit only", () => {
		const devTarget = { version: "dev", commit_hash: "abc1234" };
		expect(buildMatches({ version: "dev", commitHash: "abc1234" }, devTarget)).toBe(true);
		expect(buildMatches({ version: "dev", commitHash: "0000000" }, devTarget)).toBe(false);
		expect(buildMatches({ version: "0.0.331", commitHash: "abc1234" }, devTarget)).toBe(true);
		expect(
			buildMatches(
				{ version: "dev", commitHash: "15ae975" },
				{ version: "0.0.331", commit_hash: "15ae975" },
			),
		).toBe(true);
		expect(
			buildMatches({ version: "dev", commitHash: "dev" }, { version: "dev", commit_hash: "dev" }),
		).toBe(false);
	});
});

describe("waitForInstalledBuild (#814)", () => {
	it("keeps probing with backoff while the binary on disk is still the old build", async () => {
		const clock = fakeClock();
		const answers = [oldBuild, null, oldBuild, newBuild];
		let probes = 0;
		const status = await waitForInstalledBuild({
			target,
			probe: async () =>
				probes < answers.length ? (answers[probes++] as ProbedBuild | null) : newBuild,
			now: clock.now,
			sleep: clock.sleep,
			initialDelayMs: 1000,
			maxDelayMs: 3000,
			windowMs: 60_000,
		});
		expect(status).toBe("ready");
		expect(probes).toBe(4);
		expect(clock.sleeps).toEqual([1000, 2000, 3000]);
	});

	it("gives up as stale when the window expires", async () => {
		const clock = fakeClock();
		let probes = 0;
		const status = await waitForInstalledBuild({
			target,
			probe: async () => {
				probes++;
				return oldBuild;
			},
			now: clock.now,
			sleep: clock.sleep,
			initialDelayMs: 1000,
			maxDelayMs: 4000,
			windowMs: 10_000,
		});
		expect(status).toBe("stale");
		expect(clock.sleeps).toEqual([1000, 2000, 4000, 3000]);
		expect(probes).toBe(5);
	});

	it("treats a probe that throws as not yet installed", async () => {
		const clock = fakeClock();
		let probes = 0;
		const status = await waitForInstalledBuild({
			target,
			probe: async () => {
				if (probes++ === 0) throw new Error("ETXTBSY");
				return newBuild;
			},
			now: clock.now,
			sleep: clock.sleep,
		});
		expect(status).toBe("ready");
	});

	it("stops when aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		const status = await waitForInstalledBuild({
			target,
			probe: async () => newBuild,
			signal: controller.signal,
		});
		expect(status).toBe("cancelled");
	});
});

describe("createInstalledBuildCheck", () => {
	it("skips the probe for a source run, which execs the same sources", async () => {
		let probed = 0;
		const check = createInstalledBuildCheck({
			execPath: "/usr/bin/bun",
			main: "/repo/packages/less/src/boundless.tsx",
			probe: async () => {
				probed++;
				return oldBuild;
			},
		});
		expect(await check(target, new AbortController().signal)).toBe("ready");
		expect(probed).toBe(0);
	});

	it("probes the compiled binary it will exec", async () => {
		const paths: string[] = [];
		const check = createInstalledBuildCheck({
			execPath: "/usr/local/bin/boundless",
			main: "/$bunfs/root/boundless",
			probe: async (path) => {
				paths.push(path);
				return newBuild;
			},
		});
		expect(await check(target, new AbortController().signal)).toBe("ready");
		expect(paths).toEqual(["/usr/local/bin/boundless"]);
	});
});

describe("UpgradeReexecGate with an installed-build check (#814)", () => {
	it("does not re-exec while the on-disk binary still reports the old commit", async () => {
		const clock = fakeClock();
		let installed: ProbedBuild = oldBuild;
		const sleptOnce = deferred<void>();
		let fired = 0;
		const gate = new UpgradeReexecGate(() => fired++, {
			awaitInstalledBuild: (build, signal) =>
				waitForInstalledBuild({
					target: build,
					probe: async () => installed,
					now: clock.now,
					sleep: async (ms) => {
						await clock.sleep(ms);
						sleptOnce.resolve();
						await new Promise((r) => setTimeout(r, 1));
					},
					signal,
				}),
		});
		gate.noteDaemonUpgraded(target);
		await sleptOnce.promise;
		expect(fired).toBe(0);
		expect(gate.isPending).toBe(true);
		// The rollout swaps the binary; the next probe sees the new commit.
		installed = newBuild;
		await new Promise((r) => setTimeout(r, 20));
		expect(fired).toBe(1);
		// A repeated version_changed for the same build never fires again.
		gate.noteDaemonUpgraded(target);
		await new Promise((r) => setTimeout(r, 5));
		expect(fired).toBe(1);
		gate.dispose();
	});

	it("re-execs exactly once when the binary reports the new commit, and still waits for the turn", async () => {
		const check = deferred<"ready" | "stale" | "cancelled">();
		let calls = 0;
		let fired = 0;
		const gate = new UpgradeReexecGate(() => fired++, {
			awaitInstalledBuild: () => {
				calls++;
				return check.promise;
			},
		});
		gate.setTurnActive(true);
		gate.noteDaemonUpgraded(target);
		gate.noteDaemonUpgraded(target);
		expect(calls).toBe(1);
		check.resolve("ready");
		await check.promise;
		await Promise.resolve();
		expect(fired).toBe(0);
		gate.setTurnActive(false);
		expect(fired).toBe(1);
		gate.setTurnActive(true);
		gate.setTurnActive(false);
		expect(fired).toBe(1);
	});

	it("reports a stale install instead of re-execing when the window expires", async () => {
		const stale: Array<{ version: string; commit_hash: string }> = [];
		let fired = 0;
		const gate = new UpgradeReexecGate(() => fired++, {
			awaitInstalledBuild: async () => "stale",
			onStale: (build) => stale.push(build),
		});
		gate.noteDaemonUpgraded(target);
		await new Promise((r) => setTimeout(r, 1));
		expect(fired).toBe(0);
		expect(stale).toEqual([target]);
		expect(gate.isPending).toBe(false);
	});

	it("a later version_changed after a stale result probes again", async () => {
		const answers: Array<"ready" | "stale"> = ["stale", "ready"];
		let fired = 0;
		const gate = new UpgradeReexecGate(() => fired++, {
			awaitInstalledBuild: async () => answers.shift() ?? "ready",
		});
		gate.noteDaemonUpgraded(target);
		await new Promise((r) => setTimeout(r, 1));
		expect(fired).toBe(0);
		gate.noteDaemonUpgraded(target);
		await new Promise((r) => setTimeout(r, 1));
		expect(fired).toBe(1);
	});

	it("dispose cancels a pending check", async () => {
		const check = deferred<"ready" | "stale" | "cancelled">();
		let aborted = false;
		let fired = 0;
		const gate = new UpgradeReexecGate(() => fired++, {
			awaitInstalledBuild: (_build, signal) => {
				signal.addEventListener("abort", () => {
					aborted = true;
				});
				return check.promise;
			},
		});
		gate.noteDaemonUpgraded(target);
		gate.dispose();
		check.resolve("ready");
		await new Promise((r) => setTimeout(r, 1));
		expect(aborted).toBe(true);
		expect(fired).toBe(0);
	});
});
