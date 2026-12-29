import type { Database } from "bun:sqlite";
import type { VaultKeyResolver } from "@bound/core";
import type { KeyringConfig, Logger, TypedEventEmitter } from "@bound/shared";
import type {
	ChangelogAckPayload,
	ChangelogPushPayload,
	KeyManager,
	RelayAckPayload,
	RelaySendPayload,
	WsTransport,
} from "@bound/sync";
import { serveStatic } from "@hono/bun";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { decodeAssetContent } from "./embedded-assets-codec";
import { apiTracingMiddleware, trackApiRouteHandlers } from "./lib/api-tracing";
import { MERMAID_CSP, mcpAppCsp, SPA_CSP } from "./lib/browser-security";
import { hasAllowedHostHeader } from "./lib/loopback";
import { CROSS_ORIGIN_REJECTED, checkBrowserOrigin } from "./lib/origin-guard";
import { type ModelsConfig, mountRoutes, type RoutesConfig, registerRoutes } from "./routes/index";

type AssetMap = Map<string, { content: string; contentType: string }>;

async function loadEmbeddedAssets(): Promise<AssetMap> {
	let mod: typeof import("./embedded-assets");
	try {
		mod = await import("./embedded-assets");
	} catch {
		// The generated module is gitignored and absent in dev/CI checkouts.
		return new Map();
	}
	const decoded: AssetMap = new Map();
	for (const [path, asset] of mod.embeddedAssets ?? []) {
		decoded.set(path, {
			content: decodeAssetContent(asset.content),
			contentType: asset.contentType,
		});
	}
	return decoded;
}

export type { ModelsConfig };

export type WebAppConfig = RoutesConfig & {
	/** Runs before every route, including routes registered here. */
	onRequest?: (method: string, path: string) => void;
	/** Serve a filesystem build from this root instead of the default SPA assets. */
	staticRoot?: string;
};

export interface SyncAppConfig {
	siteId: string;
	/** Vault key lookup for sealed webhook HMAC secrets (R-CS25). */
	resolveVaultKey?: VaultKeyResolver | null;
	keyring: KeyringConfig;
	logger: Logger;
	hubSiteId?: string;
	keyManager?: KeyManager;
	wsConfig?: {
		idleTimeout?: number;
		backpressureLimit?: number;
		/** Handshake suites: deadline for an upgraded socket to authenticate. */
		handshakeTimeoutMs?: number;
	};
	wsTransportHolder?: {
		addPeer: (
			siteId: string,
			sendFrame: (frame: Uint8Array) => boolean,
			symmetricKey: Uint8Array,
		) => void;
		removePeer: (siteId: string) => void;
		supportsRecoveryPages?: WsTransport["supportsRecoveryPages"];
		handleRecoveryPageRequest?: WsTransport["handleRecoveryPageRequest"];
		recordRecoveryCapability?: WsTransport["recordRecoveryCapability"];
		handleChangelogPush: (siteId: string, payload: ChangelogPushPayload) => void;
		handleChangelogAck: (siteId: string, payload: ChangelogAckPayload) => void;
		drainChangelog: (siteId: string) => void;
		resumeChangelogDrain?: (siteId: string) => void;
		handleRelaySend: (sourceSiteId: string, payload: RelaySendPayload) => void;
		handleRelayAck: (sourceSiteId: string, payload: RelayAckPayload) => void;
		handleSpoolTransfer: (sourceSiteId: string, payload: unknown) => void;
		handleSpoolTransferAck: (sourceSiteId: string, payload: unknown) => void;
		drainDurableWorkSpool: (siteId: string) => void;
		seedNewPeer: (siteId: string) => void;
		handleSnapshotAck: (siteId: string, payload: unknown) => void;
		continueSnapshotSeed: (siteId: string) => void;
		applySnapshotChunk: (tableName: string, rows: Array<Record<string, unknown>>) => number;
		handleReseedRequest: (siteId: string, payload: unknown) => void;
		handleConsistencyRequest: (siteId: string, payload: unknown) => void;
		handleRowPullRequest: (siteId: string, payload: unknown) => void;
		handleRowPullAck: (siteId: string, payload: unknown) => void;
		continueRowPull: (siteId: string) => void;
		continueConsistencyStream: (siteId: string) => void;
		handleVaultKeySync?: (siteId: string, payload: unknown) => void;
	} | null;
	/** Resolves once `wsTransportHolder` is wired; verified handshakes wait for it. */
	wsTransportReady?: Promise<void>;
}

export async function createWebApp(
	db: Database,
	eventBus: TypedEventEmitter,
	config: WebAppConfig,
): Promise<Hono> {
	if (!config.operatorUserId) {
		throw new Error(
			"operatorUserId is required in WebAppConfig. " +
				"Resolve it from allowlist: deterministicUUID(BOUND_NAMESPACE, allowlist.default_web_user)",
		);
	}

	const app = new Hono();
	trackApiRouteHandlers(app);
	const routes = registerRoutes(db, eventBus, config);

	const { onRequest } = config;
	if (onRequest) {
		app.use("*", async (c, next) => {
			onRequest(c.req.method, new URL(c.req.url).pathname);
			return next();
		});
	}

	// One SERVER span per /api/* request, named by route template (#605). Mounted
	// ahead of the Host-header guard so rejected requests are traced too.
	app.use("/api/*", apiTracingMiddleware());

	const bindHost = config.webBindHost ?? "localhost";
	app.use("*", async (c, next) => {
		if (!hasAllowedHostHeader(c.req.header("host"), bindHost)) {
			return c.json({ error: "Invalid Host header" }, 400);
		}
		// Hono tolerates malformed percent escapes. Validate the URL up to the
		// query or fragment without reparsing it and normalizing dot segments.
		const target = c.req.url.split(/[?#]/, 1)[0];
		if (target.includes("%")) {
			try {
				decodeURI(target);
			} catch {
				return c.json({ error: "Invalid request path" }, 400);
			}
		}
		// Classify using the exact path Hono matched, not the validation decode.
		if (checkBrowserOrigin(c.req.raw, bindHost, c.req.path)) {
			return c.json({ error: CROSS_ORIGIN_REJECTED }, 403);
		}
		return next();
	});

	// MCP OAuth challenge resolution (MCP OAuth RFC §8/§11, R-MO17/R-MO27/R-MO27e)
	// mounts in mountRoutes too: `POST /oauth/mcp/claim` + `GET /oauth/mcp/callback`
	// back `bound login`, and the consent-card list surface is `/api/mcp-challenges`.
	// Like the /api/mcp-apps regression guarded in routes.integration.test.ts, a
	// factory built in registerRoutes 404s in the browser unless mounted there.
	app.route("/", mountRoutes(routes));

	// A navigated document does not inherit the SPA's CSP (unlike srcdoc/blob).
	// The browser posts already-read MCP resource HTML; this route does not fetch
	// or persist anything. The response sandbox also applies on direct navigation.
	app.post("/mcp-app-frame", bodyLimit({ maxSize: 16 * 1024 * 1024 }), async (c) => {
		if (!c.req.header("content-type")?.startsWith("application/x-www-form-urlencoded")) {
			return c.text("Expected an App frame form", 415);
		}
		const form = await c.req.parseBody();
		if (typeof form.html !== "string") return c.text("Missing App HTML", 400);
		let csp: unknown;
		try {
			if (typeof form.csp === "string") csp = JSON.parse(form.csp);
		} catch {
			return c.text("Invalid App CSP metadata", 400);
		}
		return c.html(form.html, 200, {
			"Content-Security-Policy": mcpAppCsp(csp),
			"X-Frame-Options": "SAMEORIGIN",
			"X-Content-Type-Options": "nosniff",
			"Cache-Control": "no-store",
			"Referrer-Policy": "no-referrer",
		});
	});

	// Limit the SPA policy to HTML delivered by either static asset backend.
	app.use("/*", async (c, next) => {
		await next();
		if (c.res.headers.get("content-type")?.split(";", 1)[0] !== "text/html") return;
		const renderer = c.req.path === "/mermaid-renderer.html";
		c.header("Content-Security-Policy", renderer ? MERMAID_CSP : SPA_CSP);
		c.header("X-Frame-Options", renderer ? "SAMEORIGIN" : "DENY");
	});

	const assets = config.staticRoot === undefined ? await loadEmbeddedAssets() : new Map();
	if (assets.size > 0) {
		for (const [path, asset] of assets) {
			app.get(path, () => {
				return new Response(asset.content, {
					headers: { "content-type": asset.contentType },
				});
			});
		}
		app.get("/", () => {
			const index = assets.get("/index.html") ?? assets.values().next().value;
			if (!index) return new Response("Not found", { status: 404 });
			return new Response(index.content, {
				headers: { "content-type": index.contentType },
			});
		});
	} else {
		app.use("/*", serveStatic({ root: config.staticRoot ?? "./dist/client" }));
	}

	return app;
}
