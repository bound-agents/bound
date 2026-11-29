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

/** Tag (with provenance disclaimer) that opens a `proactive` background-task notification. */
export const PROACTIVE_NOTIFICATION_PREFIX =
	"[notification from background task — agent-authored summary, unverified; verify against source thread before relying]";

const INTROSPECT_DISCLAIMER =
	"agent-authored framing, unverified; verify against source thread before relying";

/** Tag (with provenance disclaimer) that opens an `introspect` request from another thread. */
export function buildIntrospectNotificationPrefix(sourceThread: string): string {
	return `[introspect request from thread ${sourceThread} — ${INTROSPECT_DISCLAIMER}]`;
}

const INTROSPECT_PATTERN =
	/^\[introspect request from thread (.+?) — agent-authored framing, unverified; verify against source thread before relying\](?:\s*(.*))?$/s;

const TASK_COMPLETE_PATTERN = /^\[notification\] Task ".*" completed\./s;
const ADVISORY_PATTERN = /^\[notification\] New advisory:/;
const GENERIC_PATTERN = /^\[notification\](?:\s+|$)/;

export type NotificationVariant =
	"proactive" | "introspect" | "task_complete" | "advisory_created" | "generic";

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
	const introspect = INTROSPECT_PATTERN.exec(content);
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
	return { variant: "generic", title: "Notification", body };
}
