import { describe, expect, it } from "bun:test";
import {
	BMS_STATION_REF,
	formatSatelliteRef,
	isBmsStationRef,
	isSatelliteToolName,
	parseSatelliteRef,
	resolveClientToolTarget,
	satelliteNameFromBasename,
} from "../satellite-ref";

describe("parseSatelliteRef", () => {
	it("accepts name@host and trims", () => {
		expect(parseSatelliteRef(" bound@7cf34dd659c0 ")).toEqual({
			name: "bound",
			host: "7cf34dd659c0",
		});
		expect(parseSatelliteRef("bound@MSI")).toEqual({ name: "bound", host: "MSI" });
	});

	it("rejects unqualified, malformed, and non-string refs", () => {
		for (const raw of [
			"bound",
			"bms",
			"satellite",
			"",
			"@MSI",
			"bound@",
			"a@b@c",
			"bad name@h",
			"a@b c",
			3,
			null,
		]) {
			expect(parseSatelliteRef(raw)).toBeNull();
		}
	});

	it("round-trips through formatSatelliteRef", () => {
		expect(formatSatelliteRef({ name: "w2-m1", host: "MSI" })).toBe("w2-m1@MSI");
	});

	it("keeps bms disjoint from satellite refs", () => {
		expect(isBmsStationRef(BMS_STATION_REF)).toBe(true);
		expect(isBmsStationRef(" bms ")).toBe(true);
		expect(parseSatelliteRef(BMS_STATION_REF)).toBeNull();
		expect(isBmsStationRef("bms@MSI")).toBe(false);
	});
});

describe("satelliteNameFromBasename", () => {
	it("keeps valid basenames and sanitizes the rest", () => {
		expect(satelliteNameFromBasename("bound")).toBe("bound");
		expect(satelliteNameFromBasename("my repo!")).toBe("my-repo");
		expect(satelliteNameFromBasename("")).toBe("boundless");
		expect(satelliteNameFromBasename("x".repeat(80))).toHaveLength(64);
	});
});

describe("resolveClientToolTarget", () => {
	it("reads target for ordinary tools", () => {
		expect(resolveClientToolTarget("boundless_read", { target: "bound@MSI" })).toEqual({
			ok: true,
			ref: "bound@MSI",
		});
	});

	it("rejects a missing or unqualified target with no fallback", () => {
		const missing = resolveClientToolTarget("boundless_bash", { command: "ls" });
		expect(missing.ok).toBe(false);
		if (!missing.ok) expect(missing.error).toContain('missing required "target"');
		const bare = resolveClientToolTarget("boundless_bash", { target: "satellite" });
		expect(bare.ok).toBe(false);
		if (!bare.ok) expect(bare.error).toContain("name@host");
	});

	it("routes copy to the source satellite, else the target satellite", () => {
		expect(
			resolveClientToolTarget("boundless_copy", { source: "a@h1", target: "bms" }),
		).toMatchObject({ ok: true, ref: "a@h1", copy: { source: "a@h1", target: "bms" } });
		expect(
			resolveClientToolTarget("boundless_copy", { source: "bms", target: "b@h2" }),
		).toMatchObject({ ok: true, ref: "b@h2" });
		expect(
			resolveClientToolTarget("boundless_copy", { source: "a@h1", target: "b@h2" }),
		).toMatchObject({ ok: true, ref: "a@h1", copy: { source: "a@h1", target: "b@h2" } });
	});

	it("rejects bms → bms and legacy station names for copy", () => {
		expect(resolveClientToolTarget("boundless_copy", { source: "bms", target: "bms" }).ok).toBe(
			false,
		);
		expect(
			resolveClientToolTarget("boundless_copy", { source: "main", target: "satellite" }).ok,
		).toBe(false);
	});

	it("classifies satellite tool names", () => {
		expect(isSatelliteToolName("boundless_pwsh")).toBe(true);
		expect(isSatelliteToolName("boundless_mcp_github_x")).toBe(true);
		expect(isSatelliteToolName("query")).toBe(false);
	});
});
