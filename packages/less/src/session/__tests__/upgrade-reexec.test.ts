import { describe, expect, it } from "bun:test";
import { buildReexecArgv, UpgradeReexecGate } from "../upgrade-reexec";

describe("UpgradeReexecGate", () => {
	it("fires immediately when idle", () => {
		let fired = 0;
		const gate = new UpgradeReexecGate(() => fired++);
		gate.noteDaemonUpgraded();
		expect(fired).toBe(1);
	});

	it("waits for the active turn to end, then fires once", () => {
		let fired = 0;
		const gate = new UpgradeReexecGate(() => fired++);
		gate.setTurnActive(true);
		gate.noteDaemonUpgraded();
		expect(fired).toBe(0);
		expect(gate.isPending).toBe(true);
		gate.setTurnActive(true);
		expect(fired).toBe(0);
		gate.setTurnActive(false);
		expect(fired).toBe(1);
		gate.noteDaemonUpgraded();
		gate.setTurnActive(false);
		expect(fired).toBe(1);
		expect(gate.isPending).toBe(false);
	});

	it("never fires without an upgrade", () => {
		let fired = 0;
		const gate = new UpgradeReexecGate(() => fired++);
		gate.setTurnActive(true);
		gate.setTurnActive(false);
		expect(fired).toBe(0);
	});
});

describe("buildReexecArgv", () => {
	it("keeps flags and re-points --attach for a compiled binary", () => {
		expect(
			buildReexecArgv(
				"/usr/local/bin/boundless",
				"/$bunfs/root/boundless",
				["--fullscreen", "--attach", "old-thread", "--url", "http://h:3001"],
				"thread-1",
			),
		).toEqual([
			"/usr/local/bin/boundless",
			"--fullscreen",
			"--url",
			"http://h:3001",
			"--attach",
			"thread-1",
		]);
		expect(
			buildReexecArgv("C:\\bin\\boundless.exe", "B:/~BUN/root/boundless.exe", ["--attach=x"], "t"),
		).toEqual(["C:\\bin\\boundless.exe", "--attach", "t"]);
	});

	it("keeps the entry script in source mode", () => {
		expect(
			buildReexecArgv("/usr/bin/bun", "/repo/packages/less/src/boundless.tsx", [], "t"),
		).toEqual(["/usr/bin/bun", "/repo/packages/less/src/boundless.tsx", "--attach", "t"]);
	});
});
