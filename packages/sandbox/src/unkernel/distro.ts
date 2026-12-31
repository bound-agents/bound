/**
 * Root filesystem selection for the unkernel executor.
 *
 * The embedded `unkernel.wasm` carries a base initramfs (busybox plus the kw
 * tools) and boots it without any download. unkernel can instead mount a
 * read-only distro image (erofs or ext4, labelled `kwroot`) under an
 * in-memory overlay root and run its init; the guest never writes the image,
 * so it stays byte-identical across boots and processes.
 *
 * - `{ kind: "builtin" }` (the default): the embedded base system, no network,
 *   works offline.
 * - `{ kind: "file", path }`: a local image file. The path must name a
 *   readable regular file.
 * - `{ kind: "named", name }`: an Alpine or Debian image from the unkernel
 *   release matching the installed package, through unkernel's
 *   `fetchDistro()`: downloaded once, checked against the release's
 *   `distros.json` (size and SHA-256), and reused from the cache while it
 *   matches. With `offlineFallback`, a fetch that fails because the network
 *   is unreachable and nothing usable is cached boots `offlineAlternate`
 *   instead when that image is cached (the daemon sets Alpine for a host with
 *   no `sandbox` section), else resolves to `null` and the executor boots the
 *   embedded base system. Either way `onFallback` reports it once, and the
 *   executor keeps that root until it is recreated (a daemon restart).
 */

import { accessSync, constants, statSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import type { FetchDistroOptions } from "unkernel/node";
import { isCompiledUnkernelRuntime, UNKERNEL_DEFAULT_RELEASE_URL } from "./assets.js";

/** Distro images published with each unkernel release. */
export const UNKERNEL_DISTRO_NAMES = ["alpine", "debian"] as const;
export type UnkernelDistroName = (typeof UNKERNEL_DISTRO_NAMES)[number];

export type UnkernelDistroSpec =
	| { kind: "builtin" }
	| { kind: "file"; path: string }
	| {
			kind: "named";
			name: UnkernelDistroName;
			/** Download cache directory. Default: unkernel's `defaultCacheDir()`. */
			cacheDir?: string;
			/** Release directory holding `distros.json` and the images. Default: the package's own release. */
			releaseUrl?: string;
			/** Boot the embedded base system when the image cannot be fetched offline. Default false. */
			offlineFallback?: boolean;
			/**
			 * With `offlineFallback`: before the base system, boot this other named
			 * image when it is already cached (fetchDistro answers a cached image
			 * without the network). The boot then reports the alternate's own name.
			 */
			offlineAlternate?: UnkernelDistroName;
	  };

/** The image a boot mounts as its root. */
export interface ResolvedUnkernelDistro {
	kind: "file" | "named";
	/** The release image name for `named`, `null` for a local file. */
	name: UnkernelDistroName | null;
	/** Absolute path of the image on this host. */
	path: string;
}

/**
 * Why a `named` distro with `offlineFallback` did not boot: the embedded base
 * system booted instead, or the cached `alternate` image when one was set.
 */
export interface UnkernelDistroFallback {
	name: UnkernelDistroName;
	/** The cached `offlineAlternate` that booted instead; absent for the base system. */
	alternate?: UnkernelDistroName;
	reason: string;
}

/** unkernel's `fetchDistro` signature; injectable so tests never reach the network. */
export type FetchUnkernelDistro = (name: string, opts?: FetchDistroOptions) => Promise<string>;

export type UnkernelDistroErrorCode =
	"UNKERNEL_DISTRO_INVALID" | "UNKERNEL_DISTRO_MISSING" | "UNKERNEL_DISTRO_FETCH";

export class UnkernelDistroError extends Error {
	readonly code: UnkernelDistroErrorCode;
	constructor(code: UnkernelDistroErrorCode, message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "UnkernelDistroError";
		this.code = code;
	}
}

/**
 * Check a spec's shape (not the filesystem or network), so a bad option fails
 * when the executor is created rather than at its first command. Returns the
 * spec, with `undefined` read as `builtin`.
 */
export function validateUnkernelDistroSpec(
	spec: UnkernelDistroSpec | undefined,
): UnkernelDistroSpec {
	if (spec === undefined) return { kind: "builtin" };
	switch (spec.kind) {
		case "builtin":
			return spec;
		case "file":
			if (typeof spec.path !== "string" || spec.path.length === 0) {
				throw new UnkernelDistroError(
					"UNKERNEL_DISTRO_INVALID",
					"unkernel distro: a file distro needs a non-empty path",
				);
			}
			return spec;
		case "named":
			if (!(UNKERNEL_DISTRO_NAMES as readonly string[]).includes(spec.name)) {
				throw new UnkernelDistroError(
					"UNKERNEL_DISTRO_INVALID",
					`unkernel distro: unknown distro "${String(spec.name)}" (expected one of ${UNKERNEL_DISTRO_NAMES.join(", ")})`,
				);
			}
			if (
				spec.offlineAlternate !== undefined &&
				(!(UNKERNEL_DISTRO_NAMES as readonly string[]).includes(spec.offlineAlternate) ||
					spec.offlineAlternate === spec.name)
			) {
				throw new UnkernelDistroError(
					"UNKERNEL_DISTRO_INVALID",
					`unkernel distro: offlineAlternate "${String(spec.offlineAlternate)}" must be another of ${UNKERNEL_DISTRO_NAMES.join(", ")}`,
				);
			}
			return spec;
		default:
			throw new UnkernelDistroError(
				"UNKERNEL_DISTRO_INVALID",
				`unkernel distro: unknown kind "${String((spec as { kind?: unknown }).kind)}" (expected builtin, file or named)`,
			);
	}
}

export interface ResolveUnkernelDistroOptions {
	/** Loads unkernel's `fetchDistro`; only called for `named` specs. */
	fetchDistro: () => Promise<FetchUnkernelDistro>;
	/** Cancels a download in progress. */
	signal?: AbortSignal;
	/** Called once when `offlineFallback` replaces an unreachable image with the alternate or the base system. */
	onFallback?: (fallback: UnkernelDistroFallback) => void;
	/**
	 * Fallback release URL when neither `spec.releaseUrl` nor `UNKERNEL_RELEASE_URL`
	 * is set. Defaults to {@link UNKERNEL_DEFAULT_RELEASE_URL} inside a compiled
	 * binary so unkernel does not try to read `/$bunfs/package.json`.
	 */
	defaultReleaseUrl?: string;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** unkernel's `DistroFetchError` marks a network failure with nothing cached as `offline`. */
function isOfflineFetchError(error: unknown): boolean {
	return (error as { offline?: unknown } | null)?.offline === true;
}

function verifyImageFile(path: string): string {
	const absolute = resolvePath(path);
	let isFile: boolean;
	try {
		isFile = statSync(absolute).isFile();
		accessSync(absolute, constants.R_OK);
	} catch (error) {
		throw new UnkernelDistroError(
			"UNKERNEL_DISTRO_MISSING",
			`unkernel distro: cannot read image ${absolute}: ${errorMessage(error)}`,
			{ cause: error },
		);
	}
	if (!isFile) {
		throw new UnkernelDistroError(
			"UNKERNEL_DISTRO_MISSING",
			`unkernel distro: image ${absolute} is not a regular file`,
		);
	}
	return absolute;
}

/**
 * The image to boot for `spec`, or `null` for the embedded base system
 * (`builtin`, or a `named` image replaced by `offlineFallback`). Rejects with
 * an {@link UnkernelDistroError} when a file is unreadable or a fetch fails
 * without a permitted fallback.
 */
export async function resolveUnkernelDistro(
	spec: UnkernelDistroSpec,
	options: ResolveUnkernelDistroOptions,
): Promise<ResolvedUnkernelDistro | null> {
	switch (spec.kind) {
		case "builtin":
			return null;
		case "file":
			return { kind: "file", name: null, path: verifyImageFile(spec.path) };
		case "named": {
			let fetchDistro: FetchUnkernelDistro | undefined;
			const fetchOptions: FetchDistroOptions = {};
			try {
				fetchDistro = await options.fetchDistro();
				if (spec.cacheDir !== undefined) fetchOptions.cacheDir = spec.cacheDir;
				if (spec.releaseUrl !== undefined) {
					fetchOptions.releaseUrl = spec.releaseUrl;
				} else if (!process.env.UNKERNEL_RELEASE_URL) {
					const fallbackReleaseUrl =
						options.defaultReleaseUrl ??
						(isCompiledUnkernelRuntime() ? UNKERNEL_DEFAULT_RELEASE_URL : undefined);
					if (fallbackReleaseUrl !== undefined) {
						fetchOptions.releaseUrl = fallbackReleaseUrl;
					}
				}
				if (options.signal !== undefined) fetchOptions.signal = options.signal;
				const path = await fetchDistro(spec.name, fetchOptions);
				return { kind: "named", name: spec.name, path: verifyImageFile(path) };
			} catch (error) {
				if (error instanceof UnkernelDistroError) throw error;
				if (spec.offlineFallback === true && isOfflineFetchError(error)) {
					if (spec.offlineAlternate !== undefined && fetchDistro !== undefined) {
						// Offline, fetchDistro returns a cached, verified image without the network.
						try {
							const alternate = await fetchDistro(spec.offlineAlternate, fetchOptions);
							const resolved: ResolvedUnkernelDistro = {
								kind: "named",
								name: spec.offlineAlternate,
								path: verifyImageFile(alternate),
							};
							options.onFallback?.({
								name: spec.name,
								alternate: spec.offlineAlternate,
								reason: errorMessage(error),
							});
							return resolved;
						} catch (alternateError) {
							// An abort is reported as the main fetch reports it, never as the fallback.
							if (options.signal?.aborted) {
								throw new UnkernelDistroError(
									"UNKERNEL_DISTRO_FETCH",
									`unkernel distro: cannot fetch ${spec.offlineAlternate}: ${errorMessage(alternateError)}`,
									{ cause: alternateError },
								);
							}
							// Not cached either: the base system below.
						}
					}
					options.onFallback?.({ name: spec.name, reason: errorMessage(error) });
					return null;
				}
				throw new UnkernelDistroError(
					"UNKERNEL_DISTRO_FETCH",
					`unkernel distro: cannot fetch ${spec.name}: ${errorMessage(error)}`,
					{ cause: error },
				);
			}
		}
	}
}
