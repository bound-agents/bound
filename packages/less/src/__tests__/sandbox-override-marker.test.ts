import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	recordSandboxOverride,
	resetSandboxOverrideNotice,
	takeResetSandboxOverride,
} from "../tools/sandbox-override-marker";

/**
 * The `/sandbox` override is session-scoped and never rehydrated (#532), but a
 * restart must not drop it silently (#763). A per-thread marker records that an
 * override was active; the next session on that thread takes it and warns.
 */
describe("sandbox override reset marker", () => {
	let configDir: string;

	beforeEach(() => {
		configDir = mkdtempSync(join(tmpdir(), "sbo-marker-"));
	});

	afterEach(() => {
		cleanupTmpDirSync(configDir);
	});

	it("returns null when no override was recorded for the thread", () => {
		expect(takeResetSandboxOverride(configDir, "thread-a")).toBeNull();
	});

	it("takes a recorded override once and removes the marker", () => {
		recordSandboxOverride(configDir, "thread-a", { mode: "off" });
		expect(takeResetSandboxOverride(configDir, "thread-a")).toEqual({ mode: "off" });
		expect(takeResetSandboxOverride(configDir, "thread-a")).toBeNull();
	});

	it("records the latest override and keys markers by thread", () => {
		recordSandboxOverride(configDir, "thread-a", { mode: "off" });
		recordSandboxOverride(configDir, "thread-a", { mode: "allow", writablePaths: ["/x"] });
		expect(takeResetSandboxOverride(configDir, "thread-b")).toBeNull();
		expect(takeResetSandboxOverride(configDir, "thread-a")).toEqual({
			mode: "allow",
			writablePaths: ["/x"],
		});
	});

	it("clearing the override (back to default) removes the marker", () => {
		recordSandboxOverride(configDir, "thread-a", { mode: "off" });
		recordSandboxOverride(configDir, "thread-a", undefined);
		expect(takeResetSandboxOverride(configDir, "thread-a")).toBeNull();
	});

	it("never records the draft key or a thread id that could escape the marker dir", () => {
		recordSandboxOverride(configDir, "", { mode: "off" });
		recordSandboxOverride(configDir, "../escape", { mode: "off" });
		expect(existsSync(join(configDir, "escape.json"))).toBe(false);
		expect(takeResetSandboxOverride(configDir, "")).toBeNull();
		expect(takeResetSandboxOverride(configDir, "../escape")).toBeNull();
	});

	it("treats a malformed marker as no override and removes it", () => {
		mkdirSync(join(configDir, "sandbox-overrides"), { recursive: true });
		const file = join(configDir, "sandbox-overrides", "thread-a.json");
		writeFileSync(file, "{not json");
		expect(takeResetSandboxOverride(configDir, "thread-a")).toBeNull();
		expect(existsSync(file)).toBe(false);
	});

	it("never throws when the config dir cannot be written", () => {
		const blocked = join(configDir, "file-not-dir");
		writeFileSync(blocked, "");
		expect(() => recordSandboxOverride(blocked, "thread-a", { mode: "off" })).not.toThrow();
		expect(takeResetSandboxOverride(blocked, "thread-a")).toBeNull();
	});

	it("names the reset override and the command that restores it", () => {
		const off = resetSandboxOverrideNotice({ mode: "off" });
		expect(off).toContain("/sandbox off");
		expect(off.toLowerCase()).toContain("reset");
		const allow = resetSandboxOverrideNotice({ mode: "allow", writablePaths: ["/a", "/b"] });
		expect(allow).toContain("/sandbox allow /a");
		expect(allow).toContain("/sandbox allow /b");
	});
});
