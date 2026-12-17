import type { Message } from "@bound/shared";
import { useStdout } from "ink";
import { useEffect } from "react";
import {
	createFullscreenTerminalController,
	ENTER_FULLSCREEN,
	formatFullscreenExitSummary,
	setFullscreenExitSummary,
} from "../util/fullscreen";

/**
 * Terminal modes for the TUI (#322): enter the alternate screen and SGR mouse
 * tracking on mount, restore both on unmount. A process `exit` listener
 * restores too, so SIGTERM / fatal paths that skip React teardown never
 * leave the shell in the alternate screen with mouse reporting on. The
 * controller is idempotent, so whichever path runs first wins.
 *
 * Also keeps the exit summary current; boundless.tsx prints it once Ink has
 * unmounted and the primary screen is back.
 */
export function useFullscreenTerminal(threadId: string | null, messages: readonly Message[]): void {
	const { stdout, write } = useStdout();

	useEffect(() => {
		if (!stdout) return;
		const controller = createFullscreenTerminalController((data) => stdout.write(data));
		// Enter through Ink's own writer (#780). This effect runs after Ink has
		// painted its first frame on the primary screen; a raw write would leave
		// the incremental renderer believing that frame is on the fresh alternate
		// buffer, so rows that never change (the footer's thread id, the key-hint
		// row) would stay blank until a layout shift rewrote them. Ink's `write`
		// erases its frame, emits the sequence, then repaints the whole frame.
		// Restore stays a raw write: on teardown Ink must not repaint the frame
		// onto the primary screen.
		if (!controller.active) {
			write(ENTER_FULLSCREEN);
			controller.markEntered();
		}
		const onExit = () => controller.restore();
		process.on("exit", onExit);
		return () => {
			process.off("exit", onExit);
			controller.restore();
		};
	}, [stdout, write]);

	useEffect(() => {
		// A draft session (#541) has no thread to resume, so it leaves no summary.
		setFullscreenExitSummary(
			threadId === null ? null : formatFullscreenExitSummary(threadId, messages),
		);
	}, [threadId, messages]);
}
