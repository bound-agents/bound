/**
 * Capture-host side of spoke-relayed ChatGPT OAuth callback capture (#329).
 *
 * The web UI may be served by a host the operator's browser does not run on
 * (browsing the hub from a laptop). OpenAI redirects the browser to
 * `http://localhost:1455/auth/callback`, which only a listener on the
 * browser's machine can catch. The session owner asks that machine's bound host
 * over `oauth_callback_listen`; this module binds 127.0.0.1:1455 there, matches
 * the CSRF `state` it was given, serves the browser tab a page, and relays the
 * caught `code` (or authorize-leg `error`) back over `oauth_callback_deliver`.
 * It never sees the PKCE verifier, never exchanges the code, and never logs it.
 */

import type {
	OAuthCallbackDeliverPayload,
	OAuthCallbackListenPayload,
	OAuthCallbackListenResult,
} from "@bound/shared";
import {
	type CallbackListener,
	CHATGPT_CALLBACK_PATH,
	callbackPage,
	type StartCallbackListener,
	startLoopbackCallbackListener,
} from "./oauth-providers";

export interface OAuthCallbackCaptureHostDeps {
	/** Relay the caught callback to the session owner. A throw keeps the listener open. */
	sendDeliver: (targetSiteId: string, payload: OAuthCallbackDeliverPayload) => Promise<void>;
	/** Owner name shown on the browser page. */
	hostNameFor?: (siteId: string) => string | undefined;
	startListener?: StartCallbackListener;
	/** Upper bound on a requested listen window (default 15 minutes). */
	maxTtlMs?: number;
}

export interface OAuthCallbackCaptureHost {
	listen(payload: OAuthCallbackListenPayload, sourceSiteId: string): OAuthCallbackListenResult;
	/** Release any active listener (shutdown). */
	stopAll(): void;
}

interface Capture {
	sessionId: string;
	sourceSiteId: string;
	state: string;
	listener: CallbackListener | null;
	timer: ReturnType<typeof setTimeout> | null;
	delivering: boolean;
	done: boolean;
}

const DEFAULT_MAX_TTL_MS = 15 * 60_000;

export function createOAuthCallbackCaptureHost(
	deps: OAuthCallbackCaptureHostDeps,
): OAuthCallbackCaptureHost {
	const startListener = deps.startListener ?? ((handler) => startLoopbackCallbackListener(handler));
	const maxTtl = deps.maxTtlMs ?? DEFAULT_MAX_TTL_MS;
	// Port 1455 holds one listener, so one capture runs at a time; a newer start
	// supersedes it, matching the one-login-per-backend rule on the owner.
	let active: Capture | null = null;

	function release(capture: Capture) {
		capture.done = true;
		if (active === capture) active = null;
		capture.listener?.stop();
		capture.listener = null;
		if (capture.timer) clearTimeout(capture.timer);
		capture.timer = null;
	}

	function handlerFor(capture: Capture) {
		return async (url: URL): Promise<Response> => {
			if (url.pathname !== CHATGPT_CALLBACK_PATH) {
				return new Response("not found", { status: 404 });
			}
			if (capture.done || capture.delivering) {
				return callbackPage(
					409,
					"Already handled",
					"This sign-in was already handled. You can close this tab.",
				);
			}
			// Any local page can hit localhost:1455; only the attempt's own state counts.
			if (url.searchParams.get("state") !== capture.state) {
				return callbackPage(
					400,
					"Invalid callback",
					"Invalid callback (missing code or state mismatch).",
				);
			}
			const owner = deps.hostNameFor?.(capture.sourceSiteId) ?? "the bound host";
			const errorParam = url.searchParams.get("error");
			const code = url.searchParams.get("code");
			if (!errorParam && !code) {
				return callbackPage(
					400,
					"Invalid callback",
					"Invalid callback (missing code or state mismatch).",
				);
			}
			const payload: OAuthCallbackDeliverPayload = errorParam
				? { session_id: capture.sessionId, state: capture.state, error: errorParam }
				: { session_id: capture.sessionId, state: capture.state, code: code as string };
			capture.delivering = true;
			try {
				await deps.sendDeliver(capture.sourceSiteId, payload);
			} catch {
				capture.delivering = false;
				return callbackPage(
					502,
					"Could not reach bound",
					`The sign-in reached this machine but could not be relayed to ${owner}. Reload this page to retry, or paste this page's URL into the web UI.`,
				);
			}
			release(capture);
			return errorParam
				? callbackPage(
						400,
						"Login failed",
						`Login failed: ${errorParam}. ${owner} was notified. You can close this tab.`,
					)
				: callbackPage(
						200,
						"Sign-in received",
						`Signed in to ChatGPT. ${owner} is finishing the login; you can close this tab and return to the web UI.`,
					);
		};
	}

	return {
		listen(payload, sourceSiteId) {
			if (payload.action === "stop") {
				if (
					active &&
					active.sessionId === payload.session_id &&
					active.sourceSiteId === sourceSiteId
				) {
					release(active);
				}
				return { listening: false };
			}
			if (active) release(active);
			const capture: Capture = {
				sessionId: payload.session_id,
				sourceSiteId,
				state: payload.state,
				listener: null,
				timer: null,
				delivering: false,
				done: false,
			};
			try {
				capture.listener = startListener(handlerFor(capture));
			} catch (e) {
				return {
					listening: false,
					error: `localhost:1455 is busy (${e instanceof Error ? e.message : String(e)})`,
				};
			}
			active = capture;
			capture.timer = setTimeout(() => release(capture), Math.min(payload.ttl_ms, maxTtl));
			(capture.timer as { unref?: () => void }).unref?.();
			return { listening: true };
		},
		stopAll() {
			if (active) release(active);
		},
	};
}
