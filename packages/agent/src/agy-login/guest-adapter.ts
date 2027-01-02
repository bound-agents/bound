/**
 * Sign-in and login control over this host's harness guest
 * (2026-12-29-antigravity-external-turns.md R-ET61, R-ET65, R-ET67, R-ET69).
 *
 * A sign-in runs each `agy login` command as the harness of one ephemeral
 * run: the layer is created for the run and deleted when the sign-in ends.
 * Login scripts run in the guest's root namespace with bytes on stdin only.
 */
import type { AgyHarnessGuest } from "../agy-guest/guest";
import type { AgyLoginControllerOptions } from "./login";
import type { AgySignInGuest } from "./sign-in";

/** The slice of {@link AgyHarnessGuest} sign-in and the login controller drive. */
export type AgyLoginGuestHost = Pick<
	AgyHarnessGuest,
	"layerPaths" | "exec" | "startHarness" | "endNamespace" | "stopAll"
>;

export function agySignInGuest(guest: AgyLoginGuestHost): AgySignInGuest {
	return {
		paths: (runId) => guest.layerPaths(runId),
		exec: (command, options) => guest.exec(command, options),
		start: (runId, command, env) =>
			guest.startHarness({ runId, ephemeral: true, agentsMd: "", command, env }),
		end: (runId) => guest.endNamespace(runId, { deleteLayer: true }),
	};
}

/** The harness side of {@link AgyLoginController}: open turns come from the caller. */
export function agyLoginHarnesses(
	guest: AgyLoginGuestHost,
	waitForOpenTurns: () => Promise<void>,
): AgyLoginControllerOptions["harnesses"] {
	return {
		waitForOpenTurns,
		stopAll: () => guest.stopAll(),
	};
}
