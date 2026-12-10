// In-place re-exec for POSIX (#545). `execve(2)` replaces the running image
// with a new one under the same PID, so a daemon-upgrade restart does not
// leave the old boundless parked as a parent waiting on its child. Bun has no
// exec builtin; `bun:ffi` calls libc's `execve` directly. On success the call
// never returns; every return is a failure the caller falls back from.

import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { constants } from "node:os";

export type ExecInPlaceResult = { ok: false; reason: string };
export type ExecInPlace = (
	argv: readonly string[],
	env: Readonly<Record<string, string | undefined>>,
) => ExecInPlaceResult;

/** Shared libraries that export `execve` for `platform`, in load order. */
export function libcCandidates(platform: NodeJS.Platform): string[] {
	if (platform === "darwin") return ["libSystem.B.dylib"];
	if (platform === "win32") return [];
	return ["libc.so.6", "libc.so", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1"];
}

/** libc's thread-local errno accessor for `platform` (`int *` return). */
export function errnoAccessor(platform: NodeJS.Platform): string | null {
	if (platform === "darwin") return "__error";
	if (platform === "win32") return null;
	return "__errno_location";
}

/** `ENOENT (errno 2)`, or `errno N` when the number has no known name. */
export function describeErrno(errno: number): string {
	const name = Object.entries(constants.errno).find(([, value]) => value === errno)?.[0];
	return name ? `${name} (errno ${errno})` : `errno ${errno}`;
}

type Execve = (path: number, argv: number, envp: number) => number;
type ErrnoLocation = () => number | null;

let cached: {
	platform: NodeJS.Platform;
	execve: Execve | null;
	errnoLocation: ErrnoLocation | null;
	reason: string;
} | null = null;

function loadErrnoLocation(lib: string, platform: NodeJS.Platform): ErrnoLocation | null {
	const symbol = errnoAccessor(platform);
	if (symbol === null) return null;
	try {
		const { symbols } = dlopen(lib, { [symbol]: { args: [], returns: FFIType.ptr } });
		return symbols[symbol] as unknown as ErrnoLocation;
	} catch {
		return null;
	}
}

function loadExecve(platform: NodeJS.Platform): {
	execve: Execve | null;
	errnoLocation: ErrnoLocation | null;
	reason: string;
} {
	if (cached?.platform === platform) return cached;
	const errors: string[] = [];
	for (const lib of libcCandidates(platform)) {
		try {
			const { symbols } = dlopen(lib, {
				execve: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
			});
			cached = {
				platform,
				execve: symbols.execve as unknown as Execve,
				errnoLocation: loadErrnoLocation(lib, platform),
				reason: "",
			};
			return cached;
		} catch (error) {
			errors.push(`${lib}: ${(error as Error).message}`);
		}
	}
	cached = {
		platform,
		execve: null,
		errnoLocation: null,
		reason: errors.length > 0 ? errors.join("; ") : `execve unsupported on ${platform}`,
	};
	return cached;
}

function cString(value: string): Buffer {
	return Buffer.from(`${value}\0`, "utf8");
}

/** A NULL-terminated `char *[]` over `strings`; `keep` holds the backing buffers alive. */
function cStringArray(strings: readonly string[], keep: Buffer[]): BigUint64Array {
	const array = new BigUint64Array(strings.length + 1);
	strings.forEach((value, i) => {
		const buffer = cString(value);
		keep.push(buffer);
		array[i] = BigInt(ptr(buffer));
	});
	array[strings.length] = 0n;
	return array;
}

/**
 * Replace this process with `argv[0]` (an absolute path) run with `argv` and
 * `env`. Returns only when the exec did not happen. Stdio descriptors carry
 * over; callers must have finished their own cleanup first, because no exit
 * handlers run.
 */
export function execInPlace(
	argv: readonly string[],
	env: Readonly<Record<string, string | undefined>>,
	platform: NodeJS.Platform = process.platform,
): ExecInPlaceResult {
	const path = argv[0];
	if (path === undefined) return { ok: false, reason: "empty argv" };
	const { execve, errnoLocation, reason } = loadExecve(platform);
	if (execve === null) return { ok: false, reason };
	const keep: Buffer[] = [];
	const pathBuffer = cString(path);
	const argvArray = cStringArray(argv, keep);
	const envArray = cStringArray(
		Object.entries(env)
			.filter((entry): entry is [string, string] => entry[1] !== undefined)
			.map(([key, value]) => `${key}=${value}`),
		keep,
	);
	const rc = execve(ptr(pathBuffer), ptr(argvArray), ptr(envArray));
	// Read errno before anything else can overwrite it.
	const errnoPtr = errnoLocation?.() ?? null;
	const errno = errnoPtr ? read.i32(errnoPtr as Parameters<typeof read.i32>[0], 0) : null;
	// Reached only on failure; `keep` stays referenced until here.
	keep.length = 0;
	return {
		ok: false,
		reason:
			errno !== null && errno > 0
				? `execve failed: ${describeErrno(errno)}`
				: `execve failed (rc ${rc})`,
	};
}
