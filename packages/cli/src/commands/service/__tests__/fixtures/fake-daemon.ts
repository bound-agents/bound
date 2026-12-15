// Stand-in for `bound start`, spawned by path from supervisor.test.ts as
// `[bun, fake-daemon.ts, "start", "--config-dir", <dir>]`. FAKE_DAEMON_MODE
// (delivered through service.env) picks the behavior; FAKE_DAEMON_DIR is where
// it leaves marker files for the test to read.

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const mode = process.env.FAKE_DAEMON_MODE ?? "exit:0";
const dir = process.env.FAKE_DAEMON_DIR ?? ".";
const mark = (name: string, body = "") => writeFileSync(join(dir, name), body);

function stayAlive(): void {
	setInterval(() => {}, 1000);
	mark(`ready-${process.pid}`);
}

if (mode.startsWith("exit:")) {
	process.exit(Number(mode.slice(5)));
} else if (mode === "restart-once") {
	const marker = join(dir, "restarted");
	if (existsSync(marker)) process.exit(0);
	mark("restarted");
	process.exit(75);
} else if (mode === "restart-always") {
	process.exit(75);
} else if (mode === "self-term") {
	process.kill(process.pid, "SIGTERM");
	stayAlive();
} else if (mode === "env") {
	mark(
		"env.json",
		JSON.stringify({
			argv: process.argv.slice(2),
			cwd: process.cwd(),
			supervised: process.env.BOUND_SUPERVISED ?? null,
			secret: process.env.FAKE_SECRET ?? null,
			inherited: process.env.FAKE_INHERITED ?? null,
		}),
	);
	process.exit(0);
} else if (mode === "trap") {
	process.on("SIGHUP", () => mark("hup"));
	process.on("SIGTERM", () => {
		mark("term");
		process.exit(0);
	});
	stayAlive();
} else if (mode === "ignore-term") {
	process.on("SIGTERM", () => mark("term"));
	stayAlive();
} else if (mode === "drain") {
	// A supervised daemon's drained restart: SIGUSR2 -> exit RESTART_EXIT_CODE.
	process.on("SIGUSR2", () => {
		mark("usr2");
		process.exit(75);
	});
	process.on("SIGTERM", () => process.exit(0));
	stayAlive();
} else {
	process.exit(2);
}
