/**
 * One-shot AWS shared-config cache bust. The load-bearing behavior: a single
 * `markAwsCredentialCacheStale()` causes exactly the NEXT credential resolution
 * to pass `ignoreCache: true` (which re-seeds the smithy ini cache), and every
 * resolution after that goes back to the cache until the next mark.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createLogger, resetLogger, resolveLogDir } from "@bound/shared";
import {
	classifyRouteError,
	isConnectionLevelError,
	isRouteFailure,
	isTransientLLMError,
} from "../../../loop/src/error-classification";
import { mapError } from "../bridge/errors";
import {
	type AwsCredentialProviderFactories,
	consumeAwsCredentialCacheBust,
	markAwsCredentialCacheStale,
	resolveAwsCredentials,
} from "../drivers/aws-credential-cache";

// Drain any pending bust left by a prior test so the flag starts clean.
beforeEach(() => {
	consumeAwsCredentialCacheBust();
});

describe("consumeAwsCredentialCacheBust — one-shot semantics", () => {
	it("returns false when no bust is pending", () => {
		expect(consumeAwsCredentialCacheBust()).toBe(false);
	});

	it("returns true exactly once after a mark, then false", () => {
		markAwsCredentialCacheStale();
		expect(consumeAwsCredentialCacheBust()).toBe(true);
		expect(consumeAwsCredentialCacheBust()).toBe(false);
		expect(consumeAwsCredentialCacheBust()).toBe(false);
	});

	it("collapses multiple marks before a consume into a single bust", () => {
		markAwsCredentialCacheStale();
		markAwsCredentialCacheStale();
		markAwsCredentialCacheStale();
		expect(consumeAwsCredentialCacheBust()).toBe(true);
		expect(consumeAwsCredentialCacheBust()).toBe(false);
	});
});

// Build injectable factories that record the `ignoreCache` each call saw and
// return static creds, so we can assert the hand-off without touching disk.
function recordingFactories(): {
	factories: AwsCredentialProviderFactories;
	iniCalls: Array<boolean | undefined>;
	chainCalls: Array<boolean | undefined>;
} {
	const iniCalls: Array<boolean | undefined> = [];
	const chainCalls: Array<boolean | undefined> = [];
	const creds = {
		accessKeyId: "AKIA",
		secretAccessKey: "secret",
		sessionToken: "token",
	};
	const factories = {
		fromIni: ((init?: { ignoreCache?: boolean }) => {
			iniCalls.push(init?.ignoreCache);
			return async () => creds;
		}) as unknown as AwsCredentialProviderFactories["fromIni"],
		fromNodeProviderChain: ((init?: { ignoreCache?: boolean }) => {
			chainCalls.push(init?.ignoreCache);
			return async () => creds;
		}) as unknown as AwsCredentialProviderFactories["fromNodeProviderChain"],
	};
	return { factories, iniCalls, chainCalls };
}

describe("resolveAwsCredentials — bust hand-off", () => {
	it("passes ignoreCache:true to fromIni only on the resolution after a mark", async () => {
		const { factories, iniCalls } = recordingFactories();

		// No bust pending: cached read.
		await resolveAwsCredentials("test-profile", factories);
		expect(iniCalls).toEqual([false]);

		// Mark stale → next resolution re-reads, the one after is cached again.
		markAwsCredentialCacheStale();
		await resolveAwsCredentials("test-profile", factories);
		await resolveAwsCredentials("test-profile", factories);
		expect(iniCalls).toEqual([false, true, false]);
	});

	it("routes profile-less resolution through the node chain and honors the bust there too", async () => {
		const { factories, iniCalls, chainCalls } = recordingFactories();

		markAwsCredentialCacheStale();
		await resolveAwsCredentials(undefined, factories);
		await resolveAwsCredentials(undefined, factories);

		expect(iniCalls).toEqual([]);
		expect(chainCalls).toEqual([true, false]);
	});

	it("returns the bare credential triple the AI SDK / SigV4 fetch expects", async () => {
		const { factories } = recordingFactories();
		const out = await resolveAwsCredentials("test-profile", factories);
		expect(out).toEqual({
			accessKeyId: "AKIA",
			secretAccessKey: "secret",
			sessionToken: "token",
		});
	});
});

describe("resolveAwsCredentials — safe diagnostics", () => {
	const command = "./synthetic-helper --profile fixture-private";
	const stderr = "synthetic private metadata";

	it.each([
		[
			"helper stderr",
			"test-profile",
			"Command failed",
			"getaddrinfo ENOTFOUND",
			undefined,
			"network fault: fetch failed",
		],
		[
			"nested errno",
			undefined,
			"Command failed",
			"",
			"ETIMEDOUT",
			"network fault: socket hang up or request timed out",
		],
		[
			"ordinary failure",
			"test-profile",
			"Command failed",
			"",
			undefined,
			"no network fault detected",
		],
		[
			"coded non-network failure",
			undefined,
			"fetch failed",
			"",
			"CERT_HAS_EXPIRED",
			"no network fault detected",
		],
	] as const)(
		"sanitizes %s before mapping and logging",
		async (scenario, profile, prefix, signal, code, classification) => {
			const cause = Object.assign(new Error(stderr), { code, stderr });
			const raw = Object.assign(
				new Error(`${prefix}: ${command}\n${signal} ${stderr}`, { cause }),
				{
					cmd: command,
					stderr,
					originalError: cause,
				},
			);
			const reject = async () => {
				throw raw;
			};
			const error = await resolveAwsCredentials(profile, {
				fromIni: () => reject,
				fromNodeProviderChain: () => reject,
			}).catch((error: unknown) => error);
			expect(error).toBeInstanceOf(Error);
			const safe = error as Error;
			expect(safe.cause).toBeUndefined();
			expect(safe).not.toHaveProperty("originalError");
			expect(safe.message).toBe(`AWS credential refresh failed (${classification})`);

			const mapped = mapError(new Error("Request failed", { cause: safe }), "bedrock");
			expect(mapped.message).toContain(safe.message);
			const transient = classification !== "no network fault detected";
			for (const reported of [safe, mapped]) {
				expect(isTransientLLMError(reported)).toBe(transient);
				expect(isConnectionLevelError(reported)).toBe(
					classification === "network fault: fetch failed",
				);
				expect(classifyRouteError(reported)).toBe(transient ? "transport" : "server");
				expect(isRouteFailure(reported)).toBe(true);
			}
			const previousLevel = process.env.LOG_LEVEL;
			const previousStderr = process.env.BOUND_LOG_STDERR;
			try {
				process.env.LOG_LEVEL = "error";
				process.env.BOUND_LOG_STDERR = "0";
				resetLogger();
				const label = `Credential refresh regression: ${scenario}`;
				createLogger("llm", "credentials-test").error(label, {
					err: mapped,
					credentialError: safe,
				});
				const line = readFileSync(join(resolveLogDir(), "bound.log"), "utf8")
					.trimEnd()
					.split("\n")
					.at(-1);
				expect(line).toContain(label);
				expect(line).toContain(safe.message);
				for (const text of [safe.stack, mapped.message, line]) {
					expect(text).not.toContain(command);
					expect(text).not.toContain(stderr);
				}
			} finally {
				if (previousLevel === undefined) delete process.env.LOG_LEVEL;
				else process.env.LOG_LEVEL = previousLevel;
				if (previousStderr === undefined) delete process.env.BOUND_LOG_STDERR;
				else process.env.BOUND_LOG_STDERR = previousStderr;
				resetLogger();
			}
		},
	);

	it("also sanitizes a synchronous factory throw", async () => {
		await expect(
			resolveAwsCredentials(undefined, {
				...recordingFactories().factories,
				fromNodeProviderChain: () => {
					throw new Error(`Command failed: ${command}\n${stderr}`);
				},
			}),
		).rejects.toThrow("AWS credential refresh failed (no network fault detected)");
	});
});
