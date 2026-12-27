/**
 * Ctrl-C cancellation state machine.
 */

export interface CancelDeps {
	cancelThread: (threadId: string) => Promise<void>;
	abortInFlightTools: () => void;
	gracefulExit: () => Promise<void>;
	dismissModal: () => boolean; // returns true if modal was open and dismissed
	showHint: (message: string) => void;
	showError: (message: string) => void;
}

/**
 * CancelStateMachine manages Ctrl-C handling with the following state machine:
 *
 * States:
 * - turnActive: boolean - whether an agent turn is currently running
 * - modalOpen: boolean - whether a modal dialog is open
 * - transitionInFlight: boolean - whether a thread transition is in progress
 * - canceledThisTurn: boolean - whether we already called cancel for this turn
 * - activeSinceCancel: boolean - whether an active status arrived after that cancel
 * - cancelFailed: boolean - whether that cancel request failed
 * - lastCtrlCTime: number - timestamp of last Ctrl-C press
 * - deferredCtrlC: boolean - whether a Ctrl-C was deferred during transition
 *
 * Behavior:
 * 1. Modal open: Dismiss modal, do not count toward exit sequence
 * 2. Transition in flight: Defer the Ctrl-C until transition settles
 * 3. Active turn, first press: Cancel thread and abort tools
 * 4. Active turn, second press within 2s: Exit gracefully
 *    Later than that: cancel again if the request failed or an active status arrived
 *    since, else show hint
 * 5. Idle, first press: Show hint
 * 6. Idle, second press within 2s: Exit gracefully
 */
export class CancelStateMachine {
	private lastCtrlCTime = 0;
	private canceledThisTurn = false;
	private activeSinceCancel = false;
	private cancelFailed = false;
	private deferredCtrlC = false;

	turnActive = false;
	modalOpen = false;
	transitionInFlight = false;

	constructor(
		private threadId: string,
		private deps: CancelDeps,
		private readonly clock: () => number = Date.now,
	) {}

	/**
	 * Update the thread ID after a thread transition.
	 * Used when /attach or /clear changes the active thread.
	 */
	setThreadId(threadId: string): void {
		this.threadId = threadId;
	}

	/**
	 * Handle Ctrl-C press. Implements the full state machine.
	 */
	async onCtrlC(): Promise<void> {
		// Modal open - dismiss and return (doesn't count toward exit)
		if (this.modalOpen) {
			const wasDismissed = this.deps.dismissModal();
			if (wasDismissed) {
				this.modalOpen = false;
				return;
			}
		}

		// Transition in flight - defer and return
		if (this.transitionInFlight) {
			this.deferredCtrlC = true;
			return;
		}

		const now = this.clock();
		const withinTwoSeconds = now - this.lastCtrlCTime < 2000;

		if (this.turnActive) {
			// Active turn path
			const mayCancelAgain = this.activeSinceCancel || this.cancelFailed;
			if (!this.canceledThisTurn || (mayCancelAgain && !withinTwoSeconds)) {
				// First press during turn - cancel and abort. Recorded before the request, so
				// a status or message that arrives while it is open is not overwritten.
				this.canceledThisTurn = true;
				this.activeSinceCancel = false;
				this.cancelFailed = false;
				this.lastCtrlCTime = now;
				try {
					await this.deps.cancelThread(this.threadId);
				} catch (error) {
					// The turn may have ended meanwhile; then there is nothing left to cancel.
					if (!this.turnActive) return;
					// A second press inside the window still exits, so a failure cannot trap the user.
					this.cancelFailed = true;
					const reason = error instanceof Error ? error.message : String(error);
					this.deps.showError(
						`Cancel failed: ${reason}. The turn may still be running. Wait two seconds, then press Ctrl-C to try again.`,
					);
					return;
				}
				this.deps.abortInFlightTools();
			} else if (withinTwoSeconds) {
				// Second press within 2s - exit gracefully
				await this.deps.gracefulExit();
			} else {
				// Cancel was called but 2-second window expired - show hint for fresh exit press
				this.deps.showHint("Press Ctrl-C again to exit");
				this.lastCtrlCTime = now;
			}
		} else {
			// Idle path
			if (withinTwoSeconds) {
				// Second press within 2s - exit gracefully
				await this.deps.gracefulExit();
			} else {
				// First press - show hint
				this.deps.showHint("Press Ctrl-C again to exit");
				this.lastCtrlCTime = now;
			}
		}
	}

	/**
	 * Called on each active status. It may start a new turn, repeat an old one or come
	 * from a scheduled run, and no idle need precede it (#981). So it only lets a press
	 * after the exit window cancel again; a double press still exits.
	 */
	turnStarted(): void {
		this.turnActive = true;
		this.activeSinceCancel = true;
	}

	/** Called when the user sends a message: the next Ctrl-C is the first for its turn. */
	messageSent(): void {
		this.canceledThisTurn = false;
	}

	/**
	 * Called when an agent turn completes.
	 * Resets canceled flag so next turn can handle Ctrl-C.
	 */
	resetTurn(): void {
		this.canceledThisTurn = false;
		this.turnActive = false;
	}

	/**
	 * Called when a transition completes or fails.
	 * If a Ctrl-C was deferred, process it now.
	 */
	async onTransitionSettled(): Promise<void> {
		this.transitionInFlight = false;

		if (this.deferredCtrlC) {
			this.deferredCtrlC = false;
			await this.onCtrlC();
		}
	}
}
