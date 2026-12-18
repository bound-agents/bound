import { createReadStream, openSync, readdirSync, statSync } from "node:fs";
import { constants } from "node:os";
import { dirname, join } from "node:path";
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

/** A real daemon opens <data_dir>/bound.db alongside its supervisor log. */
export function resolveServiceLogDir(dbFilename: string): string {
	return dbFilename && dbFilename !== ":memory:"
		? dirname(dbFilename)
		: join(process.cwd(), "data");
}

const isoTimestamp = z
	.string()
	.refine((s) => !Number.isNaN(Date.parse(s)), { message: "must be an ISO 8601 timestamp" });

/** `log_search` request payload. Strict so a newer requester's extra field fails loudly. */
export const logSearchRequestPayloadSchema = z
	.strictObject({
		pattern: z.string().min(1).max(LOG_SEARCH_MAX_PATTERN_CHARS),
		// The wire value names the filtered view. A peer with a raw supervisor
		// source must reject this request before it reads or persists any lines.
		source: z.enum(["daemon", "supervisor_events"]).optional(),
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

function extractDaemonTimeMs(line: string): number | null {
	const match = TIME_RE.exec(line);
	if (!match?.[1]) return null;
	const ms = Number(match[1]);
	return ms <= 8.64e15 ? ms : null;
}

const SUPERVISOR_START =
	/^supervisor started \(pid ([1-9]\d{0,9}), commit ([0-9a-f]{7,40}|dev|unknown), capabilities (env-reread,reexec|env-reread|none)\)$/;
const SUPERVISOR_CHILD_START = /^daemon (started|restarted) \(pid ([1-9]\d{0,9})\)$/;
const SUPERVISOR_EXIT = /^daemon exited with (?:code (-?\d{1,10})|(SIG[A-Z0-9]+))$/;
const WINDOWS_PREFIX = /^\[(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)\] \[bound-service\] /;
const WINDOWS_SPAWN = /^spawned supervisor pid ([1-9]\d{0,9})$/;
const WINDOWS_EXIT = /^supervisor exited with code (\d{1,10})$/;
const WINDOWS_SPAWN_FAILURE = /^CreateProcessW failed with Win32 error (\d{1,10})$/;
const SUPERVISOR_FIXED_EVENTS = new Set([
	"daemon stopped",
	"daemon exited cleanly",
	"daemon requested a restart",
	"daemon requested more than 5 restarts within 60s; giving up",
	"re-exec requested; draining the daemon before replacing the supervisor",
]);
const WINDOWS_FIXED_EVENTS = new Set([
	"stopped",
	"supervisor asked to be relaunched; starting it again",
	"supervisor did not exit within 40s; terminating job",
]);
// Failure details can contain paths, argv, environment names, or exception
// text. Recognize these supervisor emissions but never retain their suffixes.
const SUPERVISOR_FAILURES = [
	["failed to spawn ", "failed to spawn daemon"],
	["checking for an interrupted upgrade failed: ", "checking for an interrupted upgrade failed"],
	["writing the daemon stop file failed: ", "writing the daemon stop file failed"],
	["writing the daemon restart file failed: ", "writing the daemon restart file failed"],
	["re-exec failed: ", "re-exec failed"],
] as const;

function u32(value: string | undefined): number | null {
	if (value === undefined) return null;
	const n = Number(value);
	return Number.isInteger(n) && n >= 0 && n <= 0xffffffff ? n : null;
}

function supervisorMessage(body: string): string | null {
	if (SUPERVISOR_FIXED_EVENTS.has(body)) return body;
	const start = SUPERVISOR_START.exec(body);
	if (start && u32(start[1]) !== null) {
		return `supervisor started (pid ${Number(start[1])}, commit ${start[2]}, capabilities ${start[3]})`;
	}
	const child = SUPERVISOR_CHILD_START.exec(body);
	if (child && u32(child[2]) !== null) return `daemon ${child[1]} (pid ${Number(child[2])})`;
	const exit = SUPERVISOR_EXIT.exec(body);
	if (exit?.[2] && Object.hasOwn(constants.signals, exit[2]))
		return `daemon exited with ${exit[2]}`;
	if (exit?.[1]) {
		const code = Number(exit[1]);
		if (code >= -0x80000000 && code <= 0xffffffff) return `daemon exited with code ${code}`;
	}
	for (const [prefix, event] of SUPERVISOR_FAILURES) {
		if (body.startsWith(prefix)) return event;
	}
	return null;
}

function windowsServiceMessage(body: string): string | null {
	if (WINDOWS_FIXED_EVENTS.has(body)) return body;
	const pid = u32(WINDOWS_SPAWN.exec(body)?.[1]);
	if (pid !== null) return `spawned supervisor pid ${pid}`;
	const code = u32(WINDOWS_EXIT.exec(body)?.[1]);
	if (code !== null) return `supervisor exited with code ${code}`;
	const error = u32(WINDOWS_SPAWN_FAILURE.exec(body)?.[1]);
	return error === null ? null : `CreateProcessW failed with Win32 error ${error}`;
}

/** Project the actual supervisor/SCM formats onto a closed vocabulary before matching or relaying. */
function projectServiceEvent(line: string): { text: string; ms: number | null } | null {
	const supervisorPrefix = "[supervise] ";
	if (line.startsWith(supervisorPrefix)) {
		const text = supervisorMessage(line.slice(supervisorPrefix.length));
		return text === null ? null : { text: `${supervisorPrefix}${text}`, ms: null };
	}
	const prefix = WINDOWS_PREFIX.exec(line);
	const timestamp = prefix?.[1];
	if (!timestamp) return null;
	const ms = Date.parse(timestamp);
	if (!Number.isFinite(ms) || new Date(ms).toISOString() !== timestamp) return null;
	const text = windowsServiceMessage(line.slice(prefix[0].length));
	return text === null ? null : { text: `[bound-service] ${text}`, ms };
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
 * Search `logDir`'s `bound.log` plus numbered rotations (oldest first), or an
 * allowlisted event view of `service.log`. Time windows skip untimed matches.
 * Keeps the most recent `max_lines` matches within {@link LOG_SEARCH_MAX_OUTPUT_CHARS};
 * all older matching records outside the cap are counted in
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

	let logFiles: string[];
	const supervisor = req.source === "supervisor_events";
	if (supervisor) {
		logFiles = ["service.log"];
	} else {
		try {
			logFiles = readdirSync(logDir)
				.filter((n) => LOG_FILE_RE.test(n))
				.sort((a, b) => generation(b) - generation(a));
		} catch (error) {
			return { ...empty, error: describeFsError(error, logDir) };
		}
		if (logFiles.length === 0) return { ...empty, error: `no bound.log files in ${logDir}` };
	}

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
				const event = supervisor ? projectServiceEvent(line) : null;
				if (supervisor && event === null) continue;
				const text = event ? event.text : line;
				if (!matches(text)) continue;
				const ms = event ? event.ms : extractDaemonTimeMs(line);
				if (windowed) {
					if (ms === null) continue;
					if (sinceMs !== null && ms < sinceMs) continue;
					if (untilMs !== null && ms > untilMs) continue;
				}
				total++;
				kept.push(toMatch(name, lineNo, ms, text));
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
