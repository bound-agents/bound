import { describe, expect, it } from "bun:test";
import { dirname, join, resolve } from "node:path";
import { isCompiledBinary, resolveServicePaths } from "../paths";

describe("isCompiledBinary", () => {
	it("recognizes the POSIX and Windows bunfs roots", () => {
		expect(isCompiledBinary("/$bunfs/root/bound")).toBe(true);
		expect(isCompiledBinary("B:/~BUN/root/bound.exe")).toBe(true);
	});

	it("rejects a source entry script", () => {
		expect(isCompiledBinary("/repo/packages/cli/src/bound.ts")).toBe(false);
	});

	it("defaults to Bun.main, which is a source file under bun test", () => {
		expect(isCompiledBinary()).toBe(false);
	});
});

describe("resolveServicePaths", () => {
	it("derives every path from an absolute config dir", () => {
		const root = resolve("/srv/bound");
		const p = resolveServicePaths(
			join(root, "config"),
			"/usr/local/bin/bound",
			"/$bunfs/root/bound",
		);
		const data = join(root, "data");
		expect(p).toEqual({
			configDir: join(root, "config"),
			dataDir: data,
			workDir: root,
			execPath: "/usr/local/bin/bound",
			scriptPath: null,
			envFile: join(data, "service.env"),
			stateFile: join(data, "supervisor.json"),
			pidFile: join(data, "bound.pid"),
			serviceLog: join(data, "service.log"),
		});
	});

	it("resolves a relative config dir and keeps the entry script when running from source", () => {
		const p = resolveServicePaths("config", "/usr/bin/bun", "/repo/src/bound.ts");
		expect(p.configDir).toBe(resolve("config"));
		expect(p.workDir).toBe(dirname(resolve("config")));
		expect(p.scriptPath).toBe("/repo/src/bound.ts");
	});

	it("defaults execPath and main to this process", () => {
		const p = resolveServicePaths("config");
		expect(p.execPath).toBe(process.execPath);
		expect(p.scriptPath).toBe(Bun.main);
	});
});
