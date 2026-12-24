import { expect, it } from "bun:test";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(new URL("./fixtures/event-loop-watchdog.ts", import.meta.url));

it("logs twice from the worker during a fifteen-second main-thread stall and reports recovery", async () => {
	const child = Bun.spawn([process.execPath, fixture, "stall"], { stdout: "pipe", stderr: "pipe" });
	try {
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect(code).toBe(0);
		const { began, ended } = JSON.parse(stdout);
		const lines = stderr
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const blocked = lines.filter((line) => line.event === "event_loop_blocked");
		expect(blocked.length).toBeGreaterThanOrEqual(2);
		const duringStall = blocked.filter((line) => line.time >= began && line.time < ended);
		expect(duringStall.length).toBeGreaterThanOrEqual(2);
		for (const line of duringStall) {
			expect(line.msg).toContain("in query thread=bdd5cfec");
		}
		const recovered = lines.filter((line) => line.event === "event_loop_recovered");
		expect(recovered).toHaveLength(1);
		expect(recovered[0]).toMatchObject({ operation: "query", thread_id_prefix: "bdd5cfec" });
		expect(recovered[0].duration_ms).toBeGreaterThanOrEqual(14_900);
		expect(recovered[0].duration_ms).toBeLessThan(17_100);
	} finally {
		if (child.exitCode === null) child.kill();
	}
}, 30_000);

it("does not keep an otherwise idle process alive", async () => {
	const child = Bun.spawn([process.execPath, fixture, "exit"], {
		stdout: "ignore",
		stderr: "pipe",
	});
	try {
		const code = await Promise.race([child.exited, Bun.sleep(3_000).then(() => -1)]);
		expect(code).toBe(0);
		expect(await new Response(child.stderr).text()).toBe("");
	} finally {
		if (child.exitCode === null) child.kill();
	}
});
