import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	bmsMcpDataDiskPath,
	bmsMcpRuntimesFor,
	bmsRuntimeScript,
	createBmsMcpHost,
} from "../bms-mcp-host";

type Policy = "allow" | "deny" | { allowedHosts: readonly string[] };

/** A fake executor whose guest has `installed` on PATH; install scripts add to it. */
function runtimeExecutor(installed: Set<string>, log: string[]) {
	let network: Policy = "deny";
	return {
		get network() {
			return network;
		},
		async setNetwork(next: Policy) {
			log.push(`net:${typeof next === "string" ? next : "list"}`);
			network = next;
		},
		warm: true,
		subprocessCount: 0,
		async syncWorkspace() {},
		async exec(script: string) {
			const names = /for r in ([a-z ]*); do/.exec(script)?.[1]?.trim().split(/\s+/) ?? [];
			const missing = names.filter((n) => !installed.has(n));
			if (script.includes("--version")) {
				log.push(`install:${missing.join(",")}@${typeof network === "string" ? network : "list"}`);
				for (const n of missing) installed.add(n);
				return { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false };
			}
			log.push(`check:${missing.join(",")}`);
			return missing.length
				? {
						stdout: `${missing.join("\n")}\n`,
						stderr: "",
						exitCode: 3,
						timedOut: false,
						aborted: false,
					}
				: { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false };
		},
		async spawn() {
			log.push("spawn");
			return { pid: 1 } as never;
		},
		async dispose() {},
	};
}

describe("BMS MCP runtimes (#817)", () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const dir of dirs.splice(0)) cleanupTmpDirSync(dir);
	});

	it("derives runtimes from the declaration and the command", () => {
		expect(bmsMcpRuntimesFor({ command: "bun" })).toEqual(["bun"]);
		expect(bmsMcpRuntimesFor({ command: "/usr/bin/npx" })).toEqual(["node"]);
		expect(bmsMcpRuntimesFor({ command: "python3", runtimes: ["uv"] })).toEqual(["uv"]);
		expect(bmsMcpRuntimesFor({ command: "./server" })).toEqual([]);
		expect(bmsRuntimeScript(["bun", "x;rm"], false)).toContain("for r in bun; do");
	});

	it("installs a missing runtime once under the host policy, then spawns under the server's", async () => {
		const installed = new Set<string>();
		const log: string[] = [];
		const seen: unknown[] = [];
		const dir = mkdtempSync(join(tmpdir(), "bms-rt-"));
		dirs.push(dir);
		const host = createBmsMcpHost({
			clusterFs: {} as never,
			logger: { warn() {}, info() {}, debug() {} },
			networkPolicy: () => "allow",
			dataDiskDir: dir,
			createExecutor: (options) => {
				seen.push(options.dataDisk);
				return runtimeExecutor(installed, log) as never;
			},
		});
		const booth = { name: "booth", transport: "bms" as const, command: "bun", args: ["server.js"] };
		await host.spawnerFor(booth)();
		expect(seen).toEqual([{ path: bmsMcpDataDiskPath(dir, "booth") }]);
		expect(log).toEqual(["check:bun", "net:allow", "install:bun@allow", "net:deny", "spawn"]);

		// Later spawns find it installed: no install, no network change.
		log.length = 0;
		await host.spawnerFor(booth)();
		expect(log).toEqual(["check:", "spawn"]);

		// Removing the server deletes its data disk.
		const disk = bmsMcpDataDiskPath(dir, "booth");
		writeFileSync(disk, "x");
		await host.release("booth");
		expect(existsSync(disk)).toBe(false);
		await host.dispose();
	});

	it("a failed install fails the spawn and restores the server's policy", async () => {
		const log: string[] = [];
		const host = createBmsMcpHost({
			clusterFs: {} as never,
			logger: { warn() {}, info() {}, debug() {} },
			networkPolicy: () => "allow",
			createExecutor: () => {
				const ex = runtimeExecutor(new Set(), log);
				const check = ex.exec.bind(ex);
				ex.exec = async (script: string) =>
					script.includes("--version")
						? {
								stdout: "",
								stderr: "node: needs libgcc",
								exitCode: 1,
								timedOut: false,
								aborted: false,
							}
						: check(script);
				return ex as never;
			},
		});
		await expect(
			host.spawnerFor({ name: "n", transport: "bms", command: "node" })(),
		).rejects.toThrow("installing runtimes node failed (exit 1): node: needs libgcc");
		expect(log.at(-1)).toBe("net:deny");
		expect(log).not.toContain("spawn");
		await host.dispose();
	});
	it("does not spawn after disposal while runtime preparation is in flight", async () => {
		const checking = Promise.withResolvers<void>();
		const checked = Promise.withResolvers<void>();
		const log: string[] = [];
		const executor = runtimeExecutor(new Set(["bun"]), log);
		const check = executor.exec.bind(executor);
		executor.exec = async (script) => {
			checking.resolve();
			await checked.promise;
			return check(script);
		};
		const host = createBmsMcpHost({
			clusterFs: {} as never,
			logger: { warn() {}, info() {}, debug() {} },
			createExecutor: () => executor as never,
		});
		const spawn = host.spawnerFor({ name: "test", transport: "bms", command: "bun" });
		const inFlight = spawn();
		await checking.promise;
		await host.dispose();
		checked.resolve();
		await expect(inFlight).rejects.toThrow("disposed");
		await expect(spawn()).rejects.toThrow("disposed");
		expect(log).not.toContain("spawn");
	});
});
