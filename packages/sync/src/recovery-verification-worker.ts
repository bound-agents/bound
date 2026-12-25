import { Database } from "bun:sqlite";
import { CONSISTENCY_TABLES, RecoverySchemaMismatch } from "@bound/core";
import type { SyncedTableName } from "@bound/shared";
import type { RecoveryObligation } from "./recovery-obligation.js";
import { type RecoveryPagePosition, readRecoveryTransferPage } from "./recovery-page.js";
import {
	InvalidRecoveryScanRow,
	InvalidVerificationDatabase,
	MAX_VERIFICATION_MS,
	type RecoveryVerification,
	type SnapshotOptions,
	verifyRecoverySnapshot,
} from "./recovery-state.js";
import { startRecoveryWatchdog } from "./recovery-verification-watchdog.js";

export const RECOVERY_WORKER_ENV = "BOUND_RECOVERY_VERIFICATION_WORKER";
export const MAX_RECOVERY_REPLY_BYTES = 4_096;

export function isRecoveryVerificationWorker(): boolean {
	return process.env[RECOVERY_WORKER_ENV] === "1";
}

export type SnapshotJob = {
	path: string;
	options: SnapshotOptions;
	timeoutMs?: number;
};

export type TransferReadJob = {
	kind: "page-read";
	path: string;
	peer: string;
	gap: RecoveryObligation;
	position: RecoveryPagePosition;
	timeoutMs: number;
};

export type TransferReadReply =
	ReturnType<typeof readRecoveryTransferPage> | { status: "read-failed" };

function executeTransferRead(job: TransferReadJob): TransferReadReply {
	try {
		using db = new Database(job.path, { readonly: true });
		db.exec("PRAGMA busy_timeout = 0");
		if (
			db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode !== "wal" ||
			db.query<{ encoding: string }, []>("PRAGMA encoding").get()?.encoding !== "UTF-8"
		)
			return { status: "read-failed" };
		return readRecoveryTransferPage(db, job.peer, job.gap, job.position, (table) =>
			CONSISTENCY_TABLES.includes(table),
		);
	} catch {
		return { status: "read-failed" };
	}
}
type SnapshotReply =
	| { kind: "ready" }
	| { kind: "budget"; ms: number }
	| { kind: "proof"; proof: RecoveryVerification }
	| { kind: "schema-mismatch"; table: SyncedTableName }
	| { kind: "invalid-database"; database: "wal" | "encoding" }
	| { kind: "invalid-row-image" | "read-failed" };

export function encodeRecoveryReply(message: SnapshotReply): string {
	const reply = JSON.stringify(message);
	return Buffer.byteLength(reply) <= MAX_RECOVERY_REPLY_BYTES ? reply : '{"kind":"read-failed"}';
}

export function executeRecoveryJob(
	{ path, options }: SnapshotJob,
	onBudget: (ms: number) => void,
	verify = verifyRecoverySnapshot,
): SnapshotReply {
	try {
		return { kind: "proof", proof: verify(path, options, onBudget) };
	} catch (error) {
		if (error instanceof RecoverySchemaMismatch)
			return { kind: "schema-mismatch", table: error.table };
		if (error instanceof InvalidVerificationDatabase)
			return { kind: "invalid-database", database: error.kind };
		return { kind: error instanceof InvalidRecoveryScanRow ? "invalid-row-image" : "read-failed" };
	}
}

let started = false;

/** One job per process. This entry point never starts the daemon or opens its writer. */
export function startRecoveryVerificationWorker(verify = verifyRecoverySnapshot): void {
	if (started) return;
	started = true;
	const send = (message: SnapshotReply) => process.send?.(encodeRecoveryReply(message));
	process.once("disconnect", () => process.exit(0));
	const deadline = new BigInt64Array(new SharedArrayBuffer(8));
	const watchdog = startRecoveryWatchdog(deadline);
	void watchdog.then(
		() => {
			// The parent cannot submit a job before the watchdog is listening. If it
			// dies before this point, no read view can open, even on Windows.
			process.once("message", (job: SnapshotJob | TransferReadJob) => {
				const { timeoutMs } = job;
				// Use this process's performance clock. Starting no earlier than the
				// parent's clock keeps the watchdog from shortening a healthy budget.
				const startedAt = performance.timeOrigin + performance.now();
				const arm = (ms: number) => {
					Atomics.store(deadline, 0, BigInt(Math.ceil(startedAt + ms)));
				};
				// The parent enforces the provisional base deadline. Give the watchdog
				// the hard cap until it knows the size-derived deadline so it cannot
				// race a valid budget extension at the edge of startup.
				arm(timeoutMs ?? MAX_VERIFICATION_MS);
				if ("kind" in job) {
					process.send?.(executeTransferRead(job));
					return;
				}
				const reply = executeRecoveryJob(
					job,
					(ms) => {
						arm(timeoutMs ?? ms);
						send({ kind: "budget", ms });
					},
					verify,
				);
				// The snapshot connection has closed before this reply is sent.
				send(reply);
			});
			send({ kind: "ready" });
		},
		() => process.exit(1),
	);
}

if (import.meta.main && isRecoveryVerificationWorker()) startRecoveryVerificationWorker();
