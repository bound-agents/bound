import type { Subprocess } from "bun";
import { RECOVERY_PAGE_DEADLINE_MS } from "./recovery-page-wire.js";
import { recoveryWorkerCommand } from "./recovery-verification.js";
import type { TransferReadJob, TransferReadReply } from "./recovery-verification-worker.js";

/** One database view per child, with no idle child, queue or cross-request WAL pin. */
export function readRecoveryPageOffThread(
	input: Omit<TransferReadJob, "kind" | "timeoutMs">,
	signal: AbortSignal,
): Promise<TransferReadReply> {
	const failed = { status: "read-failed" } as const;
	return new Promise((resolve) => {
		if (signal.aborted) return resolve(failed);
		let worker: Subprocess;
		let ready = false;
		let settled = false;
		let timer: ReturnType<typeof setTimeout>;
		const abort = () => finish(failed);
		function finish(reply: TransferReadReply) {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal.removeEventListener("abort", abort);
			// A native SQLite call cannot be preempted by terminating a Bun thread.
			if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
			void worker.exited.then(
				() => resolve(reply),
				() => resolve(failed),
			);
		}
		try {
			worker = Bun.spawn({
				...recoveryWorkerCommand(),
				stdin: "pipe", // Parent death trips the existing child watchdog.
				stdout: "ignore",
				stderr: "ignore",
				ipc(reply: TransferReadReply | string) {
					if (settled) return;
					if (!ready && reply === '{"kind":"ready"}') {
						ready = true;
						try {
							worker.send({
								...input,
								kind: "page-read",
								timeoutMs: RECOVERY_PAGE_DEADLINE_MS,
							} satisfies TransferReadJob);
						} catch {
							finish(failed);
						}
						return;
					}
					finish(ready && typeof reply === "object" && reply !== null ? reply : failed);
				},
			});
		} catch {
			return resolve(failed);
		}
		timer = setTimeout(abort, RECOVERY_PAGE_DEADLINE_MS);
		signal.addEventListener("abort", abort, { once: true });
		void worker.exited.then(abort, abort);
	});
}
