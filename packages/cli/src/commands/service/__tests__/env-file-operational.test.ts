import { describe, expect, it } from "bun:test";
import { SERVICE_ENV_OPERATIONAL_KEYS } from "@bound/shared";
import { planOperationalEnvChange } from "../env-file";

describe("planOperationalEnvChange (#654)", () => {
	it("accepts allowlisted keys with values the daemon parses", () => {
		const r = planOperationalEnvChange({
			set: [
				"BOUND_MEMORY_LOG_MS=30000",
				"BOUND_HEAP_SNAPSHOT_DIR=/var/tmp/snaps",
				"BOUND_HEAP_SNAPSHOT_RSS_MB=1024",
				"BOUND_LOG_MAX_SIZE=50M",
			],
			unset: [],
		});
		expect(r.ok && [...r.value.set]).toEqual([
			["BOUND_MEMORY_LOG_MS", "30000"],
			["BOUND_HEAP_SNAPSHOT_DIR", "/var/tmp/snaps"],
			["BOUND_HEAP_SNAPSHOT_RSS_MB", "1024"],
			["BOUND_LOG_MAX_SIZE", "50M"],
		]);
		expect(planOperationalEnvChange({ set: [], unset: ["BOUND_MEMORY_LOG_MS"] })).toEqual({
			ok: true,
			value: { set: new Map(), unset: ["BOUND_MEMORY_LOG_MS"] },
		});
		expect(planOperationalEnvChange({ set: ["BOUND_LOG_MAX_SIZE=0"], unset: [] }).ok).toBe(true);
		expect(
			planOperationalEnvChange({ set: ["BOUND_HEAP_SNAPSHOT_DIR=C:\\snaps"], unset: [] }).ok,
		).toBe(true);
	});

	it("allowlists exactly the four operational keys", () => {
		expect([...SERVICE_ENV_OPERATIONAL_KEYS].sort()).toEqual([
			"BOUND_HEAP_SNAPSHOT_DIR",
			"BOUND_HEAP_SNAPSHOT_RSS_MB",
			"BOUND_LOG_MAX_SIZE",
			"BOUND_MEMORY_LOG_MS",
		]);
	});

	it("refuses keys outside the allowlist without echoing the key or value", () => {
		for (const entry of [
			"OPENAI_API_KEY=sk-secret",
			"PATH=/tmp/evil",
			"BOUND_SUPERVISED=0",
			"WEB_PORT=1",
			"bound_memory_log_ms=1",
			"sk-x=1",
		]) {
			const r = planOperationalEnvChange({ set: [entry], unset: [] });
			expect(r.ok).toBe(false);
			expect(!r.ok && r.error).toContain("may not change");
			expect(!r.ok && r.error).not.toContain(entry.slice(0, entry.indexOf("=")));
			expect(!r.ok && r.error).not.toContain(entry.slice(entry.indexOf("=") + 1));
		}
		const unset = planOperationalEnvChange({ set: [], unset: ["OPENAI_API_KEY"] });
		expect(!unset.ok && unset.error).toContain("may not change");
		expect(!unset.ok && unset.error).not.toContain("OPENAI_API_KEY");
	});

	it("never echoes a token-shaped entry pasted into set or unset", () => {
		for (const change of [
			{ set: ["ghp_abc123SECRET"], unset: [] },
			{ set: ["ghp_abc123SECRET=1"], unset: [] },
			{ set: [], unset: ["ghp_abc123SECRET"] },
			{ set: [], unset: ["ghp_abc-123SECRET"] },
		]) {
			const r = planOperationalEnvChange(change);
			expect(r.ok).toBe(false);
			expect(!r.ok && r.error).not.toContain("abc");
			expect(!r.ok && r.error).not.toContain("SECRET");
		}
	});

	it("rejects malformed values, naming the key but never the value", () => {
		for (const entry of [
			"BOUND_MEMORY_LOG_MS=nope",
			"BOUND_MEMORY_LOG_MS=0",
			"BOUND_MEMORY_LOG_MS=-5",
			"BOUND_MEMORY_LOG_MS=",
			"BOUND_HEAP_SNAPSHOT_RSS_MB=1.5",
			"BOUND_HEAP_SNAPSHOT_DIR=relative/dir",
			"BOUND_HEAP_SNAPSHOT_DIR= /lead",
			"BOUND_LOG_MAX_SIZE=lots",
			"BOUND_MEMORY_LOG_MS=1\nOPENAI_API_KEY=x",
		]) {
			const r = planOperationalEnvChange({ set: [entry], unset: [] });
			expect(r.ok).toBe(false);
			expect(!r.ok && r.error).toMatch(/^BOUND_[A-Z_]+ must be /);
		}
	});

	it("rejects empty changes, bare keys, and duplicates", () => {
		expect(planOperationalEnvChange({ set: [], unset: [] }).ok).toBe(false);
		const bare = planOperationalEnvChange({ set: ["BOUND_MEMORY_LOG_MS"], unset: [] });
		expect(!bare.ok && bare.error).toContain("needs a value");
		const dup = planOperationalEnvChange({
			set: ["BOUND_MEMORY_LOG_MS=1"],
			unset: ["BOUND_MEMORY_LOG_MS"],
		});
		expect(!dup.ok && dup.error).toContain("more than once");
		const dup2 = planOperationalEnvChange({
			set: ["BOUND_MEMORY_LOG_MS=1", "BOUND_MEMORY_LOG_MS=2"],
			unset: [],
		});
		expect(dup2.ok).toBe(false);
	});
});
