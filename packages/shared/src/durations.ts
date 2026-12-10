/// <reference lib="esnext.temporal" />
import { z } from "zod";

/**
 * Duration parsing for operator-authored config.
 *
 * Timeouts and intervals in `config-schemas.ts` were raw millisecond numbers:
 * `inference_timeout_ms: 300000` reads as five minutes only if you divide in
 * your head, and `1800000` is a bug waiting to be misread by an order of
 * magnitude. `Temporal.Duration` parses ISO 8601 durations, so the same field
 * accepts `"PT5M"` — self-describing, and validated by the runtime rather than
 * by a comment.
 *
 * `Temporal` was unavailable as a Bun global until 1.4 (bound#149, upstream
 * oven-sh/bun#15853), which is why these fields were numbers in the first
 * place. Bun 1.4 ships it, so the helpers below can rely on the global with no
 * polyfill.
 *
 * Numbers stay valid everywhere a duration is accepted. Every existing config
 * keeps parsing, and the field's canonical form remains milliseconds — the
 * string is a spelling of the number, not a competing representation, so
 * nothing downstream has to learn a new type.
 */

/**
 * Fields whose presence means the duration needs a calendar to resolve.
 * `Temporal.Duration.total()` refuses to convert days and larger without a
 * reference point (a "day" is 23, 24, or 25 hours across a DST boundary), and a
 * config timeout has no calendar anchor to offer, so these are rejected rather
 * than silently assumed to be 24-hour days.
 */
const CALENDAR_DEPENDENT_FIELDS = ["years", "months", "weeks", "days"] as const;

export class DurationParseError extends Error {
	constructor(
		readonly input: string,
		reason: string,
	) {
		super(`invalid duration ${JSON.stringify(input)}: ${reason}`);
		this.name = "DurationParseError";
	}
}

const isAsciiDigit = (c: number) => c >= 48 && c <= 57;

/** Parse a Go-style duration made from `h`, `m`, `s`, and `ms` components. */
function parseGoDurationMs(input: string): number | null {
	const factors = { ms: 1n, s: 1_000n, m: 60_000n, h: 3_600_000n } as const;
	let numerator = 0n;
	let scale = 1n;
	let i = 0;
	const n = input.length;
	if (n === 0) return null;
	while (i < n) {
		let j = i;
		while (j < n && isAsciiDigit(input.charCodeAt(j))) j++;
		if (j === i) return null;
		const whole = input.slice(i, j);
		let fraction = "";
		if (input[j] === "." && j + 1 < n && isAsciiDigit(input.charCodeAt(j + 1))) {
			let k = j + 1;
			while (k < n && isAsciiDigit(input.charCodeAt(k))) k++;
			fraction = input.slice(j + 1, k);
			j = k;
		}
		let unit: keyof typeof factors;
		if (input.startsWith("ms", j)) {
			unit = "ms";
			j += 2;
		} else if (input[j] === "h" || input[j] === "m" || input[j] === "s") {
			unit = input[j] as "h" | "m" | "s";
			j += 1;
		} else {
			return null;
		}
		let cut = fraction.length;
		while (cut > 0 && fraction.charCodeAt(cut - 1) === 48) cut--;
		const decimal = fraction.slice(0, cut);
		const denominator = 10n ** BigInt(decimal.length);
		const amount = BigInt(whole + decimal) * factors[unit];
		// All denominators are powers of ten. Balance once per component and
		// check the whole sum, since fractional components may add up to an integer.
		if (denominator > scale) {
			numerator *= denominator / scale;
			scale = denominator;
		}
		numerator += amount * (scale / denominator);
		i = j;
	}
	if (numerator % scale !== 0n) {
		throw new DurationParseError(input, "must be a whole number of milliseconds");
	}
	const total = Number(numerator / scale);
	if (!Number.isSafeInteger(total)) {
		throw new DurationParseError(input, "exceeds the safe integer millisecond range");
	}
	return total;
}

/**
 * Parse an ISO 8601 or Go-style duration string to whole milliseconds.
 *
 * Accepts the calendar-free ISO subset (`PT30S`, `PT5M`, `PT1H30M`, `PT0.5S`)
 * and Go-style shorthand (`30m`, `1h30m`). Rejects calendar-dependent ISO
 * durations because resolving them requires a reference date.
 */
export function parseDurationMs(input: string): number {
	const goDuration = parseGoDurationMs(input);
	return goDuration ?? parseIsoDurationMs(input);
}

/** Parse an ISO 8601 duration string to whole milliseconds. */
export function parseIsoDurationMs(input: string): number {
	let duration: Temporal.Duration;
	try {
		duration = Temporal.Duration.from(input);
	} catch (err) {
		throw new DurationParseError(input, err instanceof Error ? err.message : String(err));
	}

	const calendarField = CALENDAR_DEPENDENT_FIELDS.find((field) => duration[field] !== 0);
	if (calendarField !== undefined) {
		throw new DurationParseError(
			input,
			`${calendarField} require a calendar reference to convert; use hours or smaller (e.g. "PT24H" rather than "P1D")`,
		);
	}

	if (duration.sign < 0) {
		throw new DurationParseError(input, "must not be negative");
	}

	// Check the exact fields before total() can round a fraction away.
	if (duration.microseconds !== 0 || duration.nanoseconds !== 0) {
		throw new DurationParseError(input, "must be a whole number of milliseconds");
	}
	const total = duration.total({ unit: "millisecond" });
	if (!Number.isSafeInteger(total)) {
		throw new DurationParseError(input, "exceeds the safe integer millisecond range");
	}
	return total;
}

/** Validate a duration string while preserving the operator's spelling. */
export function durationStringSchema() {
	return z
		.string()
		.min(1)
		.superRefine((value, ctx) => {
			try {
				if (parseDurationMs(value) < 1) throw new DurationParseError(value, "must be positive");
			} catch (err) {
				ctx.addIssue({
					code: "custom",
					message: err instanceof DurationParseError ? err.message : String(err),
				});
			}
		});
}

/**
 * Zod schema for a config duration, in milliseconds.
 *
 * Accepts a raw millisecond number (every pre-existing config keeps parsing) or
 * an ISO 8601 duration string, and always *outputs* a number — so consumers
 * receive the same `number` they did before and no downstream code changes.
 *
 * @param options.min Floor for the resolved value. `0` allows the
 * disabled-sentinel some fields use; the default of `1` rejects it.
 */
export function durationMsSchema(options: { min?: number } = {}) {
	const min = options.min ?? 1;
	return z.union([z.number(), z.string().min(1)]).transform((value, ctx) => {
		let ms: number;
		if (typeof value === "number") {
			ms = value;
		} else {
			try {
				ms = parseIsoDurationMs(value);
			} catch (err) {
				ctx.addIssue({
					code: "custom",
					message: err instanceof DurationParseError ? err.message : String(err),
				});
				return z.NEVER;
			}
		}
		if (!Number.isSafeInteger(ms)) {
			ctx.addIssue({
				code: "custom",
				message: "duration must be a safe whole number of milliseconds",
			});
			return z.NEVER;
		}
		if (ms < min) {
			ctx.addIssue({
				code: "custom",
				message: `duration must be >= ${min}ms (got ${ms}ms${
					typeof value === "string" ? ` from ${JSON.stringify(value)}` : ""
				})`,
			});
			return z.NEVER;
		}
		return ms;
	});
}
