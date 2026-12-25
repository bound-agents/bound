#!/usr/bin/env bun
// Entry point for the `bound` binary. The command implementation lives in
// bound-main.ts so tests can import `main` without triggering process.exit.
//
// The `query` tool's worker pool re-runs this binary as a query worker
// process (#826); that check runs before the CLI loads, so a worker carries
// only the read-only SQL path.

import { isQueryWorkerProcess, startQueryWorker } from "@bound/agent/src/tools/query-worker";
import {
	isRecoveryVerificationWorker,
	startRecoveryVerificationWorker,
} from "@bound/sync/src/recovery-verification-worker";

if (isRecoveryVerificationWorker()) {
	startRecoveryVerificationWorker();
} else if (isQueryWorkerProcess()) {
	startQueryWorker();
} else {
	const { main } = await import("./bound-main.js");
	const { loadDotenvIfReadable } = await import("./lib/dotenv.js");
	const cliArgs = process.argv.slice(2);
	loadDotenvIfReadable(process.cwd(), cliArgs);

	try {
		process.exit(await main(cliArgs, undefined, true));
	} catch (error) {
		console.error("Fatal error:", error);
		process.exit(1);
	}
}
