import { createReadStream, openSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";

/**
 * Read-only, bounded search over one host's own `bound.log*` (#738). The host
 * that owns the log directory runs the search itself — in-process for the
 * local host, over the `log_search` durable-work relay kind for a peer — so a
 * sandboxed workspace never needs read access to the daemon's data dir.
 */

export const LOG_SEARCH_DEFAULT_MAX_LINES = 200;
export const LOG_SEARCH_MAX_LINES = 2000;
export const LOG_SEARCH_MAX_PATTERN_CHARS = 1024;
/** A longer matching line is cut to this many characters (`line_chars` records the original). */
export const LOG_SEARCH_MAX_LINE_CHARS = 4000;
/** Budget for all returned match text; older matches past it are omitted and counted. */
export const LOG_SEARCH_MAX_OUTPUT_CHARS = 192 * 1024;
/** First release whose relay processor serves `log_search`; older peers are rejected before relaying. */
export const LOG_SEARCH_MIN_VERSION = "0.0.309";

const LOG_FILE_RE = /^bound\.log(?:\.(\d+))?$/;
const TIME_RE = /"time":(\d{10,})/;

const isoTimestamp = z
	.string()
	.refine((s) => !Number.isNaN(Date.parse(s)), { message: "must be an ISO 8601 timestamp" });

/** `log_search` request payload. Strict so a newer requester's extra field fails loudly. */
export const logSearchRequestPayloadSchema = z
	.strictObject({
		pattern: z.string().min(1).max(LOG_SEARCH_MAX_PATTERN_CHARS),
		regex: z.boolean().optional(),
		ignore_case: z.boolean().optional(),
		since: isoTimestamp.optional(),
		until: isoTimestamp.optional(),
		max_lines: z.number().int().positive().max(LOG_SEARCH_MAX_LINES).optional(),
	})
	.superRefine((value, issues) => {
		if (!value.regex) return;
		try {
			new RegExp(value.pattern);
		} catch (error) {
			issues.addIssue({
				code: "custom",
				path: ["pattern"],
				message: `invalid regular expression: ${error instanceof Error ? error.message : String(error)}`,
			});
		}
	});

export type LogSearchRequest = z.infer<typeof logSearchRequestPayloadSchema>;

const logSearchMatchSchema = z.strictObject({
	file: z.string(),
	line: z.number().int().positive(),
	/** ISO time from the record's pino `time` field; null when the line carries none. */
	time: z.string().nullable(),
	text: z.string(),
	/** Original length when `text` was cut to {@link LOG_SEARCH_MAX_LINE_CHARS}. */
	line_chars: z.number().int().optional(),
});

const logSearchFileSchema = z.strictObject({
	name: z.string(),
	bytes: z.number().int().nonnegative(),
	error: z.string().optional(),
});

/** `log_search` answer, carried as the JSON `stdout` of a `result` response. */
export const logSearchResultSchema = z.strictObject({
	log_dir: z.string(),
	files: z.array(logSearchFileSchema),
	/** Kept matches, oldest first; always the most recent ones. */
	matches: z.array(logSearchMatchSchema),
	total_matches: z.number().int().nonnegative(),
	omitted_matches: z.number().int().nonnegative(),
	truncated: z.boolean(),
	truncated_reason: z.enum(["max_lines", "output_size"]).optional(),
	/** Directory-level failure (missing, access denied, no log files). */
	error: z.string().optional(),
});

export type LogSearchResult = z.infer<typeof logSearchResultSchema>;
type LogSearchMatch = z.infer<typeof logSearchMatchSchema>;
type LogSearchFile = z.infer<typeof logSearchFileSchema>;

/** Rotation generation: `bound.log` is 0 (newest), `bound.log.N` is N. */
function generation(name: string): number {
	const m = LOG_FILE_RE.exec(name);
	return m?.[1] ? Number(m[1]) : 0;
}

/** Name an fs failure by cause, so access denied never reads as a missing path. */
export function describeFsError(error: unknown, path: string): string {
	const code = (error as { code?: string } | null)?.code;
	if (code === "EACCES" || code === "EPERM") return `access denied: ${path}`;
	if (code === "ENOENT") return `not found: ${path}`;
	const message = error instanceof Error ? error.message : String(error);
	return `${code ?? "error"}: ${path}: ${message}`;
}

function buildMatcher(req: LogSearchRequest): (line: string) => boolean {
	if (req.regex) {
		const re = new RegExp(req.pattern, req.ignore_case ? "i" : "");
		return (line) => re.test(line);
	}
	if (req.ignore_case) {
		const needle = req.pattern.toLowerCase();
		return (line) => line.toLowerCase().includes(needle);
	}
	return (line) => line.includes(req.pattern);
}

function extractTimeMs(line: string): number | null {
	const m = TIME_RE.exec(line);
	if (!m?.[1]) return null;
	const ms = Number(m[1]);
	return Number.isFinite(ms) ? ms : null;
}

function toMatch(file: string, line: number, ms: number | null, text: string): LogSearchMatch {
	const cut = text.length > LOG_SEARCH_MAX_LINE_CHARS;
	return {
		file,
		line,
		time: ms === null ? null : new Date(ms).toISOString(),
		text: cut ? text.slice(0, LOG_SEARCH_MAX_LINE_CHARS) : text,
		...(cut ? { line_chars: text.length } : {}),
	};
}

/**
 * Search `logDir`'s `bound.log` and rotated `bound.log.N` files, oldest
 * generation first, for lines matching `req`. With a time window, lines without
 * a pino `time` are skipped. Keeps the most recent `max_lines` matches within
 * {@link LOG_SEARCH_MAX_OUTPUT_CHARS}; every omission is counted in
 * `omitted_matches` with a `truncated_reason`. Never writes.
 */
export async function searchLogDir(
	logDir: string,
	req: LogSearchRequest,
): Promise<LogSearchResult> {
	const maxLines = req.max_lines ?? LOG_SEARCH_DEFAULT_MAX_LINES;
	const matches = buildMatcher(req);
	const sinceMs = req.since === undefined ? null : Date.parse(req.since);
	const untilMs = req.until === undefined ? null : Date.parse(req.until);
	const windowed = sinceMs !== null || untilMs !== null;
	const files: LogSearchFile[] = [];
	const empty: LogSearchResult = {
		log_dir: logDir,
		files,
		matches: [],
		total_matches: 0,
		omitted_matches: 0,
		truncated: false,
	};

	let names: string[];
	try {
		names = readdirSync(logDir);
	} catch (error) {
		return { ...empty, error: describeFsError(error, logDir) };
	}
	const logFiles = names
		.filter((n) => LOG_FILE_RE.test(n))
		.sort((a, b) => generation(b) - generation(a));
	if (logFiles.length === 0) return { ...empty, error: `no bound.log files in ${logDir}` };

	const kept: LogSearchMatch[] = [];
	let total = 0;
	for (const name of logFiles) {
		const path = join(logDir, name);
		const file: LogSearchFile = { name, bytes: 0 };
		files.push(file);
		try {
			file.bytes = statSync(path).size;
			// Open eagerly so a permission failure surfaces here, not as a stream event.
			const fd = openSync(path, "r");
			const lines = createInterface({
				input: createReadStream(path, { fd, encoding: "utf8" }),
				crlfDelay: Number.POSITIVE_INFINITY,
			});
			let lineNo = 0;
			for await (const line of lines) {
				lineNo++;
				if (!matches(line)) continue;
				const ms = extractTimeMs(line);
				if (windowed) {
					if (ms === null) continue;
					if (sinceMs !== null && ms < sinceMs) continue;
					if (untilMs !== null && ms > untilMs) continue;
				}
				total++;
				kept.push(toMatch(name, lineNo, ms, line));
				if (kept.length > maxLines) kept.shift();
			}
		} catch (error) {
			file.error = describeFsError(error, path);
		}
	}

	// Spend the output budget on the newest matches.
	let start = kept.length;
	let chars = 0;
	for (let i = kept.length - 1; i >= 0; i--) {
		const cost = (kept[i]?.text.length ?? 0) + 64;
		if (chars + cost > LOG_SEARCH_MAX_OUTPUT_CHARS && start < kept.length) break;
		chars += cost;
		start = i;
	}
	const shown = kept.slice(start);
	const omitted = total - shown.length;
	const truncatedReason =
		shown.length < kept.length ? "output_size" : total > maxLines ? "max_lines" : undefined;
	return {
		...empty,
		matches: shown,
		total_matches: total,
		omitted_matches: omitted,
		truncated: omitted > 0,
		...(truncatedReason ? { truncated_reason: truncatedReason } : {}),
	};
}
