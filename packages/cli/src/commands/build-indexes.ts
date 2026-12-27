import { existsSync } from "node:fs";
import { join } from "node:path";
import { buildDeferredIndexesOffline, listMissingDeferredIndexesAt } from "@bound/core";
import { type CliIO, errorMessage } from "../lib/cli-app.js";

export interface BuildIndexesArgs {
	dataDir: string;
	list: boolean;
	ignorePidFile: boolean;
}

const NONE_MISSING = "No deferred index is missing.";

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/**
 * List or build missing deferred indexes (#991). Returns the exit code: 0 only
 * when none is missing. Throws when it refuses to start.
 *
 * Two checks keep it away from a running daemon. The SQLite lock in
 * `buildDeferredIndexesOffline` is proof wherever file locks are shared. The pid
 * file covers a daemon behind a VM or network filesystem, whose locks may not be
 * visible here. Its pid means nothing outside its own container and can be
 * recycled (#892), so the file's presence alone counts.
 */
export function runBuildIndexes(args: BuildIndexesArgs, io: CliIO): number {
	const dbPath = join(args.dataDir, "bound.db");
	if (args.list) {
		const missing = listMissingDeferredIndexesAt(dbPath);
		if (missing.length === 0) io.log(NONE_MISSING);
		for (const name of missing) io.log(`Missing: ${name}`);
		return missing.length === 0 ? 0 : 1;
	}

	const pidFile = join(args.dataDir, "bound.pid");
	if (!args.ignorePidFile && existsSync(pidFile)) {
		throw new Error(
			`${pidFile} exists, so Bound may be running here or in a container that shares this directory. Stop Bound, which removes the file. If Bound is stopped and the file remains after a crash, pass --ignore-pid-file.`,
		);
	}

	let started = false;
	const missing = buildDeferredIndexesOffline(dbPath, {
		onStart(names) {
			started = true;
			io.log(`${names.length} missing. Bound cannot open the database until this finishes.`);
			io.log(
				"The lock does not reach other machines or VMs. If one of them shares this directory, make sure Bound is stopped there.",
			);
		},
		onBuilding: (name, table) => io.log(`Building ${name} on ${table}...`),
		onBuilt: (name, ms) => io.log(`Built ${name} in ${seconds(ms)}`),
		onFailed: (name, ms, error) =>
			io.error(`Failed ${name} after ${seconds(ms)}: ${errorMessage(error)}`),
	});
	if (missing.length > 0) {
		io.error(`Still missing: ${missing.join(", ")}. Fix the cause and run the command again.`);
		return 1;
	}
	io.log(started ? "All deferred indexes are present." : NONE_MISSING);
	return 0;
}
