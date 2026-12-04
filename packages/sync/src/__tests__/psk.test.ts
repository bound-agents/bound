import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pskSchema } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { buildPskMap, generateLocalPsk, LOCAL_PSK_FILE, loadLocalPsk } from "../psk.js";

const dirs: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "bound-psk-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of dirs.splice(0)) cleanupTmpDirSync(dir);
});

describe("host.psk", () => {
	it("generates a 0600 base64 32-byte key, loads it, and refuses to overwrite", () => {
		const dir = tempDir();
		expect(loadLocalPsk(dir)).toBeNull();
		const encoded = generateLocalPsk(dir);
		const path = join(dir, LOCAL_PSK_FILE);
		expect(readFileSync(path, "utf-8").trim()).toBe(encoded);
		if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
		const loaded = loadLocalPsk(dir);
		expect(loaded?.length).toBe(32);
		expect(Buffer.from(loaded as Uint8Array).toString("base64")).toBe(encoded);
		expect(() => generateLocalPsk(dir)).toThrow(/already exists/);
	});

	it("rejects a malformed or group-readable host.psk", () => {
		const dir = tempDir();
		const path = join(dir, LOCAL_PSK_FILE);
		writeFileSync(path, Buffer.alloc(16).toString("base64"), { mode: 0o600 });
		expect(() => loadLocalPsk(dir)).toThrow(/exactly 32 bytes/);
		if (process.platform !== "win32") {
			writeFileSync(path, Buffer.alloc(32).toString("base64"));
			chmodSync(path, 0o644);
			expect(() => loadLocalPsk(dir)).toThrow(/chmod 600/);
		}
	});
});

describe("psk.json and the PSK map", () => {
	it("pskSchema accepts 32-byte base64 values and rejects anything else", () => {
		const good = Buffer.alloc(32, 7).toString("base64");
		expect(pskSchema.safeParse({ peers: { s1: good } }).success).toBe(true);
		expect(
			pskSchema.safeParse({ peers: { s1: Buffer.alloc(31).toString("base64") } }).success,
		).toBe(false);
		expect(pskSchema.safeParse({ peers: { s1: "not base64!" } }).success).toBe(false);
		expect(pskSchema.safeParse({ peers: {}, extra: 1 }).success).toBe(false);
	});

	it("merges psk.json peers with the spoke's host.psk under the hub site id", () => {
		const peer = Buffer.alloc(32, 1).toString("base64");
		const local = new Uint8Array(32).fill(2);
		const map = buildPskMap({
			config: { peers: { spoke: peer } },
			localPsk: local,
			hubSiteId: "hub",
		});
		expect([...map.keys()].sort()).toEqual(["hub", "spoke"]);
		expect(map.get("hub")).toEqual(local);
		expect(buildPskMap({ localPsk: local }).size).toBe(0);
	});
});
