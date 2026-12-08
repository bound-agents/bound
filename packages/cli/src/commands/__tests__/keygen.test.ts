import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { runKeygen } from "../keygen.js";

describe("boundctl keygen PSK guidance (#427)", () => {
	let root: string;
	let configDir: string;
	let lines: string[];
	let logSpy: ReturnType<typeof spyOn<Console, "log">>;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "bound-keygen-"));
		configDir = join(root, "config");
		mkdirSync(configDir, { recursive: true });
		lines = [];
		logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			lines.push(args.map(String).join(" "));
		});
	});

	afterEach(async () => {
		logSpy.mockRestore();
		await cleanupTmpDir(root);
	});

	it("--psk prints the key once and explains both ends must agree", async () => {
		await runKeygen({ psk: true, configDir });
		const value = readFileSync(join(root, "data", "host.psk"), "utf-8").trim();
		const out = lines.join("\n");
		expect(out.split(value).length - 1).toBe(1);
		expect(out).toContain("PSK policy: both ends must hold the same key");
		expect(out).toContain("boundctl config reload psk");
		expect(out).toContain("boundctl sync-status");
	});

	it("keypair generation states the suite and the optional PSK policy", async () => {
		await runKeygen({ configDir });
		const out = lines.join("\n");
		expect(out).toContain("Sync crypto suite: mlkem1024-mldsa87");
		expect(out).toContain("Pre-shared key: optional, off unless configured");
		expect(out).toContain("boundctl keygen --psk");
	});
});
