import { randomUUID } from "node:crypto";
import { routeNotificationWakeup } from "@bound/agent";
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
	if (typeof message === "object" && message !== null && "type" in message) {
		const request = message as { type: string; threadId: string; content: string };
		if (request.type !== "notify") return;
		// What the notify tool does on this host, without needing a loop to call it.
		const { db, eventBus, siteId } = node.appContext;
		const routed = routeNotificationWakeup(db, eventBus, siteId, request.threadId, {
			type: "proactive",
			content: request.content,
			source_thread: null,
			notification_id: randomUUID(),
		});
		process.send?.({ type: "notified", delivery: routed.delivery });
		return;
	}
	if (message !== "stop") return;
	await node.stop();
	process.exit(0);
});
process.send?.({ type: "ready", webUrl: node.webUrl, syncPort: node.syncPort });
