import { Database } from "bun:sqlite";
import { join } from "node:path";
import { getSiteId, listClusterConfigEntriesByPrefix, softDelete } from "@bound/core";
import {
	CLUSTER_GUEST_LAYER_KEY_PREFIX,
	guestLayerDistroSchema,
	parseClusterGuestLayer,
} from "@bound/shared";
import { resolveDataDir } from "../lib/db.js";

const REMOVAL_EFFECT =
	"Removal takes effect on this host. Other hosts receive it at a consistency check (the spoke's sync.ws.backfill_interval, default 300 s; 0 disables only the periodic check), or on reconnect or daemon start.";
const REMOVAL_CAVEAT =
	"A host with changed files, or one publishing or applying now, can publish the layer again. Run guest-layer list again later. Installed files stay, except an interrupted apply restores or deletes the paths it covered.";

// Escape non-ASCII code units after serialization: this also covers DEL, C1,
// bidi and zero-width controls, without inserting non-JSON escapes.
function terminalJson(value: unknown): string {
	return JSON.stringify(value).replace(
		/[\u007f-\uffff]/g,
		(character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

function removalError(key: string): string | undefined {
	return key.includes("\0")
		? "Key contains NUL; host CLI arguments cannot contain NUL."
		: undefined;
}

/** Local operator CLI only: deliberately no daemon endpoint or guest command. */
export function runGuestLayerList(args: { configDir: string }, log: (line: string) => void): void {
	// SQLite may need to create WAL/SHM sidecars for a stopped WAL database.
	// READWRITE without CREATE refuses missing databases; query_only prevents SQL writes.
	using db = new Database(join(resolveDataDir(args.configDir), "bound.db"), { readwrite: true });
	db.run("PRAGMA query_only = ON");
	const rows = listClusterConfigEntriesByPrefix(db, CLUSTER_GUEST_LAYER_KEY_PREFIX);
	if (rows.length === 0) {
		log("No shared guest layers.");
		return;
	}
	// JSON lines keep peer-controlled strings from injecting terminal control characters.
	for (const row of rows) {
		const distro = row.key.slice(CLUSTER_GUEST_LAYER_KEY_PREFIX.length);
		const layer = parseClusterGuestLayer(row.value);
		const validName = guestLayerDistroSchema.safeParse(distro).success;
		const error = removalError(row.key);
		log(
			terminalJson({
				key: row.key,
				distro,
				name_status: validName ? "ok" : "invalid",
				remove: error ? null : validName ? distro : row.key,
				...(error ? { removal_error: error } : {}),
				status: layer === "invalid" ? "invalid" : "ok",
				...(layer === "invalid" ? {} : layer),
				modified_at: row.modified_at,
			}),
		);
	}
}

export function runGuestLayerRemove(
	args: { configDir: string; yes: boolean },
	distro: string | undefined,
	log: (line: string) => void,
): void {
	if (!distro) throw new Error("Specify one distro or exact key as shown by guest-layer list.");
	const key = distro.startsWith(CLUSTER_GUEST_LAYER_KEY_PREFIX)
		? distro
		: `${CLUSTER_GUEST_LAYER_KEY_PREFIX}${guestLayerDistroSchema.parse(distro)}`;
	const error = removalError(key);
	if (error) throw new Error(error);
	if (!args.yes)
		throw new Error(`Pass --yes to confirm removal. ${REMOVAL_EFFECT} ${REMOVAL_CAVEAT}`);

	// Refuse missing/uninitialized databases; never create or migrate operator state.
	using db = new Database(join(resolveDataDir(args.configDir), "bound.db"), { readwrite: true });
	db.run("PRAGMA busy_timeout = 5000");
	const siteId = getSiteId(db);
	if (!siteId || siteId === "unknown")
		throw new Error("Failed to read site_id. Database may not be initialized.");
	const existing = listClusterConfigEntriesByPrefix(db, CLUSTER_GUEST_LAYER_KEY_PREFIX).find(
		(row) => row.key === key,
	);
	if (existing) softDelete(db, "cluster_config", key, siteId);
	log(
		existing
			? `Removed shared guest layer ${terminalJson(distro)}.`
			: `No shared guest layer for ${terminalJson(distro)}; nothing changed.`,
	);
	log(REMOVAL_EFFECT);
	log(REMOVAL_CAVEAT);
}
