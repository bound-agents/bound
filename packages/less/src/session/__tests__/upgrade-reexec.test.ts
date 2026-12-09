import { describe, expect, it } from "bun:test";
import { buildReexecArgv, ReexecSession, UpgradeReexecGate } from "../upgrade-reexec";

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
				["--attach", "old-thread", "--url", "http://h:3001"],
				"thread-1",
			),
		).toEqual(["/usr/local/bin/boundless", "--url", "http://h:3001", "--attach", "thread-1"]);
		expect(
			buildReexecArgv("C:\\bin\\boundless.exe", "B:/~BUN/root/boundless.exe", ["--attach=x"], "t"),
		).toEqual(["C:\\bin\\boundless.exe", "--attach", "t"]);
	});

	// Sessions launched before fullscreen became the only mode may carry the
	// retired --fullscreen flag; forwarding it would make the upgraded binary
	// exit with "Unknown flag: --fullscreen" instead of reattaching.
	it("drops the retired --fullscreen flag so an upgraded binary accepts the argv", () => {
		expect(
			buildReexecArgv(
				"/usr/local/bin/boundless",
				"/$bunfs/root/boundless",
				["--fullscreen", "--attach", "old-thread", "--url", "http://h:3001", "--fullscreen"],
				"thread-1",
			),
		).toEqual(["/usr/local/bin/boundless", "--url", "http://h:3001", "--attach", "thread-1"]);
		expect(
			buildReexecArgv(
				"/usr/bin/bun",
				"/repo/packages/less/src/boundless.tsx",
				["--fullscreen"],
				"t",
			),
		).toEqual(["/usr/bin/bun", "/repo/packages/less/src/boundless.tsx", "--attach", "t"]);
	});

	it("keeps the entry script in source mode", () => {
		expect(
			buildReexecArgv("/usr/bin/bun", "/repo/packages/less/src/boundless.tsx", [], "t"),
		).toEqual(["/usr/bin/bun", "/repo/packages/less/src/boundless.tsx", "--attach", "t"]);
	});

	it("drops --attach entirely for a draft session (#541)", () => {
		expect(
			buildReexecArgv(
				"/usr/local/bin/boundless",
				"/$bunfs/root/boundless",
				["--url", "http://x", "--attach", "t-old"],
				null,
			),
		).toEqual(["/usr/local/bin/boundless", "--url", "http://x"]);
	});
});

describe("ReexecSession (#438)", () => {
	it("restarts onto the thread active at fire time after /clear, not the launch thread", () => {
		const session = new ReexecSession("t-launch");
		// App's gate reads the viewed thread when it fires, not when it was built.
		let viewed = "t-launch";
		const gate = new UpgradeReexecGate(() => session.requestReexec(viewed));
		// /clear transitions to a fresh thread (lock moves with it).
		viewed = "t-cleared";
		session.setActiveThread(viewed);
		gate.setTurnActive(true);
		gate.noteDaemonUpgraded();
		expect(session.reexecThreadId).toBeNull();
		gate.setTurnActive(false);
		expect(session.reexecThreadId).toBe("t-cleared");
		expect(session.activeThreadId).toBe("t-cleared");
		const argv = buildReexecArgv(
			"/usr/local/bin/boundless",
			"/$bunfs/root/boundless",
			["--attach", "t-launch", "--fullscreen"],
			session.reexecThreadId as string,
		);
		expect(argv).toEqual(["/usr/local/bin/boundless", "--attach", "t-cleared"]);
	});

	it("tracks thread switches and stays unrequested without an upgrade", () => {
		const session = new ReexecSession("a");
		expect(session.activeThreadId).toBe("a");
		session.setActiveThread("b");
		expect(session.activeThreadId).toBe("b");
		expect(session.reexecThreadId).toBeNull();
	});

	it("records a draft restart as requested with no thread (#541)", () => {
		const session = new ReexecSession(null);
		expect(session.activeThreadId).toBeNull();
		expect(session.reexecRequested).toBe(false);
		session.requestReexec(null);
		expect(session.reexecRequested).toBe(true);
		expect(session.reexecThreadId).toBeNull();
	});

	it("follows a draft's first send onto the materialized thread (#541)", () => {
		const session = new ReexecSession(null);
		session.setActiveThread("t-new");
		session.requestReexec("t-new");
		expect(session.reexecThreadId).toBe("t-new");
		// /clear returns to draft.
		session.setActiveThread(null);
		expect(session.activeThreadId).toBeNull();
	});
});
