import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { claimPidFile } from "../pid-claim.js";

const STALE_PID = 999_999;
const modulePath = join(import.meta.dir, "..", "pid-claim.ts");

let dir: string;
let pidFile: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pid-claim-"));
	pidFile = join(dir, "bound.pid");
});

afterEach(() => cleanupTmpDirSync(dir));

/** Another start: claims in its own process, treating only STALE_PID as dead. */
function contender(busyTimeoutMs: number, waitForInput: boolean): string[] {
	const script = `
		const { claimPidFile } = await import(${JSON.stringify(modulePath)});
		if (${waitForInput}) {
			console.log("ready");
			await Bun.stdin.text();
		}
		try {
			claimPidFile(${JSON.stringify(pidFile)}, {
				isAlive: (pid) => pid !== ${STALE_PID},
				busyTimeoutMs: ${busyTimeoutMs},
			});
			console.log("claimed " + process.pid);
		} catch (error) {
			console.log("refused " + error.message);
		}
	`;
	return [process.execPath, "-e", script];
}

describe("claimPidFile", () => {
	it("refuses a second start that arrives while a stale PID is being replaced", () => {
		writeFileSync(pidFile, String(STALE_PID));
		let second = "";
		claimPidFile(pidFile, {
			isAlive: () => {
				// The first start has read the stale PID but not yet replaced it.
				second = Bun.spawnSync(contender(0, false)).stdout.toString();
				return false;
			},
		});
		expect(second).toStartWith("refused");
		expect(readFileSync(pidFile, "utf8")).toBe(String(process.pid));
	});

	for (const stale of [true, false]) {
		it(`lets exactly one of several simultaneous starts proceed ${stale ? "over a stale PID" : "with no PID file"}`, async () => {
			if (stale) writeFileSync(pidFile, String(STALE_PID));
			const children = Array.from({ length: 4 }, () =>
				Bun.spawn(contender(5000, true), { stdin: "pipe", stdout: "pipe" }),
			);
			const readers = children.map((child) => child.stdout.getReader());
			const decode = (chunk: { value?: Uint8Array }) => new TextDecoder().decode(chunk.value);
			for (const reader of readers) expect(decode(await reader.read())).toContain("ready");
			for (const child of children) child.stdin.end();
			const results = await Promise.all(readers.map(async (reader) => decode(await reader.read())));
			await Promise.all(children.map((child) => child.exited));

			const winners = results.filter((result) => result.startsWith("claimed"));
			expect(winners).toHaveLength(1);
			expect(results.filter((result) => result.startsWith("refused"))).toHaveLength(3);
			expect(`claimed ${readFileSync(pidFile, "utf8")}`).toBe(String(winners[0]).trim());
		}, 20_000);
	}

	it("refuses a live owner and leaves its PID file alone", () => {
		writeFileSync(pidFile, "4242");
		expect(() => claimPidFile(pidFile, { isAlive: () => true })).toThrow(/pid 4242.*already using/);
		expect(readFileSync(pidFile, "utf8")).toBe("4242");
	});

	it("replaces its own PID, as after a container restart, and unreadable content", () => {
		for (const content of [String(process.pid), "not-a-number", ""]) {
			writeFileSync(pidFile, content);
			claimPidFile(pidFile, { isAlive: () => true });
			expect(readFileSync(pidFile, "utf8")).toBe(String(process.pid));
		}
	});

	it("can claim again after a start was refused", () => {
		writeFileSync(pidFile, "4242");
		expect(() => claimPidFile(pidFile, { isAlive: () => true })).toThrow();
		claimPidFile(pidFile, { isAlive: () => false });
		expect(existsSync(pidFile)).toBe(true);
		expect(readFileSync(pidFile, "utf8")).toBe(String(process.pid));
	});
});
