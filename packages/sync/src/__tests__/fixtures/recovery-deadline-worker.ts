import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";
import { verifyRecoverySnapshot } from "../../recovery-state.js";
import { startRecoveryVerificationWorker } from "../../recovery-verification-worker.js";

const [mode, ready] = process.argv.slice(2);
function pause(ms: number) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

if (mode === "never-ready") {
	writeFileSync(ready, "ready");
	pause(60_000);
}
// The parent has spawned this process but cannot send it a job yet.
if (mode.startsWith("slow-start")) pause(3_500);
if (mode === "wall-step" || mode === "suspend") {
	// Advance the watchdog thread's clocks by an hour once SQLite is running. A
	// wall step moves only Date; a suspended process sees both clocks jump.
	const step = `
import { existsSync } from "node:fs";
const offset = () => existsSync(${JSON.stringify(ready)}) ? 3_600_000 : 0;
const wallNow = Date.now.bind(Date);
Date.now = () => wallNow() + offset();
if (${mode === "suspend"}) {
	const monotonicNow = performance.now.bind(performance);
	performance.now = () => monotonicNow() + offset();
}
`;
	const NativeBlob = globalThis.Blob;
	globalThis.Blob = class extends NativeBlob {
		constructor(parts: BlobPart[], options?: BlobPropertyBag) {
			super([step, ...parts], options);
		}
	} as typeof Blob;
}

startRecoveryVerificationWorker((path, options, onBudget) => {
	if (mode === "healthy" || mode === "slow-start-healthy") {
		const proof = verifyRecoverySnapshot(path, options, onBudget);
		writeFileSync(ready, "ready");
		return proof;
	}
	if (mode !== "no-metadata") onBudget?.(10_000);
	using db = new Database(path, { readonly: true });
	db.exec("BEGIN");
	db.query("SELECT value FROM host_meta LIMIT 1").get();
	writeFileSync(ready, "ready");
	if (mode === "slow") pause(3_000);
	else
		db.query(
			`WITH RECURSIVE c(x) AS (VALUES(1) UNION ALL
		SELECT x+1 FROM c WHERE x<2000000000) SELECT count(*) FROM c`,
		).get();
	return verifyRecoverySnapshot(path, options, onBudget);
});
