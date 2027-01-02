/**
 * Print-mode (`agy --output-format stream-json`) results, and the outcome
 * Bound reports for each (2026-12-29-antigravity-external-turns.md R-ET9,
 * R-ET12, R-ET16, R-ET17).
 *
 * Print mode writes newline-delimited JSON events; the last `result` event
 * holds the status, the answer, any structured output, and the usage of the
 * whole call. Lines that are not JSON are skipped: the harness may print
 * notices around its events.
 */

/**
 * Token counts in Bound's convention (the `done` chunk's `usage`): `input` is
 * only the uncached input, `cacheRead` the cached part. agy 1.6.5 already
 * reports `input_tokens` without the cached part (`total_tokens` =
 * `input_tokens` + `output_tokens`), so it is taken as is.
 */
export interface AgyPrintUsage {
	/** Uncached input tokens. */
	input: number;
	/** Thinking is counted in output. */
	output: number;
	cacheRead: number;
}

export interface AgyPrintResult {
	status: string;
	response: string;
	structured: unknown;
	error: string | null;
	usage: AgyPrintUsage | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

const count = (value: unknown): number =>
	typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

/** The last `result` event of a print-mode run, or null when it printed none. */
export function parseAgyPrintResult(stdout: string): AgyPrintResult | null {
	let last: Record<string, unknown> | null = null;
	for (const line of stdout.split("\n")) {
		const text = line.trim();
		if (!text.startsWith("{")) continue;
		let event: unknown;
		try {
			event = JSON.parse(text);
		} catch {
			continue;
		}
		if (isRecord(event) && event.event === "result" && isRecord(event.result)) last = event.result;
	}
	if (!last) return null;
	const usage = isRecord(last.usage) ? last.usage : null;
	const cacheRead = usage ? count(usage.cache_read_tokens) : 0;
	return {
		status: typeof last.status === "string" ? last.status : "",
		response: typeof last.response === "string" ? last.response : "",
		structured: last.structured_output ?? null,
		error: typeof last.error === "string" && last.error !== "" ? last.error : null,
		usage: usage
			? {
					input: count(usage.input_tokens),
					output: count(usage.output_tokens),
					cacheRead,
				}
			: null,
	};
}

/**
 * Bound's outcomes for a one-off call (R-ET17). `empty` is an answer that is
 * neither refused nor cancelled and holds nothing: a route failure (R-ET16).
 * An answer cut at the output limit is `completed` with `finish: "length"`,
 * its partial text kept: a normal response, not a route failure (R-ET19).
 */
export type AgyPrintOutcome =
	| {
			kind: "completed";
			text: string;
			structured: unknown;
			usage: AgyPrintUsage | null;
			finish: "stop" | "length";
	  }
	| { kind: "empty"; usage: AgyPrintUsage | null }
	| { kind: "refused"; message: string }
	| { kind: "cancelled" }
	| { kind: "rate_limited"; message: string }
	| { kind: "signed_out"; message: string }
	| { kind: "transport"; message: string };

const CANCELLED = new Set(["CANCELLED", "CANCELED"]);
const REFUSED = /blocked by content safety|STATUS_BLOCKED_CONTENT|\bSAFETY\b|PROHIBITED_CONTENT/i;
const RATE_LIMITED = /RESOURCE_EXHAUSTED|QUOTA_EXHAUSTED|rate limit|quota/i;
const SIGNED_OUT = /not logged in|UNAUTHENTICATED|sign in|log in again/i;
const OUTPUT_LIMIT = /MAX_TOKENS|max_output_tokens|output limit/i;
const FLAG_ERROR = /flags? provided but not defined|unknown (shorthand )?flag/i;

function hasAnswer(text: string, structured: unknown): boolean {
	return text.trim() !== "" || (structured !== null && structured !== undefined);
}

/**
 * The outcome of a print-mode run. `stderrTail` is a bounded tail of the
 * process's stderr, used only to classify a run that printed no result; it
 * never appears in the outcome (R-ET169).
 */
export function classifyAgyPrintOutput(
	stdout: string,
	exitCode: number | null,
	stderrTail = "",
): AgyPrintOutcome {
	const r = parseAgyPrintResult(stdout);
	if (!r) {
		if (FLAG_ERROR.test(stderrTail)) {
			return { kind: "transport", message: `agy rejected its arguments (exit ${exitCode})` };
		}
		if (REFUSED.test(stderrTail)) return { kind: "refused", message: "agy refused the request" };
		if (SIGNED_OUT.test(stderrTail)) return { kind: "signed_out", message: "agy is not signed in" };
		if (RATE_LIMITED.test(stderrTail)) {
			return { kind: "rate_limited", message: "agy reported a spent quota" };
		}
		return { kind: "transport", message: `agy printed no result (exit ${exitCode})` };
	}
	if (CANCELLED.has(r.status)) return { kind: "cancelled" };
	const failure = r.error ?? (r.status === "SUCCESS" ? null : `agy ended with status ${r.status}`);
	const completed = (finish: "stop" | "length"): AgyPrintOutcome => ({
		kind: "completed",
		text: r.response,
		structured: r.structured,
		usage: r.usage,
		finish,
	});
	if (failure === null || (r.status === "SUCCESS" && hasAnswer(r.response, r.structured))) {
		return hasAnswer(r.response, r.structured)
			? completed("stop")
			: { kind: "empty", usage: r.usage };
	}
	if (REFUSED.test(failure)) return { kind: "refused", message: failure };
	if (SIGNED_OUT.test(failure)) return { kind: "signed_out", message: failure };
	if (RATE_LIMITED.test(failure)) return { kind: "rate_limited", message: failure };
	if (OUTPUT_LIMIT.test(failure)) {
		return hasAnswer(r.response, r.structured)
			? completed("length")
			: { kind: "empty", usage: r.usage };
	}
	return { kind: "transport", message: failure };
}
