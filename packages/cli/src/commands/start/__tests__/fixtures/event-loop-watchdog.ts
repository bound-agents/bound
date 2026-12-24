import { withEventLoopLabel } from "@bound/shared";
import { startEventLoopWatchdog } from "../../event-loop-watchdog";

const stop = startEventLoopWatchdog({
	warn: (message, details) => console.error(message, details),
});
if (process.argv[2] === "stall") {
	await Bun.sleep(500);
	const began = Date.now();
	withEventLoopLabel(
		"query",
		() => {
			// Allow the worker several polling ticks of slack after the second report is due.
			const end = performance.now() + 15_000;
			while (performance.now() < end) {
				/* deliberately block the parent */
			}
		},
		"bdd5cfec-0000-4000-8000-000000000000",
	);
	const ended = Date.now();
	await Bun.sleep(2_500);
	stop();
	stop();
	console.log(JSON.stringify({ began, ended }));
}
