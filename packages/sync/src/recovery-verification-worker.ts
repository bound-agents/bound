import { Database } from "bun:sqlite";
import { writeSync } from "node:fs";
import { CONSISTENCY_TABLES, RecoverySchemaMismatch } from "@bound/core";
import type { SyncedTableName } from "@bound/shared";
import type { RecoveryObligation } from "./recovery-obligation.js";
import { type RecoveryPagePosition, readRecoveryTransferPage } from "./recovery-page.js";
import {
	BASE_VERIFICATION_MS,
	InvalidRecoveryScanRow,
	InvalidVerificationDatabase,
	type RecoveryVerification,
	type SnapshotOptions,
	verifyRecoverySnapshot,
} from "./recovery-state.js";
import {
	DEADLINE,
	DEADLINE_SLOTS,
	LAST_TICK,
	MAX_TICK_GAP_MS,
	SUSPENDED,
	startRecoveryWatchdog,
	WALL_DEADLINE,
} from "./recovery-verification-watchdog.js";

export const RECOVERY_WORKER_ENV = "BOUND_RECOVERY_VERIFICATION_WORKER";
export const MAX_RECOVERY_REPLY_BYTES = 4_096;
/** Keeps clock slew and rounding from expiring the wall clock before a real overrun. */
const WALL_SLACK_MS = 1_000;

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
	| { kind: "invalid-row-image" | "read-failed" | "deadline-exceeded" | "clock-expired" };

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

const monotonicNow = () => performance.timeOrigin + performance.now();

/** Extends a live deadline. False means the watchdog has already claimed expiry. */
export function extendRecoveryDeadline(
	deadline: BigInt64Array,
	until: number,
	wallUntil: number,
): boolean {
	const current = Atomics.load(deadline, DEADLINE);
	if (current <= 0n) return false;
	Atomics.store(deadline, WALL_DEADLINE, BigInt(Math.ceil(wallUntil)));
	return Atomics.compareExchange(deadline, DEADLINE, current, BigInt(Math.ceil(until))) === current;
}

/** A claimed watchdog expiry cannot be replaced by a returning SQLite call. */
export function completeRecoveryJob(
	deadline: BigInt64Array,
	reply: SnapshotReply,
	now = () => ({ monotonic: monotonicNow(), wall: Date.now() }),
): SnapshotReply | undefined {
	const until = Atomics.load(deadline, DEADLINE);
	if (until <= 0n) return;
	const clock = now();
	const overrun = clock.monotonic >= Number(until);
	const expired = overrun || clock.wall >= Number(Atomics.load(deadline, WALL_DEADLINE));
	const suspended =
		Atomics.load(deadline, SUSPENDED) !== 0n ||
		clock.monotonic - Number(Atomics.load(deadline, LAST_TICK)) > MAX_TICK_GAP_MS;
	if (Atomics.compareExchange(deadline, DEADLINE, until, 0n) !== until) return;
	if (!expired) return reply;
	// Only time this process spent running shows that the verifier was too slow.
	return { kind: overrun && !suspended ? "deadline-exceeded" : "clock-expired" };
}

let started = false;

/** One job per process. This entry point never starts the daemon or opens its writer. */
export function startRecoveryVerificationWorker(verify = verifyRecoverySnapshot): void {
	if (started) return;
	started = true;
	const send = (message: SnapshotReply) => process.send?.(encodeRecoveryReply(message));
	process.once("disconnect", () => process.exit(0));
	const deadline = new BigInt64Array(
		new SharedArrayBuffer(DEADLINE_SLOTS * BigInt64Array.BYTES_PER_ELEMENT),
	);
	const watchdog = startRecoveryWatchdog(deadline);
	void watchdog.then(
		() => {
			// The parent cannot submit a job before the watchdog is listening. If it
			// dies before this point, no read view can open, even on Windows.
			process.once("message", (job: SnapshotJob | TransferReadJob) => {
				const { timeoutMs } = job;
				// The wall clock also ends a view across system sleep on platforms
				// whose monotonic clock stops, but never as verifier cost.
				const startedAt = monotonicNow();
				const wallStartedAt = Date.now() + WALL_SLACK_MS;
				const initialMs = timeoutMs ?? BASE_VERIFICATION_MS;
				Atomics.store(deadline, LAST_TICK, BigInt(Math.floor(startedAt)));
				Atomics.store(deadline, WALL_DEADLINE, BigInt(Math.ceil(wallStartedAt + initialMs)));
				// The watchdog ignores the other slots until this one is armed.
				Atomics.store(deadline, DEADLINE, BigInt(Math.ceil(startedAt + initialMs)));
				if ("kind" in job) {
					process.send?.(executeTransferRead(job));
					return;
				}
				const reply = executeRecoveryJob(
					job,
					(ms) => {
						const budget = timeoutMs ?? ms;
						// After a lost claim the watchdog is killing this process.
						if (!extendRecoveryDeadline(deadline, startedAt + budget, wallStartedAt + budget))
							throw new Error("Recovery verification deadline already expired");
						send({ kind: "budget", ms });
					},
					verify,
				);
				// Claim completion against the independent watchdog before publishing.
				// stdout is a bounded, synchronous final-result pipe, so an in-time
				// proof survives parent timer/IPC ordering and a subsequent OS kill.
				const result = completeRecoveryJob(deadline, reply);
				if (!result) return;
				writeSync(1, encodeRecoveryReply(result));
				process.exit(0);
			});
			send({ kind: "ready" });
		},
		() => process.exit(1),
	);
}

if (import.meta.main && isRecoveryVerificationWorker()) startRecoveryVerificationWorker();
