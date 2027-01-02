/**
 * Heartbeat and silence of an external turn
 * (2026-12-29-antigravity-external-turns.md R-ET151 to R-ET154).
 *
 * One monitor per harness, created when the harness process runs. While a
 * prompt is open it beats every {@link AGY_HEARTBEAT_MS} with the time since the
 * harness's last message (R-ET151, R-ET152). Silence is counted from the
 * latest of the harness's last message, a prompt being sent, and the end of
 * the last running tool call, background task, or timer; while any of those
 * runs, silence never fails the turn (R-ET153). Otherwise, at the silence
 * limit (a native turn's by default) `onSilence` fires once: the route has
 * failed and the caller stops the harness (R-ET154). After that, or after
 * `harnessEnded`, the monitor holds no timer.
 */
import { DEFAULT_SILENCE_TIMEOUT_MS } from "@bound/loop";
import { type AgyTimers, realAgyTimers } from "../agy-guest/memory";

export const AGY_HEARTBEAT_MS = 30_000;

export type AgyTurnWorkKind = "tool" | "background" | "timer";

export interface AgyTurnHeartbeat {
	sinceLastMessageMs: number;
	/** Tool calls, background tasks, and timers running. */
	running: number;
}

export interface AgyTurnMonitorOptions {
	timers?: AgyTimers;
	/** Default: a native turn's silence limit. */
	silenceLimitMs?: number;
	onHeartbeat: (beat: AgyTurnHeartbeat) => void;
	/** The route failed for silence; stop the harness. Called at most once. */
	onSilence: (silentMs: number) => void;
}

export class AgyTurnMonitor {
	private readonly timers: AgyTimers;
	private readonly silenceLimitMs: number;
	private openPrompts = 0;
	private running = true;
	private failedBySilence = false;
	private lastMessageAt: number;
	private quietSince: number;
	private readonly work = new Set<string>();
	private heartbeatTimer: unknown = null;
	private silenceTimer: unknown = null;

	constructor(private readonly options: AgyTurnMonitorOptions) {
		this.timers = options.timers ?? realAgyTimers;
		this.silenceLimitMs = options.silenceLimitMs ?? DEFAULT_SILENCE_TIMEOUT_MS;
		this.lastMessageAt = this.timers.now();
		this.quietSince = this.lastMessageAt;
	}

	/** The route failed for silence (R-ET154). */
	get failed(): boolean {
		return this.failedBySilence;
	}

	sinceLastMessageMs(): number {
		return this.timers.now() - this.lastMessageAt;
	}

	promptOpened(): void {
		this.openPrompts++;
		const now = this.timers.now();
		this.lastMessageAt = now;
		this.quietSince = now;
		if (this.openPrompts === 1) this.scheduleHeartbeat();
		this.refreshSilence();
	}

	promptResolved(): void {
		this.openPrompts = Math.max(0, this.openPrompts - 1);
		if (this.openPrompts === 0) this.clearHeartbeat();
		this.refreshSilence();
	}

	/** Any message from the harness. */
	message(): void {
		const now = this.timers.now();
		this.lastMessageAt = now;
		this.quietSince = now;
		this.refreshSilence();
	}

	/** Work began; the `kind:id` key must be unique among work still active. */
	workStarted(kind: AgyTurnWorkKind, id: string): void {
		this.work.add(`${kind}:${id}`);
		this.refreshSilence();
	}

	workEnded(kind: AgyTurnWorkKind, id: string): void {
		if (!this.work.delete(`${kind}:${id}`)) return;
		this.quietSince = this.timers.now();
		this.refreshSilence();
	}

	harnessEnded(): void {
		this.running = false;
		this.clearHeartbeat();
		this.clearSilence();
	}

	private active(): boolean {
		return this.running && !this.failedBySilence && this.openPrompts > 0;
	}

	private scheduleHeartbeat(): void {
		this.clearHeartbeat();
		if (!this.active()) return;
		this.heartbeatTimer = this.timers.setTimeout(() => {
			this.heartbeatTimer = null;
			if (!this.active()) return;
			this.options.onHeartbeat({
				sinceLastMessageMs: this.sinceLastMessageMs(),
				running: this.work.size,
			});
			this.scheduleHeartbeat();
		}, AGY_HEARTBEAT_MS);
	}

	private clearHeartbeat(): void {
		if (this.heartbeatTimer !== null) this.timers.clearTimeout(this.heartbeatTimer);
		this.heartbeatTimer = null;
	}

	private clearSilence(): void {
		if (this.silenceTimer !== null) this.timers.clearTimeout(this.silenceTimer);
		this.silenceTimer = null;
	}

	private refreshSilence(): void {
		this.clearSilence();
		if (!this.active() || this.work.size > 0) return;
		const wait = Math.max(0, this.quietSince + this.silenceLimitMs - this.timers.now());
		this.silenceTimer = this.timers.setTimeout(() => {
			this.silenceTimer = null;
			if (!this.active() || this.work.size > 0) return;
			this.failedBySilence = true;
			this.clearHeartbeat();
			this.options.onSilence(this.timers.now() - this.quietSince);
		}, wait);
	}
}
