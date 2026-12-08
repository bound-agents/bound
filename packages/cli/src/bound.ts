#!/usr/bin/env bun
// Entry point for the `bound` binary. The command implementation lives in
// bound-main.ts so tests can import `main` without triggering process.exit.

import { main } from "./bound-main.js";
import { loadDotenvIfReadable } from "./lib/dotenv.js";

const cliArgs = process.argv.slice(2);
loadDotenvIfReadable(process.cwd(), cliArgs);

try {
	process.exit(await main(cliArgs));
} catch (error) {
	console.error("Fatal error:", error);
	process.exit(1);
}
