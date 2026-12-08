/// <reference path="./windows-service-embedded.d.ts" />
// Resolves `bound-service.exe`, the native SCM host for `bound supervise`.
// Order: BOUND_SERVICE_HELPER env override, then the helper embedded in the
// compiled `bound` (written to `<dataDir>\bound-service.exe`, rewritten when
// its hash changes so a reinstall picks up a new build), then a sibling of
// `bound.exe`.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { win32 } from "node:path";
import { SERVICE_EMBEDDED_HELPER, SERVICE_HELPER_HASH } from "../../_service/embedded";

export interface ResolveServiceHelperOptions {
	dataDir: string;
	execPath: string;
	env?: NodeJS.ProcessEnv;
	/** Test seam: the embedded helper descriptor (null = none bundled). */
	embeddedHelper?: { path: string } | null;
	embeddedHash?: string;
}

/**
 * Writes the embedded helper to `<dataDir>\bound-service.exe` unless the copy
 * there already carries `hash` (recorded in a `.hash` sidecar). SCM runs the
 * service from this stable path, so it must survive the installing process.
 */
export function materializeServiceHelper(
	hash: string,
	embeddedPath: string,
	dataDir: string,
): string {
	const dest = win32.join(dataDir, "bound-service.exe");
	const stamp = `${dest}.hash`;
	const current = existsSync(stamp) ? readFileSync(stamp, "utf-8").trim() : null;
	if (!existsSync(dest) || current !== hash) {
		mkdirSync(dataDir, { recursive: true });
		writeFileSync(dest, readFileSync(embeddedPath));
		writeFileSync(stamp, hash);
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
		return materializeServiceHelper(
			options.embeddedHash ?? SERVICE_HELPER_HASH,
			embedded.path,
			options.dataDir,
		);
	}
	const sibling = win32.join(win32.dirname(options.execPath), "bound-service.exe");
	return existsSync(sibling) ? sibling : null;
}
