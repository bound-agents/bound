/**
 * Host-local trust policy for staged rollouts. A `release.target` replicates to
 * every host and can be written through the web API, so no host installs what
 * it names until this check passes against the host's own configuration
 * (`service.rollout`). By default a target may point only at the official
 * GitHub release for its version; other artifact locations and signing keys
 * need an explicit host-local setting, and a locally configured signing key is
 * always enforced whatever the target says.
 */

import { err, ok, type Result } from "./result.js";
import {
	bareVersion,
	compareSemver,
	DEFAULT_RELEASE_REPO,
	expandArtifactUrl,
	type ReleaseTarget,
} from "./rollout.js";

/** This host's `service.rollout` settings, as the rollout launcher consumes them. */
export interface RolloutTrust {
	/** `https://…/` prefixes this host accepts besides the official release location. */
	trusted_url_prefixes: readonly string[];
	/** Base64 SPKI ML-DSA-87 key; when set, every rollout must carry a valid signature by it. */
	signing_public_key?: string;
	/** Accept a target older than the running version. */
	allow_downgrade: boolean;
}

export const DEFAULT_ROLLOUT_TRUST: RolloutTrust = {
	trusted_url_prefixes: [],
	allow_downgrade: false,
};

const RELEASE_BINARIES = ["bound", "boundctl", "boundless"] as const;
const RELEASE_PLATFORMS = ["darwin-arm64", "linux-amd64", "linux-arm64", "windows-x64"] as const;

/** Every binary asset a release publishes (`bound-linux-amd64`, `boundless-windows-x64.exe`, …). */
export const RELEASE_BINARY_ASSETS: readonly string[] = RELEASE_BINARIES.flatMap((name) =>
	RELEASE_PLATFORMS.map((platform) =>
		platform === "windows-x64" ? `${name}-${platform}.exe` : `${name}-${platform}`,
	),
);

const SIGNATURE_ASSET = "SHA256SUMS.sig";

/** The official download URL of `asset` for release `version`. */
export function officialReleaseAssetUrl(version: string, asset: string): string {
	return `https://github.com/${DEFAULT_RELEASE_REPO}/releases/download/v${bareVersion(version)}/${asset}`;
}

/** What a trusted target installs with: the signature this host requires, if any. */
export interface TrustedRolloutPlan {
	signature?: { url: string; publicKey: string };
}

function parseHttps(raw: string): URL | null {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return null;
	}
	if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
	return url;
}

/** True when `prefix` is a usable trust prefix: an `https` URL without credentials ending in `/`. */
export function isValidTrustedPrefix(prefix: string): boolean {
	const url = parseHttps(prefix);
	return url !== null && url.href === prefix && prefix.endsWith("/") && url.search === "";
}

function urlTrusted(raw: string, official: string, trust: RolloutTrust): Result<void, string> {
	const url = parseHttps(raw);
	if (url === null) return err(`${raw} is not an https URL without credentials`);
	if (url.href === official) return ok(undefined);
	if (trust.trusted_url_prefixes.some((p) => isValidTrustedPrefix(p) && url.href.startsWith(p))) {
		return ok(undefined);
	}
	return err(
		`${url.href} is neither the official release (${official}) nor under a service.rollout.trusted_url_prefixes entry on this host`,
	);
}

/**
 * Decides whether this host may install `target`, before anything is
 * downloaded. Refuses non-release versions, downgrades (unless allowed),
 * URLs outside the official release and the host's trusted prefixes, and any
 * signing key other than the host's own.
 */
export function checkRolloutTargetTrust(
	target: ReleaseTarget,
	trust: RolloutTrust,
	localVersion: string,
): Result<TrustedRolloutPlan, string> {
	if (!/^\d+\.\d+\.\d+$/.test(bareVersion(target.version))) {
		return err(`rollout target version ${target.version} is not a MAJOR.MINOR.PATCH release`);
	}
	if (!trust.allow_downgrade && compareSemver(target.version, localVersion) === -1) {
		return err(
			`rollout target ${target.version} is older than this host's ${localVersion}; set service.rollout.allow_downgrade to permit downgrades`,
		);
	}
	for (const asset of RELEASE_BINARY_ASSETS) {
		const checked = urlTrusted(
			expandArtifactUrl(target.artifact_url_template, target.version, asset),
			officialReleaseAssetUrl(target.version, asset),
			trust,
		);
		if (!checked.ok) return err(`untrusted artifact location: ${checked.error}`);
	}
	const sums = urlTrusted(
		target.sha256sums_url,
		officialReleaseAssetUrl(target.version, "SHA256SUMS"),
		trust,
	);
	if (!sums.ok) return err(`untrusted SHA256SUMS location: ${sums.error}`);

	const localKey = trust.signing_public_key;
	if (target.signing_public_key !== undefined && target.signing_public_key !== localKey) {
		return err(
			localKey === undefined
				? "rollout target names a signing key this host does not trust; set service.rollout.signing_public_key to accept signed rollouts"
				: "rollout target names a signing key other than this host's service.rollout.signing_public_key",
		);
	}
	if (localKey === undefined) return ok({});
	const sigUrl = target.sha256sums_sig_url ?? new URL(SIGNATURE_ASSET, target.sha256sums_url).href;
	const sig = urlTrusted(sigUrl, officialReleaseAssetUrl(target.version, SIGNATURE_ASSET), trust);
	if (!sig.ok) return err(`untrusted SHA256SUMS signature location: ${sig.error}`);
	return ok({ signature: { url: sigUrl, publicKey: localKey } });
}

/**
 * Whether a download that started at `requested` may be served from `final`
 * after redirects: never off `https`, and to another host only for GitHub's
 * release-asset CDN (`*.githubusercontent.com` behind `github.com`).
 */
export function isAllowedDownloadRedirect(requested: string, final: string): boolean {
	if (final === "" || final === requested) return true;
	let from: URL;
	let to: URL;
	try {
		from = new URL(requested);
		to = new URL(final);
	} catch {
		return false;
	}
	if (from.protocol === "https:" && to.protocol !== "https:") return false;
	if (to.username !== "" || to.password !== "") return false;
	if (from.origin === to.origin) return true;
	return (
		from.hostname === "github.com" &&
		to.protocol === "https:" &&
		to.hostname.endsWith(".githubusercontent.com")
	);
}
