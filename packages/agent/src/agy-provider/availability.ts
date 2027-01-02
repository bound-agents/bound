/**
 * Whether the Antigravity provider may be offered, and its quota
 * (2026-12-29-antigravity-external-turns.md R-ET26, R-ET28, R-ET29).
 */
import {
	AGY_BINARY_PATH,
	type AgyModel,
	agyArchFromUname,
	checkAgyBinaryDigest,
	exhaustedAgyModels,
	parseAgyUsage,
} from "@bound/llm";
import { type AgyTimers, realAgyTimers } from "../agy-guest/memory";

/** The slice of the guest's `exec` the check needs. */
type GuestExec = (command: string) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

export type AgyAvailability =
	| { available: true }
	/** `transient`: the check itself failed (guest exec or read), so a later check may pass. */
	| { available: false; reason: string; transient?: true };

/**
 * Checks the guest's `agy` binary against the digest this release declares
 * for the guest's architecture. Any mismatch or failure makes the provider
 * unavailable with a reason; it never throws (R-ET26). A failure to run the
 * check is marked `transient`; a mismatch or an undeclared arch is not.
 */
export async function verifyAgyBinary(exec: GuestExec): Promise<AgyAvailability> {
	try {
		const uname = await exec("uname -m");
		if (uname.exitCode !== 0) {
			return {
				available: false,
				reason: `could not read the guest's architecture (uname exit ${uname.exitCode}): ${uname.stderr.trim()}`,
				transient: true,
			};
		}
		const arch = agyArchFromUname(uname.stdout);
		const sum = await exec(`sha512sum '${AGY_BINARY_PATH}'`);
		if (sum.exitCode !== 0) {
			return {
				available: false,
				reason: `the agy binary could not be read: ${sum.stderr.trim()}`,
				transient: true,
			};
		}
		const check = checkAgyBinaryDigest(arch, sum.stdout.trim().split(/\s+/)[0] ?? "");
		return check.ok ? { available: true } : { available: false, reason: check.reason };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			available: false,
			reason: `could not check the agy binary: ${message}`,
			transient: true,
		};
	}
}

/** Longest gap between quota readings while Antigravity routes are in use (R-ET28). */
export const AGY_QUOTA_POLL_MS = 5 * 60_000;

export interface AgyQuotaPollerOptions {
	/** Runs `agy usage --json` and returns its stdout. */
	readUsage: () => Promise<string>;
	models: () => readonly AgyModel[];
	/** Whether any Antigravity route is in use; periodic readings happen only then. */
	inUse: () => boolean;
	/** Reports a model's route to routing as rate limited until `until` (epoch ms, R-ET29). */
	reportRateLimited: (modelId: string, until: number) => void;
	timers?: AgyTimers;
}

/**
 * Reads quota every {@link AGY_QUOTA_POLL_MS} while routes are in use, and at
 * once when an external turn or a one-off call fails (R-ET28). A failure that
 * arrives while a periodic reading runs gets one more reading right after it,
 * since that reading may predate the failure; failures that arrive while a
 * failure's own reading runs share it.
 */
export class AgyQuotaPoller {
	private readonly timers: AgyTimers;
	private timer: unknown = null;
	private running = false;
	private inFlight: Promise<void> | null = null;
	/** The running reading was started by a failure. */
	private inFlightForFailure = false;
	private dirty = false;

	constructor(private readonly options: AgyQuotaPollerOptions) {
		this.timers = options.timers ?? realAgyTimers;
	}

	start(): void {
		if (this.running) return;
		this.running = true;
		this.tick();
	}

	stop(): void {
		this.running = false;
		if (this.timer !== null) this.timers.clearTimeout(this.timer);
		this.timer = null;
	}

	/** An external turn or one-off call failed: read now (R-ET28). */
	onFailure(): void {
		if (!this.inFlight) {
			void this.poll();
			this.inFlightForFailure = true;
		} else if (!this.inFlightForFailure) this.dirty = true;
		this.schedule();
	}

	/** One reading; reports every model a spent limit covers. Never throws. */
	poll(): Promise<void> {
		if (this.inFlight) return this.inFlight;
		const run = (async () => {
			try {
				const usage = parseAgyUsage(await this.options.readUsage());
				const spent = exhaustedAgyModels(usage, this.options.models(), this.timers.now());
				for (const [modelId, until] of spent) this.options.reportRateLimited(modelId, until);
			} catch {
				// An unreadable reading reports nothing; the next one may succeed.
			}
		})();
		this.inFlight = run.finally(() => {
			if (this.inFlight !== tracked) return;
			this.inFlight = null;
			this.inFlightForFailure = false;
			if (this.dirty) {
				this.dirty = false;
				void this.poll();
				this.inFlightForFailure = true;
			}
		});
		const tracked = this.inFlight;
		return tracked;
	}

	private tick(): void {
		if (!this.running) return;
		if (this.options.inUse()) void this.poll();
		this.schedule();
	}

	private schedule(): void {
		if (!this.running) return;
		if (this.timer !== null) this.timers.clearTimeout(this.timer);
		this.timer = this.timers.setTimeout(() => {
			this.timer = null;
			this.tick();
		}, AGY_QUOTA_POLL_MS);
	}
}
