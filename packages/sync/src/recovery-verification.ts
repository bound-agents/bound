import { Database } from "bun:sqlite";
import { realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	CONSISTENCY_TABLES,
	getSyncRecoveryAttemptRevision,
	RECOVERY_PAGE_BYTES,
	RECOVERY_PAGE_LIMIT,
	setSyncRecoveryVerificationFailure,
} from "@bound/core";
import type { Subprocess } from "bun";
import { getRecoveryObligation, sameRecoveryGap } from "./recovery-obligation.js";
import {
	BASE_VERIFICATION_MS,
	DIGEST_VERSION,
	MAX_VERIFICATION_MS,
	type RecoveryVerification,
	type SnapshotOptions,
} from "./recovery-state.js";
import {
	MAX_RECOVERY_REPLY_BYTES,
	RECOVERY_WORKER_ENV,
	type SnapshotJob,
} from "./recovery-verification-worker.js";

type StoredFailure = NonNullable<Parameters<typeof setSyncRecoveryVerificationFailure>[2]>;
type FailureCode =
	| StoredFailure
	| "busy"
	| "invalid-options"
	| "worker-crashed"
	| "malformed-reply"
	| "shutdown"
	| "startup-timeout"
	| "clock-expired"
	| "parent-stalled";

export class RecoveryVerificationError extends Error {
	constructor(
		readonly code: FailureCode,
		message: string,
		cause?: unknown,
	) {
		super(message, { cause });
		this.name = "RecoveryVerificationError";
	}
}

interface VerificationOptions extends SnapshotOptions {
	timeoutMs?: number;
	digestVersion?: string;
	signal?: AbortSignal;
	/** The owning daemon must abort and await the attempt before closing its DB. */
	shutdownSignal?: AbortSignal;
	/** Synchronous check of the original session/trust generation; required to write diagnostics. */
	isPeerCurrent?: () => boolean;
}

type WorkerCommand = { cmd: string[]; env: Record<string, string | undefined> };

export function recoveryWorkerCommand(): WorkerCommand {
	// As with the query worker, compiled executables contain the worker entry
	// point; there is no on-disk TypeScript file to spawn on any platform.
	const compiled = Bun.main.startsWith("/$bunfs/") || /^[A-Za-z]:[\\/]~BUN[\\/]/.test(Bun.main);
	return {
		cmd: compiled
			? [process.execPath]
			: [
					process.execPath,
					"--no-env-file",
					fileURLToPath(new URL("./recovery-verification-worker.ts", import.meta.url)),
				],
		// Absolute executable paths need no PATH. Disable source-mode dotenv
		// autoload as well; stripping the inherited environment is not enough.
		env: {
			[RECOVERY_WORKER_ENV]: "1",
			BUN_NO_DOTENV: "1",
			...(process.platform === "win32"
				? {
						SYSTEMROOT: process.env.SYSTEMROOT ?? process.env.SystemRoot,
						WINDIR: process.env.WINDIR,
						TEMP: process.env.TEMP,
						TMP: process.env.TMP,
					}
				: { TMPDIR: process.env.TMPDIR }),
		},
	};
}

export const RECOVERY_CHECKPOINT_PAUSE_MS = 250;
/** Bounds process startup, before any job is sent or read view is open. */
const WORKER_STARTUP_MS = 15_000;
/** Time for the watchdog to report and exit before the parent stops the process. */
const WATCHDOG_REPORT_MS = 5_000;
const active = new Set<string>();
const released = new Map<string, number>();

function cancellation(options: VerificationOptions): RecoveryVerificationError | undefined {
	if (options.shutdownSignal?.aborted)
		return new RecoveryVerificationError("shutdown", "Recovery verification stopped for shutdown");
	if (options.signal?.aborted)
		return new RecoveryVerificationError(
			"cancelled",
			"Recovery verification cancelled",
			options.signal.reason,
		);
}

function waitForCheckpointWindow(ms: number, options: VerificationOptions): Promise<void> {
	return new Promise((resolve, reject) => {
		const dispose = () => {
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", abort);
			options.shutdownSignal?.removeEventListener("abort", abort);
		};
		const abort = () => {
			dispose();
			reject(cancellation(options));
		};
		const timer = setTimeout(() => {
			dispose();
			resolve();
		}, Math.ceil(ms));
		options.signal?.addEventListener("abort", abort);
		options.shutdownSignal?.addEventListener("abort", abort);
	});
}

function diagnosticWriter(path: string, options: VerificationOptions) {
	const { peerSiteId, isPeerCurrent } = options;
	if (peerSiteId === undefined || !isPeerCurrent?.()) return;
	try {
		using reader = new Database(path, { readonly: true });
		const expected = getRecoveryObligation(reader, peerSiteId);
		if (!expected) return;
		const epoch = getSyncRecoveryAttemptRevision(reader, peerSiteId);
		return (reason: StoredFailure | null) => {
			try {
				using db = new Database(path, { readwrite: true });
				db.exec("PRAGMA busy_timeout = 0");
				db.transaction(() => {
					if (
						isPeerCurrent() &&
						getSyncRecoveryAttemptRevision(db, peerSiteId) === epoch &&
						sameRecoveryGap(getRecoveryObligation(db, peerSiteId), expected)
					) {
						setSyncRecoveryVerificationFailure(db, peerSiteId, reason);
					}
				}).immediate();
			} catch {
				// An unavailable diagnostic store must not replace the result.
			}
		};
	} catch {
		// Diagnosing the attempt is best effort, including its initial gap read.
	}
}

function checkBudget(value: number | undefined, max: number, label: string) {
	if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > max)) {
		throw new RecoveryVerificationError(
			"invalid-options",
			`Invalid recovery verification ${label}`,
		);
	}
}

/** Proves one WAL view, not delivery or authority to acknowledge an HLC. See sync-protocol.md. */
export async function verifyRecoveryState(
	path: string,
	options: VerificationOptions = {},
	/** Alternate worker command for lifecycle tests. */
	command?: WorkerCommand,
): Promise<RecoveryVerification> {
	let filename: string;
	let key: string;
	try {
		filename = realpathSync(path);
		const { dev, ino } = statSync(filename, { bigint: true });
		key = ino === 0n ? filename : `${dev}:${ino}`;
	} catch {
		throw new RecoveryVerificationError(
			"read-failed",
			"Could not open recovery verification database",
		);
	}
	if (active.has(key))
		throw new RecoveryVerificationError("busy", "Recovery verification already running");
	active.add(key);
	let ranWorker = false;
	let updateStatus: ReturnType<typeof diagnosticWriter>;
	try {
		updateStatus = diagnosticWriter(filename, options);
		const aborted = cancellation(options);
		if (aborted) throw aborted;
		const remaining = (released.get(key) ?? 0) - performance.now();
		if (remaining > 0) await waitForCheckpointWindow(remaining, options);
		const stopped = cancellation(options);
		if (stopped) throw stopped;
		if (options.digestVersion !== undefined && options.digestVersion !== DIGEST_VERSION) {
			throw new RecoveryVerificationError(
				"unsupported-digest-version",
				"Unsupported recovery digest version",
			);
		}
		checkBudget(options.timeoutMs, MAX_VERIFICATION_MS, "timeout");
		checkBudget(options.pageSize, RECOVERY_PAGE_LIMIT, "page row budget");
		checkBudget(options.pageBytes, RECOVERY_PAGE_BYTES, "page byte budget");
		checkBudget(options.rangeBytes, RECOVERY_PAGE_BYTES, "range byte budget");
		ranWorker = true;
		const proof = await runWorker(filename, options, command ?? recoveryWorkerCommand());
		updateStatus?.(null);
		return proof;
	} catch (err) {
		if (
			err instanceof RecoveryVerificationError &&
			err.code !== "shutdown" &&
			err.code !== "invalid-options" &&
			err.code !== "busy" &&
			err.code !== "parent-stalled" &&
			err.code !== "clock-expired"
		) {
			const code = err.code;
			updateStatus?.(
				code === "worker-crashed" || code === "malformed-reply" || code === "startup-timeout"
					? "read-failed"
					: code,
			);
		}
		throw err;
	} finally {
		if (ranWorker) {
			const ready = performance.now() + RECOVERY_CHECKPOINT_PAUSE_MS;
			released.set(key, ready);
			setTimeout(() => {
				if (released.get(key) === ready) released.delete(key);
			}, RECOVERY_CHECKPOINT_PAUSE_MS).unref();
		}
		active.delete(key);
	}
}

function record(data: unknown): data is Record<string, unknown> {
	return typeof data === "object" && data !== null && !Array.isArray(data);
}

const supportedDigest = new RegExp(`^${DIGEST_VERSION}:[0-9a-f]{64}$`);

function isProof(data: unknown, peer: string | undefined): data is RecoveryVerification {
	if (
		!record(data) ||
		typeof data.digest !== "string" ||
		!supportedDigest.test(data.digest) ||
		!record(data.history)
	)
		return false;
	const { latestRetainedHlc, hlcFloor, gap } = data.history;
	if (latestRetainedHlc !== null && typeof latestRetainedHlc !== "string") return false;
	if (hlcFloor !== null && typeof hlcFloor !== "string") return false;
	return (
		gap === null ||
		(peer !== undefined &&
			record(gap) &&
			gap.peerSiteId === peer &&
			typeof gap.first_missed_hlc === "string" &&
			typeof gap.pruned_through_hlc === "string" &&
			gap.first_missed_hlc <= gap.pruned_through_hlc)
	);
}

function runWorker(
	path: string,
	options: VerificationOptions,
	command: WorkerCommand,
): Promise<RecoveryVerification> {
	const { pageSize, pageBytes, rangeBytes, peerSiteId } = options;
	return new Promise((resolve, reject) => {
		let jobSentAt = 0;
		const job: SnapshotJob = {
			path,
			options: { pageSize, pageBytes, rangeBytes, peerSiteId },
			timeoutMs: options.timeoutMs,
		};
		let timer: ReturnType<typeof setTimeout>;
		let proc: Subprocess;
		let finished = false;
		let ready = false;
		let budgetReceived = false;
		const fail = (code: FailureCode, message: string) =>
			finish(new RecoveryVerificationError(code, message));
		let parentStopped = false;
		const expire = () => {
			// A parent timer is only a process-lifetime backstop, never evidence
			// of verifier cost. Drain the final pipe after reaping before deciding.
			parentStopped = true;
			if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
		};
		const expireStartup = () =>
			fail("startup-timeout", "Recovery verification worker did not start in time");
		const armBackstop = (ms: number) => {
			clearTimeout(timer);
			const remaining = Math.max(0, jobSentAt + ms - performance.now());
			timer = setTimeout(expire, Math.ceil(remaining + WATCHDOG_REPORT_MS));
		};
		const crash = () =>
			fail(
				parentStopped ? "parent-stalled" : "worker-crashed",
				"Recovery verification worker exited without a final result",
			);
		const malformed = () => fail("malformed-reply", "Malformed recovery verification worker reply");
		const abort = () => {
			const error = cancellation(options);
			if (error) finish(error);
		};
		function finish(outcome: RecoveryVerification | RecoveryVerificationError) {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", abort);
			options.shutdownSignal?.removeEventListener("abort", abort);
			// Bun Worker.terminate cannot preempt sqlite3_step. Only drop the
			// slot after the OS has reaped this process and its WAL locks.
			if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
			void proc.exited.then(() => {
				if (outcome instanceof RecoveryVerificationError) reject(outcome);
				else resolve(outcome);
			}, reject);
		}
		function onReply(reply: unknown, final = false) {
			if (finished) return;
			if (typeof reply !== "string" || Buffer.byteLength(reply) > MAX_RECOVERY_REPLY_BYTES)
				return malformed();
			let data: unknown;
			try {
				data = JSON.parse(reply);
			} catch {
				return malformed();
			}
			if (!record(data)) return malformed();
			if (data.kind === "ready") {
				if (ready) return malformed();
				ready = true;
				jobSentAt = performance.now();
				armBackstop(options.timeoutMs ?? BASE_VERIFICATION_MS);
				try {
					proc.send(job);
				} catch {
					crash();
				}
				return;
			}
			if (!ready) return malformed();
			switch (data.kind) {
				case "budget": {
					if (
						budgetReceived ||
						typeof data.ms !== "number" ||
						!Number.isFinite(data.ms) ||
						data.ms < BASE_VERIFICATION_MS ||
						data.ms > MAX_VERIFICATION_MS
					)
						return malformed();
					budgetReceived = true;
					if (options.timeoutMs === undefined) armBackstop(data.ms);
					return;
				}
				case "deadline-exceeded":
					return fail("deadline-exceeded", "Recovery verification timed out");
				case "clock-expired":
					return fail(
						"clock-expired",
						"Recovery verification stopped after a clock change or suspension",
					);
				case "proof":
					return (final || budgetReceived) && isProof(data.proof, peerSiteId)
						? finish(data.proof)
						: malformed();
				case "schema-mismatch":
					return CONSISTENCY_TABLES.some((table) => table === data.table)
						? fail("schema-mismatch", `Missing or incomplete recovery table: ${data.table}`)
						: malformed();
				case "invalid-database":
					if (data.database === "wal")
						return fail("read-failed", "Recovery verification requires a file-backed WAL database");
					if (data.database === "encoding")
						return fail("read-failed", "Recovery verification requires a UTF-8 database");
					return malformed();
				case "invalid-row-image":
					return fail(
						"invalid-row-image",
						"Recovery verification encountered an invalid row image",
					);
				case "read-failed":
					return fail("read-failed", "Recovery verification could not read the snapshot");
				default:
					return malformed();
			}
		}
		try {
			proc = Bun.spawn({
				...command,
				// A dedicated pipe carries no data. Its writer lives as long as this
				// parent; closing it on process death wakes the child's watchdog.
				stdin: "pipe",
				stdout: "pipe",
				stderr: "ignore",
				ipc: (reply) => onReply(reply),
			});
		} catch {
			reject(
				new RecoveryVerificationError(
					"worker-crashed",
					"Could not start recovery verification worker",
				),
			);
			return;
		}
		timer = setTimeout(expireStartup, WORKER_STARTUP_MS);
		options.signal?.addEventListener("abort", abort);
		options.shutdownSignal?.addEventListener("abort", abort);
		void proc.exited.then(async () => {
			// Read at most one bounded final reply, even for a faulty executable.
			const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
			const chunks: Uint8Array[] = [];
			let bytes = 0;
			try {
				for (;;) {
					const { value, done } = await reader.read();
					if (done) break;
					bytes += value.byteLength;
					if (bytes > MAX_RECOVERY_REPLY_BYTES) {
						malformed();
						return;
					}
					chunks.push(value);
				}
				if (bytes) onReply(Buffer.concat(chunks).toString("utf8"), true);
				if (!finished) crash();
			} catch {
				crash();
			} finally {
				// An errored stream rejects cancel as well; the outcome is already settled.
				await reader.cancel().catch(() => {});
				reader.releaseLock();
			}
		}, crash);
	});
}
