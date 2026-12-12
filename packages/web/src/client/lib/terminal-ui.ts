/**
 * Pure helpers for the app-shell terminal drawer (#613): touch-key byte
 * sequences, the sticky Ctrl modifier, persisted drawer state, and the
 * mobile keyboard inset read from `visualViewport`.
 */

/** Keys a touch keyboard lacks, as the bytes a VT100-style terminal sends. */
export const TERMINAL_TOUCH_KEYS: ReadonlyArray<{ label: string; title: string; seq: string }> = [
	{ label: "Esc", title: "Escape", seq: "\x1b" },
	{ label: "Tab", title: "Tab", seq: "\t" },
	{ label: "←", title: "Left arrow", seq: "\x1b[D" },
	{ label: "↓", title: "Down arrow", seq: "\x1b[B" },
	{ label: "↑", title: "Up arrow", seq: "\x1b[A" },
	{ label: "→", title: "Right arrow", seq: "\x1b[C" },
];

/**
 * Apply a sticky Ctrl to typed input: the first character becomes its
 * control code (`c` → ETX, `[` → ESC, `?` → DEL); the rest pass through.
 */
export function applyCtrl(data: string): string {
	if (data.length === 0) return data;
	const first = data[0] as string;
	const rest = data.slice(1);
	if (first === "?") return `\x7f${rest}`;
	if (first === " " || first === "@" || first === "2") return `\x00${rest}`;
	const code = first.toUpperCase().charCodeAt(0);
	if (code >= 0x40 && code <= 0x5f) return String.fromCharCode(code & 0x1f) + rest;
	return data;
}

export interface TerminalDrawerState {
	open: boolean;
	activeId: string | null;
}

const STORAGE_KEY = "bound.terminal.drawer";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

/** The drawer state saved before a refresh; closed with no tab when absent or malformed. */
export function loadTerminalDrawerState(
	storage: StorageLike | null | undefined,
): TerminalDrawerState {
	const fallback: TerminalDrawerState = { open: false, activeId: null };
	if (!storage) return fallback;
	try {
		const parsed = JSON.parse(
			storage.getItem(STORAGE_KEY) ?? "null",
		) as Partial<TerminalDrawerState> | null;
		if (!parsed || typeof parsed !== "object") return fallback;
		return {
			open: parsed.open === true,
			activeId: typeof parsed.activeId === "string" ? parsed.activeId : null,
		};
	} catch {
		return fallback;
	}
}

export function saveTerminalDrawerState(
	storage: StorageLike | null | undefined,
	state: TerminalDrawerState,
): void {
	try {
		storage?.setItem(STORAGE_KEY, JSON.stringify(state));
	} catch {
		// Private mode or a full quota: the drawer just starts closed next time.
	}
}

/**
 * Pixels the on-screen keyboard covers at the bottom of the layout viewport:
 * what `innerHeight` shows beyond the visual viewport's bottom edge.
 */
export function keyboardInset(
	viewport: { height: number; offsetTop: number } | null | undefined,
	innerHeight: number,
): number {
	if (!viewport) return 0;
	return Math.max(0, Math.round(innerHeight - (viewport.height + viewport.offsetTop)));
}

/** Pick the tab to show: the saved one if it still exists, else the newest. */
export function pickActiveTerminal(
	ids: readonly string[],
	preferred: string | null,
): string | null {
	if (preferred && ids.includes(preferred)) return preferred;
	return ids.at(-1) ?? null;
}
