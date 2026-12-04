// Optional pre-shared keys mixed into the handshake key schedule (#403).
//
// A spoke keeps its key in `<data_dir>/host.psk`: the base64 encoding of 32
// random bytes, mode 0600. The hub lists each spoke's key in `psk.json` under
// `peers.<site_id>`. Key values never enter logs or status output.

import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodePskValue, type PskConfig } from "@bound/shared";

export const LOCAL_PSK_FILE = "host.psk";

/**
 * Read the spoke's `host.psk`, or null when the file does not exist. Throws on
 * a malformed value or (outside Windows) a file readable by group or others.
 */
export function loadLocalPsk(dataDir: string): Uint8Array | null {
	const path = join(dataDir, LOCAL_PSK_FILE);
	if (!existsSync(path)) return null;
	if (process.platform !== "win32" && (statSync(path).mode & 0o077) !== 0) {
		throw new Error(`${path} must not be readable by group or others (chmod 600)`);
	}
	const psk = decodePskValue(readFileSync(path, "utf-8").trim());
	if (!psk) throw new Error(`${path} must hold the base64 encoding of exactly 32 bytes`);
	return psk;
}

/**
 * Generate a fresh 32-byte `host.psk` and return its base64 encoding for the
 * hub's `psk.json`. Refuses to overwrite an existing key.
 */
export function generateLocalPsk(dataDir: string): string {
	const path = join(dataDir, LOCAL_PSK_FILE);
	if (existsSync(path)) {
		throw new Error(`${path} already exists; delete it first to rotate the pre-shared key`);
	}
	mkdirSync(dataDir, { recursive: true });
	const encoded = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
	writeFileSync(path, `${encoded}\n`, { mode: 0o600 });
	if (process.platform !== "win32") chmodSync(path, 0o600);
	return encoded;
}

/**
 * The pre-shared key set for KeyManager: every `psk.json` peer entry, plus the
 * local `host.psk` under the hub's site id when this host is a spoke.
 */
export function buildPskMap(options: {
	config?: PskConfig;
	localPsk?: Uint8Array | null;
	hubSiteId?: string;
}): Map<string, Uint8Array> {
	const map = new Map<string, Uint8Array>();
	for (const [siteId, value] of Object.entries(options.config?.peers ?? {})) {
		const psk = decodePskValue(value);
		if (psk) map.set(siteId, psk);
	}
	if (options.localPsk && options.hubSiteId) map.set(options.hubSiteId, options.localPsk);
	return map;
}
