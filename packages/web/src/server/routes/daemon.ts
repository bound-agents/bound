import type { DaemonControl, DaemonControlResult } from "@bound/shared";
import { Hono } from "hono";
import { z } from "zod";

/**
 * Header a daemon-control request must carry. A browser page on another origin
 * cannot set it without a CORS preflight this server never answers, so a
 * drive-by form or fetch from a web page cannot restart the daemon.
 */
export const DAEMON_CONTROL_HEADER = "x-bound-daemon-control";

/** `Bun.serve` passes itself as the Hono env; its `requestIP` names the TCP peer. */
interface PeerEnv {
	requestIP?: (request: Request) => { address: string } | null;
}

const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** True only when the TCP peer is a loopback address. Fails closed when the peer is unknown. */
export function isLoopbackPeer(env: unknown, request: Request): boolean {
	const requestIP = (env as PeerEnv | undefined)?.requestIP;
	if (typeof requestIP !== "function") return false;
	try {
		const peer = requestIP.call(env, request)?.address;
		return peer !== undefined && (LOOPBACK_PEERS.has(peer) || peer.startsWith("127."));
	} catch {
		return false;
	}
}

const rolloverBody = z.object({ path: z.string().min(1) }).strict();

/** `POST /reinstall`: an optional allowlisted `service.env` change, nothing else (no paths). */
const reinstallBody = z
	.object({
		set: z.array(z.string()).max(16).optional(),
		unset: z.array(z.string()).max(16).optional(),
	})
	.strict();

function resultStatus(result: DaemonControlResult): 200 | 400 | 409 | 500 {
	if (result.ok) return 200;
	if (result.kind === "invalid") return 400;
	return result.kind === "refused" ? 409 : 500;
}

/**
 * Daemon control (#532): `GET /status`, `POST /restart`, `POST /rollover`
 * (`{ "path": "<abs build dir or bound binary>" }`), and `POST /reinstall`
 * (#654; optional `{ "set": ["KEY=VALUE"], "unset": ["KEY"] }` limited to the
 * `service_env` allowlist). Loopback peers only, and
 * every POST needs the {@link DAEMON_CONTROL_HEADER} header. The daemon runs
 * the action outside the `boundless` sandbox; `null` control (no supervision
 * wiring) answers 503.
 */
export function createDaemonRoutes(control: DaemonControl | null) {
	return new Hono()
		.use("*", async (c, next) => {
			if (!isLoopbackPeer(c.env, c.req.raw)) {
				return c.json({ error: "daemon control is loopback-only" }, 403);
			}
			if (c.req.method !== "GET" && c.req.header(DAEMON_CONTROL_HEADER) !== "1") {
				return c.json(
					{ error: `daemon control requests need the ${DAEMON_CONTROL_HEADER}: 1 header` },
					403,
				);
			}
			if (!control) return c.json({ error: "daemon control is not available on this node" }, 503);
			return next();
		})
		.get("/status", (c) => c.json((control as DaemonControl).status()))
		.post("/restart", async (c) => {
			const result = await (control as DaemonControl).restart();
			return c.json(result, resultStatus(result));
		})
		.post("/rollover", async (c) => {
			let body: unknown;
			try {
				body = await c.req.json();
			} catch {
				return c.json({ ok: false, kind: "invalid", error: "body must be JSON" }, 400);
			}
			const parsed = rolloverBody.safeParse(body);
			if (!parsed.success) {
				return c.json(
					{ ok: false, kind: "invalid", error: 'body must be { "path": "<absolute path>" }' },
					400,
				);
			}
			const result = await (control as DaemonControl).rollover(parsed.data.path);
			return c.json(result, resultStatus(result));
		})
		.post("/reinstall", async (c) => {
			const text = await c.req.text();
			let body: unknown = {};
			if (text.trim() !== "") {
				try {
					body = JSON.parse(text);
				} catch {
					return c.json({ ok: false, kind: "invalid", error: "body must be JSON" }, 400);
				}
			}
			const parsed = reinstallBody.safeParse(body);
			if (!parsed.success) {
				// Fixed text: the body may carry a pasted secret, so it is never echoed.
				return c.json(
					{
						ok: false,
						kind: "invalid",
						error: 'body must be empty or { "set": ["KEY=VALUE"], "unset": ["KEY"] }',
					},
					400,
				);
			}
			const set = parsed.data.set ?? [];
			const unset = parsed.data.unset ?? [];
			const result = await (control as DaemonControl).reinstallService(
				set.length > 0 || unset.length > 0 ? { set, unset } : undefined,
			);
			return c.json(result, resultStatus(result));
		});
}
