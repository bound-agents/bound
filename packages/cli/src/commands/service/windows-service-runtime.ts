/// <reference path="./windows-service-embedded.d.ts" />
// Resolves `bound-service.exe`, the native SCM host for `bound supervise`.
// Order: BOUND_SERVICE_HELPER env override, then the helper embedded in the
// compiled `bound` (written to `<dataDir>\bound-service.exe`, rewritten when
// its hash changes so a reinstall picks up a new build), then a sibling of
// `bound.exe`.

import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { SERVICE_EMBEDDED_HELPER, SERVICE_HELPER_HASH } from "../../_service/embedded";

export interface ResolveServiceHelperOptions {
	dataDir: string;
	execPath: string;
	env?: NodeJS.ProcessEnv;
	/** Test seam: the embedded helper descriptor (null = none bundled). */
	embeddedHelper?: { path: string } | null;
	embeddedHash?: string;
	/** During render, return the future helper path without touching the data directory. */
	materialize?: boolean;
}

/** Rename seam for {@link materializeServiceHelper}; tests inject an EPERM for an in-use target. */
export interface HelperFsOps {
	rename: (from: string, to: string) => void;
	now: () => number;
}

const defaultFsOps: HelperFsOps = { rename: renameSync, now: Date.now };

function isInUse(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

/**
 * Writes `bytes` to `dest` through a same-directory temp file and a rename.
 * Windows refuses to rename over an executable a running process maps (the
 * service's own bound-service.exe, #776), but allows renaming that file
 * aside; so an in-use `dest` moves to `<dest>.<ts>.old` and the new file
 * takes its name. The next install removes the aside copy.
 */
function writeAtomically(dest: string, bytes: Uint8Array | string, fsOps: HelperFsOps): void {
	const tmp = `${dest}.${process.pid}.tmp`;
	try {
		writeFileSync(tmp, bytes);
		try {
			fsOps.rename(tmp, dest);
		} catch (error) {
			if (!isInUse(error) || !existsSync(dest)) throw error;
			const aside = `${dest}.${fsOps.now()}.old`;
			fsOps.rename(dest, aside);
			try {
				fsOps.rename(tmp, dest);
			} catch (second) {
				fsOps.rename(aside, dest);
				throw second;
			}
		}
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
}

/** Best-effort removal of helpers renamed aside by an earlier install; locked ones stay. */
function removeAsideHelpers(dataDir: string): void {
	let names: string[];
	try {
		names = readdirSync(dataDir);
	} catch {
		return;
	}
	for (const name of names) {
		if (!/^bound-service\.exe\.\d+\.old$/.test(name)) continue;
		try {
			rmSync(join(dataDir, name), { force: true });
		} catch {
			// Still mapped by the service; a later install removes it.
		}
	}
}

/**
 * Writes the embedded helper to `<dataDir>\bound-service.exe` unless the copy
 * there already carries `hash` (recorded in a `.hash` sidecar). SCM runs the
 * service from this stable path, so it must survive the installing process.
 * The executable lands by temp file + rename before the `.hash` sidecar moves,
 * so an interrupted write never leaves a truncated helper stamped as current.
 */
export function materializeServiceHelper(
	hash: string,
	embeddedPath: string,
	dataDir: string,
	fsOps: HelperFsOps = defaultFsOps,
): string {
	const dest = join(dataDir, "bound-service.exe");
	const stamp = `${dest}.hash`;
	removeAsideHelpers(dataDir);
	const current = existsSync(stamp) ? readFileSync(stamp, "utf-8").trim() : null;
	if (!existsSync(dest) || current !== hash) {
		mkdirSync(dataDir, { recursive: true });
		writeAtomically(dest, readFileSync(embeddedPath), fsOps);
		writeAtomically(stamp, hash, fsOps);
	}
	return dest;
}

/** Path of bound-service.exe, or null when none is available. */
export function resolveServiceHelperPath(options: ResolveServiceHelperOptions): string | null {
	const env = options.env ?? process.env;
	const override = env.BOUND_SERVICE_HELPER;
	if (override && existsSync(override)) return override;
	const embedded =
		options.embeddedHelper === undefined ? SERVICE_EMBEDDED_HELPER : options.embeddedHelper;
	if (embedded && existsSync(embedded.path)) {
		if (options.materialize === false) return join(options.dataDir, "bound-service.exe");
		return materializeServiceHelper(
			options.embeddedHash ?? SERVICE_HELPER_HASH,
			embedded.path,
			options.dataDir,
		);
	}
	const sibling = join(dirname(options.execPath), "bound-service.exe");
	return existsSync(sibling) ? sibling : null;
}
