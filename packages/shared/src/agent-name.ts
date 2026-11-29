import { MAX_AGENT_NAME_LENGTH } from "./types";

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * Validate and normalize a main-agent name (#339) for the write surfaces
 * (`boundctl set-agent-name`, `POST /api/agent-name`).
 *
 * The name is trimmed, must be non-empty, at most {@link MAX_AGENT_NAME_LENGTH}
 * characters, and free of control characters (newlines included): it is
 * rendered as a single-line `from="..."` envelope attribute and a UI label.
 * XML-special characters are kept; the annotator escapes them.
 */
export function normalizeAgentName(
	raw: string,
): { ok: true; value: string } | { ok: false; error: string } {
	const value = raw.trim();
	if (value.length === 0) {
		return { ok: false, error: "Agent name must not be empty" };
	}
	if (value.length > MAX_AGENT_NAME_LENGTH) {
		return {
			ok: false,
			error: `Agent name is ${value.length} characters, over the ${MAX_AGENT_NAME_LENGTH}-character cap`,
		};
	}
	if (CONTROL_CHARS.test(value)) {
		return { ok: false, error: "Agent name must not contain control characters or newlines" };
	}
	return { ok: true, value };
}
