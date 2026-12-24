/**
 * One-shot bust of the AWS shared-config (`~/.aws/config` + `~/.aws/credentials`)
 * cache.
 *
 * `@smithy/shared-ini-file-loader`'s `readFile` memoizes each parsed ini file in
 * a module-level `filePromises` map for the lifetime of the process: once a
 * profile is read, edits to the file on disk are invisible until restart. That
 * bit us when a profile was added to `~/.aws/config` and a running bound picked
 * up the model-backend change on SIGHUP but kept resolving credentials against
 * the stale, pre-edit profile set.
 *
 * The loader does expose a lever: passing `ignoreCache: true` to `fromIni` /
 * `fromNodeProviderChain` threads down to `readFile`, where the branch is
 *
 *     if (!filePromises[path] || options?.ignoreCache) {
 *         filePromises[path] = fsReadFile(path, "utf8");
 *     }
 *
 * — note it re-ASSIGNS `filePromises[path]` with the fresh read, so a single
 * `ignoreCache: true` resolution does not merely bypass the cache for that one
 * call: it re-seeds it. Every subsequent cached resolution then sees the new
 * file. That makes a true one-shot bust possible — re-read exactly once after a
 * config reload, then fall back to the cache — instead of paying a disk read on
 * every credential resolution.
 *
 * The flag is process-global because the smithy cache is process-global: there
 * is one `filePromises` map shared across every driver instance, so one bust
 * re-seeds it for all of them.
 */

import { fromIni, fromNodeProviderChain } from "@aws-sdk/credential-providers";

let bustPending = false;

/**
 * Mark the AWS shared-config cache stale. The next credential resolution (and
 * only the next) will re-read the ini files from disk, re-seeding the smithy
 * cache. Idempotent: multiple marks before a resolution collapse to one re-read.
 * Wired to config reload (SIGHUP) in the CLI start command.
 */
export function markAwsCredentialCacheStale(): void {
	bustPending = true;
}

/**
 * Consume the pending bust. Returns `true` exactly once per `markAwsCredentialCacheStale()`,
 * resetting the flag so the read after the re-seed goes back to the cache.
 * Exported for tests; production callers go through `resolveAwsCredentials`.
 */
export function consumeAwsCredentialCacheBust(): boolean {
	if (bustPending) {
		bustPending = false;
		return true;
	}
	return false;
}

/** Provider factories, injectable so tests can assert the `ignoreCache` hand-off without touching disk. */
export interface AwsCredentialProviderFactories {
	fromIni: typeof fromIni;
	fromNodeProviderChain: typeof fromNodeProviderChain;
}

const defaultFactories: AwsCredentialProviderFactories = {
	fromIni,
	fromNodeProviderChain,
};

const CONNECTION_SIGNAL =
	/\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ECONNABORTED|ENETUNREACH|EHOSTUNREACH|EPIPE)\b/;
const STALL_SIGNAL =
	/\b(?:ETIMEDOUT|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)\b/;

function credentialFailure(error: unknown): Error {
	let connection = false;
	let stall = false;
	let hasCode = false;
	let textConnection = false;
	let textStall = false;
	let current = error;
	for (let depth = 0; depth < 6 && current !== undefined && current !== null; depth++) {
		const link =
			typeof current === "object"
				? (current as {
						code?: unknown;
						message?: unknown;
						cause?: unknown;
						originalError?: unknown;
					})
				: { message: current };
		if (typeof link.code === "string" && /^[A-Z][A-Z0-9_]+$/.test(link.code)) {
			hasCode = true;
			connection ||= CONNECTION_SIGNAL.test(link.code);
			stall ||= STALL_SIGNAL.test(link.code);
		}
		if (typeof link.message === "string") {
			// credential_process folds exec's stderr into the message after the command line.
			const newline = link.message.indexOf("\n");
			const text = link.message.startsWith("Command failed:")
				? newline === -1
					? ""
					: link.message.slice(newline + 1)
				: link.message;
			textConnection ||=
				CONNECTION_SIGNAL.test(text) || /\b(?:fetch failed|getaddrinfo)\b/.test(text);
			textStall ||=
				STALL_SIGNAL.test(text) ||
				/\b(?:timed out|http2|socket hang up|socket connection was closed)\b/.test(text);
		}
		current = link.cause ?? link.originalError;
	}
	// Use fixed retry markers: the Converse SDK copies only .message when it
	// wraps a credential rejection. Do not attach the original error as a cause.
	const classification = (hasCode ? connection : textConnection)
		? "network fault: fetch failed"
		: (hasCode ? stall : textStall)
			? "network fault: socket hang up or request timed out"
			: "no network fault detected";
	return new Error(`AWS credential refresh failed (${classification})`);
}

/**
 * Resolve AWS credentials for an optional profile, honoring a pending one-shot
 * cache bust. With a `profile` set, uses `fromIni` (SSO / sts:AssumeRole / MFA);
 * without one, falls back to the node provider chain (env / SSO cache / instance
 * roles). When a bust is pending, passes `ignoreCache: true` so the ini files are
 * re-read and the smithy cache re-seeded; otherwise resolves against the cache.
 *
 * Returns the bare credential triple the AI SDK / SigV4 fetch expects.
 */
export async function resolveAwsCredentials(
	profile: string | undefined,
	factories: AwsCredentialProviderFactories = defaultFactories,
): Promise<{
	accessKeyId: string;
	secretAccessKey: string;
	sessionToken: string | undefined;
}> {
	const ignoreCache = consumeAwsCredentialCacheBust();
	try {
		const provider = profile
			? factories.fromIni({ profile, ignoreCache })
			: factories.fromNodeProviderChain({ ignoreCache });
		const creds = await provider();
		return {
			accessKeyId: creds.accessKeyId,
			secretAccessKey: creds.secretAccessKey,
			sessionToken: creds.sessionToken,
		};
	} catch (error) {
		throw credentialFailure(error);
	}
}
