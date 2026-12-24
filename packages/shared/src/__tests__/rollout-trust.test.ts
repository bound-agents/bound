import { describe, expect, it } from "bun:test";
import { rolloutTrustConfigSchema, serviceConfigSchema } from "../config-schemas";
import { buildReleaseTarget, type ReleaseTarget } from "../rollout";
import {
	checkRolloutTargetTrust,
	DEFAULT_ROLLOUT_TRUST,
	isAllowedDownloadRedirect,
	isValidTrustedPrefix,
	officialReleaseAssetUrl,
	RELEASE_BINARY_ASSETS,
} from "../rollout-trust";

const NOW = new Date("2026-12-24T00:00:00.000Z");
const official = (version = "0.0.334", extra: Partial<ReleaseTarget> = {}): ReleaseTarget => ({
	...buildReleaseTarget({ version }, NOW),
	...extra,
});
const mirror = (version = "0.0.334", extra: Partial<ReleaseTarget> = {}): ReleaseTarget =>
	official(version, {
		artifact_url_template: "https://mirror.example/bound/{tag}/{asset}",
		sha256sums_url: `https://mirror.example/bound/v${version}/SHA256SUMS`,
		...extra,
	});
const MIRROR_TRUST = {
	trusted_url_prefixes: ["https://mirror.example/bound/"],
	allow_downgrade: false,
};

describe("checkRolloutTargetTrust", () => {
	it("accepts a version-only target with no host configuration", () => {
		expect(checkRolloutTargetTrust(official(), DEFAULT_ROLLOUT_TRUST, "0.0.333")).toEqual({
			ok: true,
			value: {},
		});
		// A `v` prefix and the same version (a retry) are fine; a dev build never counts as newer.
		expect(checkRolloutTargetTrust(official("v0.0.334"), DEFAULT_ROLLOUT_TRUST, "0.0.334").ok).toBe(
			true,
		);
		expect(checkRolloutTargetTrust(official(), DEFAULT_ROLLOUT_TRUST, "dev").ok).toBe(true);
	});

	it("covers every published binary asset", () => {
		expect(RELEASE_BINARY_ASSETS).toContain("bound-darwin-arm64");
		expect(RELEASE_BINARY_ASSETS).toContain("boundless-windows-x64.exe");
		expect(RELEASE_BINARY_ASSETS).toHaveLength(12);
	});

	it("refuses another repo, host, or scheme unless the host trusts it", () => {
		const otherRepo = buildReleaseTarget({ version: "0.0.334", repo: "evil/bound" }, NOW);
		const refused = checkRolloutTargetTrust(otherRepo, DEFAULT_ROLLOUT_TRUST, "0.0.333");
		expect(refused.ok).toBe(false);
		if (!refused.ok) expect(refused.error).toContain("untrusted artifact location");
		expect(checkRolloutTargetTrust(mirror(), DEFAULT_ROLLOUT_TRUST, "0.0.333").ok).toBe(false);
		expect(checkRolloutTargetTrust(mirror(), MIRROR_TRUST, "0.0.333").ok).toBe(true);
		// Official binaries with a foreign SHA256SUMS are refused on their own.
		const sums = checkRolloutTargetTrust(
			official("0.0.334", { sha256sums_url: "https://evil.example/SHA256SUMS" }),
			DEFAULT_ROLLOUT_TRUST,
			"0.0.333",
		);
		expect(sums.ok).toBe(false);
		if (!sums.ok) expect(sums.error).toContain("SHA256SUMS location");
		for (const template of [
			"http://mirror.example/bound/{tag}/{asset}",
			"https://user:pw@mirror.example/bound/{tag}/{asset}",
			"https://mirror.example/bound/../../evil/{asset}",
			"https://mirror.example.evil/bound/{asset}",
		]) {
			expect(
				checkRolloutTargetTrust(
					mirror("0.0.334", { artifact_url_template: template }),
					MIRROR_TRUST,
					"0.0.333",
				).ok,
			).toBe(false);
		}
	});

	it("refuses non-release versions and downgrades unless allowed", () => {
		const traversal = official("0.0.334", { version: "../../x" });
		expect(checkRolloutTargetTrust(traversal, DEFAULT_ROLLOUT_TRUST, "0.0.333").ok).toBe(false);
		const down = checkRolloutTargetTrust(official("0.0.300"), DEFAULT_ROLLOUT_TRUST, "0.0.333");
		expect(down.ok).toBe(false);
		if (!down.ok) expect(down.error).toContain("allow_downgrade");
		expect(
			checkRolloutTargetTrust(
				official("0.0.300"),
				{ ...DEFAULT_ROLLOUT_TRUST, allow_downgrade: true },
				"0.0.333",
			).ok,
		).toBe(true);
	});

	it("enforces the host signing key and refuses any other", () => {
		const hostKeyed = { ...MIRROR_TRUST, signing_public_key: "HOSTKEY" };
		// No signature named on the target: the host key still applies, beside SHA256SUMS.
		expect(checkRolloutTargetTrust(mirror(), hostKeyed, "0.0.333")).toEqual({
			ok: true,
			value: {
				signature: {
					url: "https://mirror.example/bound/v0.0.334/SHA256SUMS.sig",
					publicKey: "HOSTKEY",
				},
			},
		});
		const signedSame = mirror("0.0.334", {
			sha256sums_sig_url: "https://mirror.example/bound/sigs/SHA256SUMS.sig",
			signing_public_key: "HOSTKEY",
		});
		const same = checkRolloutTargetTrust(signedSame, hostKeyed, "0.0.333");
		expect(same.ok && same.value.signature?.url).toBe(
			"https://mirror.example/bound/sigs/SHA256SUMS.sig",
		);
		const swapped = mirror("0.0.334", {
			sha256sums_sig_url: "https://mirror.example/bound/SHA256SUMS.sig",
			signing_public_key: "ATTACKERKEY",
		});
		expect(checkRolloutTargetTrust(swapped, hostKeyed, "0.0.333").ok).toBe(false);
		// A target key with no host key is refused rather than trusted on its word.
		const noHostKey = checkRolloutTargetTrust(swapped, MIRROR_TRUST, "0.0.333");
		expect(noHostKey.ok).toBe(false);
		if (!noHostKey.ok) expect(noHostKey.error).toContain("service.rollout.signing_public_key");
		// The signature must also come from a trusted location.
		expect(
			checkRolloutTargetTrust(
				mirror("0.0.334", {
					sha256sums_sig_url: "https://evil.example/SHA256SUMS.sig",
					signing_public_key: "HOSTKEY",
				}),
				hostKeyed,
				"0.0.333",
			).ok,
		).toBe(false);
		// Official release + host key: the signature is expected beside the official SHA256SUMS.
		const off = checkRolloutTargetTrust(
			official(),
			{ ...DEFAULT_ROLLOUT_TRUST, signing_public_key: "HOSTKEY" },
			"0.0.333",
		);
		expect(off.ok && off.value.signature?.url).toBe(
			officialReleaseAssetUrl("0.0.334", "SHA256SUMS.sig"),
		);
	});
});

describe("isAllowedDownloadRedirect", () => {
	const gh = officialReleaseAssetUrl("0.0.334", "SHA256SUMS");
	it("allows same-origin and GitHub's release CDN", () => {
		expect(isAllowedDownloadRedirect(gh, "")).toBe(true);
		expect(isAllowedDownloadRedirect(gh, gh)).toBe(true);
		expect(
			isAllowedDownloadRedirect(
				gh,
				"https://release-assets.githubusercontent.com/github-production-release-asset/1?sig=x",
			),
		).toBe(true);
		expect(
			isAllowedDownloadRedirect("https://m.example/a/SHA256SUMS", "https://m.example/b/SHA256SUMS"),
		).toBe(true);
	});
	it("refuses other hosts and downgrades to http", () => {
		expect(isAllowedDownloadRedirect(gh, "https://evil.example/SHA256SUMS")).toBe(false);
		expect(isAllowedDownloadRedirect(gh, "http://objects.githubusercontent.com/x")).toBe(false);
		expect(
			isAllowedDownloadRedirect(
				"https://m.example/SHA256SUMS",
				"https://cdn.githubusercontent.com/x",
			),
		).toBe(false);
		expect(isAllowedDownloadRedirect(gh, "not a url")).toBe(false);
	});
});

describe("service.rollout config", () => {
	it("defaults to no extra trust and validates prefixes", () => {
		expect(serviceConfigSchema.parse({}).rollout).toBeUndefined();
		expect(rolloutTrustConfigSchema.parse({})).toEqual({
			trusted_url_prefixes: [],
			allow_downgrade: false,
		});
		expect(
			rolloutTrustConfigSchema.safeParse({ trusted_url_prefixes: ["https://m.example/bound/"] })
				.success,
		).toBe(true);
		for (const bad of [
			"http://m.example/",
			"https://m.example/bound",
			"https://u:p@m.example/",
			"https://m.example/?x=1/",
			"https://M.example/",
		]) {
			expect(rolloutTrustConfigSchema.safeParse({ trusted_url_prefixes: [bad] }).success).toBe(
				false,
			);
			expect(isValidTrustedPrefix(bad)).toBe(false);
		}
		expect(rolloutTrustConfigSchema.safeParse({ bogus: true }).success).toBe(false);
	});
});
