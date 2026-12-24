import type { Database } from "bun:sqlite";
import type { ModelRouter } from "@bound/llm";
import type { Logger, TypedEventEmitter } from "@bound/shared";
import { Hono } from "hono";
import { CROSS_ORIGIN_REJECTED, checkBrowserOrigin } from "./lib/origin-guard";
import type { BackendPricing } from "./routes/metrics.js";
import { createResponsesRoutes } from "./routes/responses";

/**
 * The name and port `bms_bash` reaches the internal listener on (#615):
 * `http://bound/v1/responses`. The Wisp relay maps this pair to the listener's
 * loopback port; nothing else answers to it.
 */
export const BOUND_INTERNAL_HOST = "bound";
export const BOUND_INTERNAL_PORT = 80;

export interface InternalResponsesServerConfig {
	modelRouter: ModelRouter | null;
	siteId: string;
	logger?: Logger;
	topologyRole?: "hub" | "spoke";
	inferenceTimeoutMs?: number;
	/** Per-backend pricing, read per call (SIGHUP reloads apply). */
	backends?: () => BackendPricing[];
	/** Bind port; default 0 (OS-assigned). Tests only. */
	port?: number;
}

export interface InternalResponsesServer {
	/** The loopback host and port the listener bound. */
	readonly host: string;
	readonly port: number;
	stop(): void;
}

/** Host headers the listener answers: the guest's `bound` name and loopback forms. */
function isAcceptedHost(header: string | null, port: number): boolean {
	if (!header) return false;
	const host = header.trim().toLowerCase();
	return (
		host === BOUND_INTERNAL_HOST ||
		host === `${BOUND_INTERNAL_HOST}:${BOUND_INTERNAL_PORT}` ||
		host === `127.0.0.1:${port}` ||
		host === `localhost:${port}`
	);
}

/**
 * The Hono app behind `http://bound` (#615): `POST /v1/responses` (usage
 * recorded with `source: "bms"`) and `GET /v1/models`. Every other path is a
 * 404, so the guest never reaches the web API on WEB_PORT.
 */
export function createInternalResponsesApp(
	db: Database,
	eventBus: TypedEventEmitter,
	config: InternalResponsesServerConfig,
) {
	const responses = createResponsesRoutes(
		db,
		config.modelRouter,
		eventBus,
		config.siteId,
		config.logger,
		config.topologyRole,
		config.inferenceTimeoutMs,
		{ source: "bms", backends: config.backends ?? (() => []) },
	);
	return new Hono()
		.use("*", async (c, next) => {
			if (checkBrowserOrigin(c.req.raw, "127.0.0.1", c.req.path)) {
				return c.json({ error: CROSS_ORIGIN_REJECTED }, 403);
			}
			return next();
		})
		.route("/v1/responses", responses)
		.get("/v1/models", (c) =>
			c.json({
				object: "list",
				data: (config.modelRouter?.listBackends() ?? []).map((backend) => ({
					id: backend.id,
					object: "model",
					owned_by: "bound",
				})),
			}),
		)
		.all("*", (c) =>
			c.json({ error: { message: "Not found", type: "invalid_request_error" } }, 404),
		);
}

/**
 * Start the loopback-only internal listener `bms_bash` reaches as
 * `http://bound` (#615). It binds 127.0.0.1 on an ephemeral port and serves
 * only the Responses API; the Wisp relay is the guest's one way in.
 */
export function startInternalResponsesServer(
	db: Database,
	eventBus: TypedEventEmitter,
	config: InternalResponsesServerConfig,
): InternalResponsesServer {
	const app = createInternalResponsesApp(db, eventBus, config);
	let boundPort = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: config.port ?? 0,
		// Same as the web server: a slow first token must not trip the idle cutoff.
		idleTimeout: 255,
		fetch(request) {
			if (!isAcceptedHost(request.headers.get("host"), boundPort)) {
				return new Response("Invalid Host header", { status: 400 });
			}
			return app.fetch(request);
		},
	});
	boundPort = server.port ?? 0;
	return {
		host: "127.0.0.1",
		port: boundPort,
		stop() {
			server.stop(true);
		},
	};
}
