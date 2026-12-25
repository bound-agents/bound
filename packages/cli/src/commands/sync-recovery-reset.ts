import { Database } from "bun:sqlite";
import { join } from "node:path";
import { resetSyncRecoveryTimeout } from "@bound/core";
import { resolveDataDir } from "../lib/db.js";

export function runSyncRecoveryReset(
	args: { configDir: string; yes: boolean },
	peer: string | undefined,
	log: (line: string) => void,
): void {
	if (!peer) throw new Error("Specify one exact peer site ID as shown by sync-status.");
	if (!args.yes)
		throw new Error("Pass --yes to confirm clearing only the recovery verification timeout.");

	// Open an existing database only. Do not migrate it, change journal mode or
	// route through a daemon endpoint; this command needs host write access.
	using db = new Database(join(resolveDataDir(args.configDir), "bound.db"), { readwrite: true });
	db.run("PRAGMA busy_timeout = 5000");
	const name = JSON.stringify(peer);
	resetSyncRecoveryTimeout(db, peer, () => {
		log(
			`Clearing the recovery verification timeout for ${name} only. The recovery obligation, cursors, HLC floor, and retry backoff stay unchanged.`,
		);
	});
	log(
		`Cleared the recovery verification timeout for ${name}. Outbound replay still requires verified recovery.`,
	);
}
