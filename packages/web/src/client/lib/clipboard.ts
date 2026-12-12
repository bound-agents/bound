/**
 * One-click copy (#631). `navigator.clipboard.writeText` needs a secure
 * context; plain-http LAN deployments fall back to a hidden textarea and
 * `document.execCommand("copy")`.
 */

interface ClipboardLike {
	writeText(text: string): Promise<void>;
}

/** Copy `text`; resolves true when one of the copy paths succeeded. */
export async function copyText(
	text: string,
	clipboard: ClipboardLike | undefined = globalThis.navigator?.clipboard,
	doc: Document | undefined = globalThis.document,
): Promise<boolean> {
	if (clipboard) {
		try {
			await clipboard.writeText(text);
			return true;
		} catch {
			// Fall through to the execCommand path.
		}
	}
	if (!doc?.body) return false;
	const area = doc.createElement("textarea");
	area.value = text;
	area.setAttribute("readonly", "");
	area.style.position = "fixed";
	area.style.opacity = "0";
	doc.body.appendChild(area);
	try {
		area.select();
		return typeof doc.execCommand === "function" && doc.execCommand("copy");
	} catch {
		return false;
	} finally {
		area.remove();
	}
}

/** How long a copy control shows its copied state. */
export const COPIED_FEEDBACK_MS = 1500;
