import { describe, expect, it } from "bun:test";
import { normalizeReleaseVersion } from "../generate-build-info";

describe("normalizeReleaseVersion", () => {
	it("resolves an unset or blank value to dev", () => {
		expect(normalizeReleaseVersion()).toBe("dev");
		expect(normalizeReleaseVersion(undefined)).toBe("dev");
		expect(normalizeReleaseVersion("")).toBe("dev");
		expect(normalizeReleaseVersion("   ")).toBe("dev");
	});

	it("strips a leading v", () => {
		expect(normalizeReleaseVersion("v0.0.274")).toBe("0.0.274");
	});

	it("passes a bare semver through", () => {
		expect(normalizeReleaseVersion("0.0.274")).toBe("0.0.274");
		expect(normalizeReleaseVersion("10.20.30")).toBe("10.20.30");
	});

	it("accepts a prerelease suffix", () => {
		expect(normalizeReleaseVersion("v1.2.3-rc.1")).toBe("1.2.3-rc.1");
		expect(normalizeReleaseVersion("1.2.3-test-dispatch")).toBe("1.2.3-test-dispatch");
	});

	it("trims surrounding whitespace", () => {
		expect(normalizeReleaseVersion(" v0.0.274\n")).toBe("0.0.274");
	});

	it("throws on a malformed version", () => {
		for (const bad of ["abc", "v", "1.2", "1.2.3.4", "vv1.2.3", "1.2.3-", "1.2.3+build", "main"]) {
			expect(() => normalizeReleaseVersion(bad)).toThrow(/Invalid BOUND_RELEASE_VERSION/);
		}
	});
});
