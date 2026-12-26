/**
 * Notification text shapes shared by the writer (`formatNotification` in
 * `@bound/agent`) and the transcript surfaces (boundless TUI, web UI) that
 * render them (#323).
 *
 * Notifications land in `messages` as `role: "developer"` rows whose content
 * starts with a bracketed tag. The agent reads the full text, provenance
 * disclaimer included; the surfaces parse the tag back off so the operator
 * sees a labelled notification card with a clean body instead.
 */

/** Tag that opens `task_complete`, `advisory_created`, and generic notifications. */
export const NOTIFICATION_TAG_PREFIX = "[notification]";

/** How a thread run by the reading agent's own identity is labelled (#724). */
export const OWN_THREAD_LABEL = "you";

const THREAD_NOTE_SUFFIX = "unverified, check that thread before relying on it";

/**
 * Tag for a message one thread sent another through `notify` (#724). `sender`
 * is the sending agent as the receiver knows it: `you`, `main agent`, or
 * `aux agent <name>`. Every form says the user did not write the message.
 */
export function buildThreadNotePrefix(
	kind: "notification" | "introspect request",
	sender: string,
	sourceThread: string,
): string {
	if (sender === OWN_THREAD_LABEL) {
		return `[${kind} from your own thread ${sourceThread} — you wrote this there, the user did not; ${THREAD_NOTE_SUFFIX}]`;
	}
	const who =
		sender === "main agent" ? "the main agent" : sender === "aux agent" ? "an aux agent" : sender;
	return `[${kind} from ${who}'s thread ${sourceThread} — ${who} wrote this, the user did not; ${THREAD_NOTE_SUFFIX}]`;
}

const THREAD_NOTE_PATTERN =
	/^\[(notification|introspect request) from (?:your own|the main agent's|an aux agent's|aux agent [a-z0-9-]+'s) thread (\S+) — [^\]\n]*; unverified, check that thread before relying on it\](?:\s*(.*))?$/s;

/**
 * Tag for a `proactive` notification with no known sending agent: daemon
 * notices, and rows queued by builds that predate {@link buildThreadNotePrefix}.
 */
export const PROACTIVE_NOTIFICATION_PREFIX =
	"[notification from background task — agent-authored summary, unverified; verify against source thread before relying]";

const INTROSPECT_DISCLAIMER =
	"agent-authored framing, unverified; verify against source thread before relying";

/** Tag for an `introspect` request with no known sending agent (older queued rows). */
export function buildIntrospectNotificationPrefix(sourceThread: string): string {
	return `[introspect request from thread ${sourceThread} — ${INTROSPECT_DISCLAIMER}]`;
}

const INTROSPECT_PATTERN =
	/^\[introspect request from thread (.+?) — agent-authored framing, unverified; verify against source thread before relying\](?:\s*(.*))?$/s;

const TASK_COMPLETE_PATTERN = /^\[notification\] Task ".*" completed\./s;
const ADVISORY_PATTERN = /^\[notification\] New advisory:/;
const GENERIC_PATTERN = /^\[notification\](?:\s+|$)/;
/**
 * Opening line of an MCP OAuth wake (`formatWakeText` in `@bound/agent`):
 * `Authorization for MCP server "<name>" resolved|failed (challenge <id>)[: <reason>].`
 */
const MCP_AUTH_PREFIX = 'Authorization for MCP server "';

function isLineTerminator(ch: string | undefined): boolean {
	return ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
}

type McpAuthMatch = [string, "resolved" | "failed", string | undefined];

function matchMcpAuthLine(line: string): McpAuthMatch | null {
	if (!line.startsWith(MCP_AUTH_PREFIX)) return null;
	const n = line.length;
	const start = MCP_AUTH_PREFIX.length;
	let firstLt = n;
	let lastLt = -1;
	for (let k = 0; k < n; k++) {
		if (isLineTerminator(line[k])) {
			if (firstLt === n) firstLt = k;
			lastLt = k;
		}
	}
	let close = -1;
	let failedClose = -1;
	for (let q = line.indexOf('"', start); q !== -1 && q < firstLt; q = line.indexOf('"', q + 1)) {
		let status: "resolved" | "failed";
		let p: number;
		if (line.startsWith('" resolved (challenge ', q)) {
			status = "resolved";
			p = q + 22;
		} else if (line.startsWith('" failed (challenge ', q)) {
			status = "failed";
			p = q + 20;
		} else {
			continue;
		}
		if (close < p) {
			close = line.indexOf(")", p);
			if (close === -1) return null;
		}
		if (close === failedClose) continue;
		const server = line.slice(start, q);
		const t = close + 1;
		if (t === n || (t === n - 1 && line[t] === ".")) return [server, status, undefined];
		if (line[t] === ":") {
			let w = t + 1;
			while (w < n && /\s/.test(line[w] ?? "")) w++;
			if (lastLt < w) {
				const end = w < n && line[n - 1] === "." ? n - 1 : n;
				return [server, status, line.slice(w, end)];
			}
		}
		failedClose = close;
	}
	return null;
}

/** Wake event type for MCP OAuth challenge settlement (see `wakeWaitersForChallenge`). */
export const MCP_AUTH_RESOLUTION_EVENT = "mcp_auth_resolution";

export type NotificationVariant =
	| "proactive"
	| "introspect"
	| "task_complete"
	| "advisory_created"
	| "mcp_auth_resolution"
	| "generic";

export interface ParsedNotification {
	variant: NotificationVariant;
	/** Header label: "Notification" or "Introspect". */
	title: string;
	/** Short qualifier shown beside the title, when the variant has one. */
	subtitle?: string;
	/** Source thread id, for `introspect` notifications. */
	sourceThread?: string;
	/** The notification text with its tag and disclaimer removed. May be empty. */
	body: string;
}

/**
 * Recognize a notification developer-message and split it into a display
 * header and a clean body. Returns null for any other developer text (warm
 * pokes, task wakeups, client-tool notices, plain context notes).
 */
export function parseNotificationMessage(content: string): ParsedNotification | null {
	if (content.startsWith(PROACTIVE_NOTIFICATION_PREFIX)) {
		return {
			variant: "proactive",
			title: "Notification",
			subtitle: "background task",
			body: content.slice(PROACTIVE_NOTIFICATION_PREFIX.length).trim(),
		};
	}
	const note = THREAD_NOTE_PATTERN.exec(content);
	if (note?.[1] === "notification") {
		return {
			variant: "proactive",
			title: "Notification",
			subtitle: "background task",
			body: (note[3] ?? "").trim(),
		};
	}
	const introspect = note ? [note[0], note[2], note[3]] : INTROSPECT_PATTERN.exec(content);
	if (introspect) {
		const sourceThread = introspect[1] ?? "unknown";
		return {
			variant: "introspect",
			title: "Introspect",
			subtitle: `from ${sourceThread}`,
			sourceThread,
			body: (introspect[2] ?? "").trim(),
		};
	}
	if (!GENERIC_PATTERN.test(content)) return null;
	const body = content.slice(NOTIFICATION_TAG_PREFIX.length).trim();
	if (TASK_COMPLETE_PATTERN.test(content)) {
		return { variant: "task_complete", title: "Notification", subtitle: "task complete", body };
	}
	if (ADVISORY_PATTERN.test(content)) {
		return { variant: "advisory_created", title: "Notification", subtitle: "advisory", body };
	}
	const mcpAuth = parseMcpAuthBody(body);
	if (mcpAuth) return mcpAuth;
	return { variant: "generic", title: "Notification", body };
}

/**
 * Recognize an MCP OAuth wake body — either the readable wake text, or a
 * legacy row whose body is the raw JSON wake payload (`{"event_type":
 * "mcp_auth_resolution","text":…}`) persisted before the formatter knew the
 * shape. The card keeps only the operator-facing lines: the outcome line and,
 * on failure, the grant-state line. The rest of the wake text is guidance for
 * the model.
 */
function parseMcpAuthBody(body: string): ParsedNotification | null {
	let text = body;
	if (body.startsWith("{")) {
		let payload: unknown;
		try {
			payload = JSON.parse(body);
		} catch {
			return null;
		}
		if (typeof payload !== "object" || payload === null) return null;
		const record = payload as Record<string, unknown>;
		if ((record.type ?? record.event_type) !== MCP_AUTH_RESOLUTION_EVENT) return null;
		text = typeof record.text === "string" ? record.text.trim() : "";
		if (matchMcpAuthLine(text.split("\n")[0] ?? "") === null) {
			return {
				variant: "mcp_auth_resolution",
				title: "Notification",
				subtitle: "MCP authorization",
				body: text,
			};
		}
	}
	const lines = text.split("\n");
	const match = matchMcpAuthLine(lines[0] ?? "");
	if (!match) return null;
	const [server, status, reason] = match;
	const readable =
		status === "resolved"
			? `Authorization for MCP server "${server}" resolved.`
			: [
					`Authorization for MCP server "${server}" failed${reason ? `: ${reason}` : ""}.`,
					...(lines[1] ? [lines[1].trim()] : []),
				].join("\n");
	return {
		variant: "mcp_auth_resolution",
		title: "Notification",
		subtitle: `MCP authorization ${status}`,
		body: readable,
	};
}
