import { startNode } from "../../index.js";

// Each daemon needs its own process: core's outbox publishers are process-global.
const node = await startNode(
	{ configDir: process.argv[2] },
	{ webPort: 0, syncPort: 0, webHost: "localhost", syncHost: "localhost" },
);
const logger = node.appContext.logger;
const info = logger.info;
logger.info = (message, details) => {
	if (message === "[agent-loop] Starting" || message === "[agent-loop] Completed") {
		process.send?.({ type: "loop", message, details });
	}
	info.call(logger, message, details);
};
process.on("message", async (message) => {
	if (message !== "stop") return;
	await node.stop();
	process.exit(0);
});
process.send?.({ type: "ready", webUrl: node.webUrl, syncPort: node.syncPort });
