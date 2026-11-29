import type { Logger } from "@bound/shared";

/** The slice of the discord.js client the tracker needs: channel lookup. */
interface TypingClient {
	channels: { fetch(channelId: string): Promise<unknown> };
}

interface TypingTrackerOptions {
	/** Re-send interval. Discord clears a typing indicator after ~10 s. */
	refreshMs?: number;
	/**
	 * Hard cap on one lease. Every `start` pushes the deadline out again. The
	 * cap ends ghost typing when the loop runs on another host and the local
	 * `idle` signal never arrives.
	 */
	capMs?: number;
}

export interface TypingTracker {
	/** Starts (or extends) the channel's lease and pulses typing immediately. */
	start(channelId: string): void;
	stop(channelId: string): void;
	isActive(channelId: string): boolean;
	stopAll(): void;
}

interface Lease {
	refresh: ReturnType<typeof setInterval>;
	cap: ReturnType<typeof setTimeout>;
}

/**
 * Tracks one typing lease per Discord channel. A lease re-sends `sendTyping()`
 * every `refreshMs` until `stop`, the `capMs` deadline, or the first rejected
 * pulse (for example, the bot lacks Send Messages in the channel).
 */
export function createTypingTracker(
	client: TypingClient,
	logger: Logger,
	{ refreshMs = 8000, capMs = 120_000 }: TypingTrackerOptions = {},
): TypingTracker {
	const leases = new Map<string, Lease>();

	function stop(channelId: string): void {
		const lease = leases.get(channelId);
		if (!lease) return;
		clearInterval(lease.refresh);
		clearTimeout(lease.cap);
		leases.delete(channelId);
	}

	function armCap(channelId: string): ReturnType<typeof setTimeout> {
		const cap = setTimeout(() => stop(channelId), capMs);
		cap.unref?.();
		return cap;
	}

	async function pulse(channelId: string, lease: Lease): Promise<void> {
		try {
			const channel = (await client.channels.fetch(channelId)) as {
				sendTyping?: () => Promise<unknown>;
			} | null;
			if (typeof channel?.sendTyping !== "function") {
				throw new Error("channel has no sendTyping()");
			}
			await channel.sendTyping();
		} catch (err) {
			logger.debug("[discord-typing] sendTyping failed; ending typing lease", {
				channelId,
				error: String(err),
			});
			// A newer lease for the same channel is not ours to end.
			if (leases.get(channelId) === lease) stop(channelId);
		}
	}

	return {
		start(channelId) {
			const existing = leases.get(channelId);
			if (existing) {
				clearTimeout(existing.cap);
				existing.cap = armCap(channelId);
				return;
			}
			const lease: Lease = {
				refresh: setInterval(() => void pulse(channelId, lease), refreshMs),
				cap: armCap(channelId),
			};
			lease.refresh.unref?.();
			leases.set(channelId, lease);
			void pulse(channelId, lease);
		},
		stop,
		isActive(channelId) {
			return leases.has(channelId);
		},
		stopAll() {
			for (const channelId of Array.from(leases.keys())) stop(channelId);
		},
	};
}
