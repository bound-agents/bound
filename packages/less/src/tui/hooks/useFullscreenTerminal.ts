import type { Message } from "@bound/shared";
import { useStdout } from "ink";
import { useEffect } from "react";
import {
	createFullscreenTerminalController,
	formatFullscreenExitSummary,
	setFullscreenExitSummary,
} from "../util/fullscreen";

/**
 * Fullscreen terminal modes (#322): enter the alternate screen and SGR mouse
 * tracking on mount, restore both on unmount. A process `exit` listener
 * restores too, so SIGTERM / fatal paths that skip React teardown never
 * leave the shell in the alternate screen with mouse reporting on. The
 * controller is idempotent, so whichever path runs first wins.
 *
 * Also keeps the exit summary current; boundless.tsx prints it once Ink has
 * unmounted and the primary screen is back.
 */
export function useFullscreenTerminal(
	enabled: boolean,
	threadId: string,
	messages: readonly Message[],
): void {
	const { stdout } = useStdout();

	useEffect(() => {
		if (!enabled || !stdout) return;
		const controller = createFullscreenTerminalController((data) => stdout.write(data));
		controller.enter();
		const onExit = () => controller.restore();
		process.on("exit", onExit);
		return () => {
			process.off("exit", onExit);
			controller.restore();
		};
	}, [enabled, stdout]);

	useEffect(() => {
		if (!enabled) return;
		setFullscreenExitSummary(formatFullscreenExitSummary(threadId, messages));
	}, [enabled, threadId, messages]);
}
