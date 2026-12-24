/**
 * Hybrid Logical Clock (HLC) implementation.
 *
 * Output format: {ISO-8601 timestamp}_{4-digit hex counter}_{site_id}
 * String comparison preserves causal order for newly generated clocks.
 */

/** Sentinel for "no events seen" — compares less than any real HLC. */
export const HLC_ZERO = "0000-00-00T00:00:00.000Z_0000_0000";

/**
 * Parse an HLC string into its three components.
 * Splits on the last two underscores, preserving wider legacy counters.
 */
export function parseHlc(hlc: string): [timestamp: string, counter: string, siteId: string] {
	const lastUnderscore = hlc.lastIndexOf("_");
	const siteId = hlc.substring(lastUnderscore + 1);
	const rest = hlc.substring(0, lastUnderscore);
	const secondUnderscore = rest.lastIndexOf("_");
	const counter = rest.substring(secondUnderscore + 1);
	const timestamp = rest.substring(0, secondUnderscore);
	return [timestamp, counter, siteId];
}

function incrementHlc(timestamp: string, counter: number, siteId: string): string {
	if (counter >= 0xffff) {
		// Legacy counters may already exceed ffff. Only a newer timestamp
		// can guarantee that the next clock sorts after every such input.
		const nextTimestamp = new Date(Date.parse(timestamp) + 1).toISOString();
		if (nextTimestamp <= timestamp) {
			throw new RangeError("HLC timestamp overflow");
		}
		return `${nextTimestamp}_0000_${siteId}`;
	}
	return `${timestamp}_${(counter + 1).toString(16).padStart(4, "0")}_${siteId}`;
}

/**
 * Generate a new HLC value.
 *
 * - If wall clock advanced past lastHlc's timestamp, resets counter to 0000.
 * - Otherwise, increments the counter, carrying overflow into the timestamp.
 */
export function generateHlc(wallClock: string, lastHlc: string | null, siteId: string): string {
	if (!lastHlc) {
		return `${wallClock}_0000_${siteId}`;
	}

	const [lastTs, lastCounter] = parseHlc(lastHlc);

	if (wallClock > lastTs) {
		return `${wallClock}_0000_${siteId}`;
	}

	return incrementHlc(lastTs, Number.parseInt(lastCounter, 16), siteId);
}

/**
 * Merge a local HLC with a received remote HLC to produce a value
 * greater than both, preserving causal ordering.
 */
export function mergeHlc(localHlc: string, remoteHlc: string, siteId: string): string {
	const now = new Date().toISOString();
	const [localTs, localCounter] = parseHlc(localHlc);
	const [remoteTs, remoteCounter] = parseHlc(remoteHlc);

	const maxTs = [now, localTs, remoteTs].sort().pop() as string;

	if (maxTs === now && now > localTs && now > remoteTs) {
		return `${now}_0000_${siteId}`;
	}

	const maxCounter = Math.max(
		Number.parseInt(localCounter, 16),
		Number.parseInt(remoteCounter, 16),
	);
	return incrementHlc(maxTs, maxCounter, siteId);
}
