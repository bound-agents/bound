/** Sync pre-shared keys (#403): resolve the KeyManager PSK set from psk.json and host.psk. */

import type { AppContext } from "@bound/core";
import { buildPskMap, loadLocalPsk } from "@bound/sync";

/**
 * The pre-shared key set for this host: hub-side `psk.json` peers plus, on a
 * spoke, `<data_dir>/host.psk` under the hub's site id. Throws when psk.json
 * failed to load or host.psk is malformed — a PSK the operator configured must
 * never silently drop out of the key schedule. Never logs key material.
 */
export function resolvePeerPsks(
	appContext: Pick<AppContext, "optionalConfig">,
	dataDir: string,
	hubSiteId: string | undefined,
): Map<string, Uint8Array> {
	const pskResult = appContext.optionalConfig.psk;
	if (pskResult && !pskResult.ok) {
		throw new Error(`psk config is invalid: ${pskResult.error.message}`);
	}
	return buildPskMap({
		config: pskResult?.value,
		localPsk: hubSiteId ? loadLocalPsk(dataDir) : null,
		hubSiteId,
	});
}
