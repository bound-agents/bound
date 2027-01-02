/**
 * The text a redacted message keeps (`REDACTED_CONTENT` in `@bound/core`). The
 * SPA cannot import core, so the value is repeated here; the server writes it.
 */
const REDACTED_CONTENT = "[redacted]";

export function isRedactedContent(content: string): boolean {
	return content === REDACTED_CONTENT;
}

interface RedactableRow {
	id: string;
	content: string;
}

/** The rows with `messageId` (or every row, when omitted) replaced by the redacted text. */
export function applyRedaction<T extends RedactableRow>(rows: T[], messageId?: string): T[] {
	return rows.map((row) =>
		messageId === undefined || row.id === messageId ? { ...row, content: REDACTED_CONTENT } : row,
	);
}
