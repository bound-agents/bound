import { Text } from "ink";
import type React from "react";
import { useRef } from "react";
import { useSpinnerFrame } from "../util/frame-clock";

const SPINNER_CHARS = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏".split("");

/** The braille glyph for animation frame `frame`. */
export function spinnerGlyph(frame: number): string {
	return SPINNER_CHARS[
		((frame % SPINNER_CHARS.length) + SPINNER_CHARS.length) % SPINNER_CHARS.length
	];
}

/**
 * `⠋ 3s label` as a plain string. Shared by the live `<Spinner>` and the
 * fullscreen snapshot rows, which format their spinner line directly instead
 * of re-entering Ink's renderToString every frame (#535).
 */
export function formatSpinnerText(options: {
	frame: number;
	startTime: number;
	label?: string;
	now?: number;
}): string {
	const elapsed = Math.max(0, Math.floor(((options.now ?? Date.now()) - options.startTime) / 1000));
	return `${spinnerGlyph(options.frame)} ${elapsed}s${options.label ? ` ${options.label}` : ""}`;
}

export interface SpinnerProps {
	label?: string;
	/**
	 * Epoch ms anchoring the elapsed counter; defaults to mount time. Threaded
	 * for long-running operations (a Yard run) whose spinner label swaps in
	 * mid-flight — the elapsed must reflect the operation, not this component's
	 * mount.
	 */
	startTime?: number;
	/**
	 * Explicit animation frame index for stateless snapshot renders
	 * (`renderToString` viewport snapshots, where `useEffect` timers never
	 * fire). When omitted, the shared 4 Hz spinner clock (util/frame-clock.ts)
	 * drives the frame, so every live spinner on screen advances in phase.
	 */
	frame?: number;
}
export function Spinner({
	label,
	startTime,
	frame: externalFrame,
}: SpinnerProps): React.ReactElement {
	const clockFrame = useSpinnerFrame(externalFrame === undefined);
	const mountTime = useRef(Date.now());
	return (
		<Text>
			{formatSpinnerText({
				frame: externalFrame ?? clockFrame,
				startTime: startTime ?? mountTime.current,
				label,
			})}
		</Text>
	);
}
