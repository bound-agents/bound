import { Box, Text, useInput } from "ink";
import type React from "react";
import { useSyncExternalStore } from "react";
import { SessionHeader } from "../components/SessionHeader";
import { Spinner } from "../components/Spinner";
import { tokens } from "../theme";

/** Where startup is while the daemon comes online (#533). */
type StartupWaitPhase = "waiting" | "connecting" | "attaching";

export interface StartupWaitSnapshot {
	phase: StartupWaitPhase;
	/** Last transient failure (`connection refused`, `HTTP 503`), shown dimmed. */
	lastStatus: string | null;
}

/** Tiny external store the startup orchestrator pushes progress into. */
export class StartupWaitStore {
	private snapshot: StartupWaitSnapshot = { phase: "waiting", lastStatus: null };
	private readonly listeners = new Set<() => void>();

	getSnapshot = (): StartupWaitSnapshot => this.snapshot;

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

	update(next: Partial<StartupWaitSnapshot>): void {
		this.snapshot = { ...this.snapshot, ...next };
		for (const listener of this.listeners) listener();
	}
}

/** `m:ss` for the hold window (`2:00`). */
export function formatWaitWindow(ms: number): string {
	const total = Math.round(ms / 1000);
	return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export interface StartupWaitViewProps {
	url: string;
	commitHash: string;
	cwd: string;
	store: StartupWaitStore;
	windowMs: number;
	/** Epoch ms the hold window opened, so elapsed survives the view mounting late. */
	startedAt: number;
	onCancel: () => void;
	/** Fixed spinner frame for snapshot tests. */
	frame?: number;
}

const PHASE_LABEL: Record<StartupWaitPhase, string> = {
	waiting: "Waiting for Bound daemon at",
	connecting: "Daemon answered; connecting to",
	attaching: "Boarding thread on",
};

/**
 * Departure board shown while boundless holds for the daemon: the same
 * SessionHeader splash as the chat view above a rounded status box.
 */
export function StartupWaitView({
	url,
	commitHash,
	cwd,
	store,
	windowMs,
	startedAt,
	onCancel,
	frame,
}: StartupWaitViewProps): React.ReactElement {
	const { phase, lastStatus } = useSyncExternalStore(store.subscribe, store.getSnapshot);

	useInput((input, key) => {
		if (key.escape || (key.ctrl && input === "c")) onCancel();
	});

	const holding = phase === "waiting";
	return (
		<Box flexDirection="column" paddingX={1}>
			<SessionHeader commitHash={commitHash} cwd={cwd} />
			<Box
				marginTop={1}
				flexDirection="column"
				borderStyle="round"
				borderColor={holding ? tokens.startupHolding : tokens.startupArriving}
				paddingX={1}
			>
				<Text>
					{PHASE_LABEL[phase]} <Text bold>{url}</Text>
				</Text>
				<Box flexDirection="row">
					<Spinner startTime={startedAt} frame={frame} label={`/ ${formatWaitWindow(windowMs)}`} />
					{lastStatus && holding ? <Text dimColor>{` · ${lastStatus}`}</Text> : null}
				</Box>
				<Text dimColor>Ctrl+C or Esc to cancel</Text>
			</Box>
		</Box>
	);
}
