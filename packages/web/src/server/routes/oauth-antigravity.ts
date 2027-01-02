/**
 * Antigravity sign-in from Settings › Models › OAuth providers
 * (2026-12-29-antigravity-external-turns.md R-ET24, R-ET67, R-ET68, R-ET69,
 * R-ET169).
 *
 * Antigravity is not a declared backend: the login is one replicated
 * credential, and only the Antigravity leader runs `agy login`. A sign-in
 * action that reaches any other host is forwarded to the leader over
 * `oauth_provider_request`; one relayed in from a peer is never forwarded
 * again. The operator's code goes to `agy login` on stdin and appears in no
 * response and no log; errors carry the session's reason, never harness output.
 *
 * Sign-out runs on the host it is asked on, not the leader: it tombstones the
 * login there, and every host sweeps its copies when the tombstone reaches it.
 * Across a partition the leader's copies go only once the tombstone syncs to
 * it, so R-ET69 holds eventually, not at the moment sign-out answers.
 */
import type { OAuthProviderRequestPayload } from "@bound/shared";
import { type Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { OAuthProviderKind, OAuthProviderRelay } from "./oauth-providers";

/** The well-known backend id the OAuth provider routes sign Antigravity in under. */
export const ANTIGRAVITY_BACKEND_ID = "antigravity";

/** Set on a login action relayed in from a peer, so it is never forwarded again. */
export const OAUTH_RELAYED_HEADER = "x-bound-oauth-relayed";

export type AntigravitySignInState =
	| { phase: "idle" }
	| { phase: "awaiting_code"; url: string; notice: string }
	| { phase: "awaiting_confirmation"; account: string; notice: string }
	| { phase: "signed_in"; account: string; layerLeft?: true }
	| { phase: "failed"; reason: string }
	| { phase: "cancelled" };

/** One sign-in on the leader; `AgySignInSession` in `@bound/agent`. */
export interface AntigravitySignIn {
	readonly state: AntigravitySignInState;
	begin(): Promise<{ url: string; notice: string }>;
	submitCode(code: string): Promise<{ account: string; notice: string }>;
	confirm(account: string): Promise<void>;
	cancel(): Promise<void>;
}

export interface AntigravityOAuthDeps {
	/** This host's site id, compared with the leader's. */
	siteId: string;
	/** The Antigravity leader, or null while none is elected. */
	leaderSiteId: () => string | null;
	/** A new sign-in whose ephemeral layer is `runId`. */
	createSignIn: (runId: string) => AntigravitySignIn;
	/** Tombstone the login and delete this host's copies (R-ET69). */
	signOut: () => Promise<void>;
	isSignedIn: () => boolean;
	/** Shown with the sign-in control (R-ET24). */
	notice: string;
}

interface Current {
	id: string;
	signIn: AntigravitySignIn;
}

/** The OAuth providers list entry for Antigravity. */
export interface AntigravityListing {
	id: string;
	provider: Extract<OAuthProviderKind, "antigravity">;
	authenticated: boolean;
	notice: string;
	loopback: boolean;
	session: ReturnType<typeof viewOf> | null;
}

function reasonOf(signIn: AntigravitySignIn): string {
	const state = signIn.state;
	if (state.phase === "failed") return state.reason;
	if (state.phase === "cancelled") return "sign-in was cancelled";
	return "sign-in failed";
}

function viewOf(id: string, signIn: AntigravitySignIn) {
	const state = signIn.state;
	return {
		sessionId: id,
		backendId: ANTIGRAVITY_BACKEND_ID,
		flow: "agy_login" as const,
		status: state.phase,
		...(state.phase === "awaiting_code" && { url: state.url, notice: state.notice }),
		...(state.phase === "awaiting_confirmation" && {
			account: state.account,
			notice: state.notice,
		}),
		...(state.phase === "signed_in" && { account: state.account }),
		...(state.phase === "signed_in" &&
			state.layerLeft && {
				warning: "Signed in, but deleting the sign-in layer failed.",
			}),
		...(state.phase === "failed" && { error: state.reason }),
	};
}

async function jsonBody(c: Context): Promise<Record<string, unknown>> {
	const body: unknown = await c.req.json().catch(() => null);
	return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

export function createAntigravityOAuthRoutes(
	deps: AntigravityOAuthDeps,
	relay: Pick<OAuthProviderRelay, "request"> | undefined,
) {
	let current: Current | null = null;
	/** Starts run one at a time, so no start orphans another's ephemeral layer. */
	let starting: Promise<unknown> = Promise.resolve();
	const backend_id = ANTIGRAVITY_BACKEND_ID;

	/** Run on the leader: here, or forwarded there once. */
	async function onLeader(
		c: Context,
		payload: OAuthProviderRequestPayload,
		run: () => Promise<Response>,
	): Promise<Response> {
		const leader = deps.leaderSiteId();
		if (leader === null) {
			return c.json({ error: "No Antigravity leader is elected, so sign-in is unavailable" }, 503);
		}
		if (leader === deps.siteId) return run();
		if (c.req.header(OAUTH_RELAYED_HEADER)) {
			return c.json({ error: "This host is not the Antigravity leader" }, 409);
		}
		if (!relay) {
			return c.json(
				{ error: "The Antigravity leader is another host this host cannot reach" },
				503,
			);
		}
		try {
			const answer = await relay.request(leader, payload);
			return c.json(answer.body as object, answer.status as ContentfulStatusCode);
		} catch (e) {
			const message = e instanceof Error ? e.message : String(e);
			return c.json({ error: `The Antigravity leader did not answer: ${message}` }, 502);
		}
	}

	function find(c: Context, id: string | undefined): Current | Response {
		if (!current || (id !== undefined && current.id !== id)) {
			return c.json({ error: "No such Antigravity sign-in" }, 404);
		}
		return current;
	}

	async function cancelCurrent(): Promise<void> {
		const prev = current;
		current = null;
		if (prev) await prev.signIn.cancel().catch(() => {});
	}

	async function startSignIn(c: Context): Promise<Response> {
		await cancelCurrent();
		const id = crypto.randomUUID();
		let signIn: AntigravitySignIn;
		try {
			signIn = deps.createSignIn(`agy-signin-${id}`);
		} catch {
			return c.json({ error: "sign-in could not start" }, 500);
		}
		current = { id, signIn };
		try {
			const { url, notice } = await signIn.begin();
			return c.json({ flow: "agy_login" as const, sessionId: id, url, notice });
		} catch {
			return c.json({ error: reasonOf(signIn), session: viewOf(id, signIn) }, 502);
		}
	}

	const app = new Hono()
		.post(`/${backend_id}/start`, (c) =>
			onLeader(c, { action: "start", backend_id }, () => {
				const run = starting.then(() => startSignIn(c));
				starting = run.catch(() => {});
				return run;
			}),
		)
		.post(`/${backend_id}/complete`, async (c) => {
			const body = await jsonBody(c);
			const sessionId = text(body.sessionId);
			const code = text(body.code);
			if (!sessionId) return c.json({ error: "sessionId is required" }, 400);
			if (!code) return c.json({ error: "Enter the sign-in code" }, 400);
			return onLeader(
				c,
				{ action: "complete", backend_id, session_id: sessionId, code },
				async () => {
					const found = find(c, sessionId);
					if (found instanceof Response) return found;
					const { signIn } = found;
					if (signIn.state.phase !== "awaiting_code") {
						return c.json({ error: `The sign-in is ${signIn.state.phase}` }, 409);
					}
					try {
						await signIn.submitCode(code);
						return c.json(viewOf(sessionId, signIn));
					} catch {
						return c.json({ error: reasonOf(signIn), session: viewOf(sessionId, signIn) }, 502);
					}
				},
			);
		})
		.post(`/${backend_id}/confirm`, async (c) => {
			const body = await jsonBody(c);
			const sessionId = text(body.sessionId);
			const account = text(body.account);
			if (!sessionId) return c.json({ error: "sessionId is required" }, 400);
			if (!account) return c.json({ error: "Confirm the account shown" }, 400);
			return onLeader(
				c,
				{ action: "confirm", backend_id, session_id: sessionId, account },
				async () => {
					const found = find(c, sessionId);
					if (found instanceof Response) return found;
					const { signIn } = found;
					const state = signIn.state;
					if (state.phase !== "awaiting_confirmation") {
						return c.json({ error: `The sign-in is ${state.phase}` }, 409);
					}
					const mismatch = state.account !== account;
					try {
						await signIn.confirm(account);
						return c.json(viewOf(sessionId, signIn));
					} catch {
						return c.json(
							{ error: reasonOf(signIn), session: viewOf(sessionId, signIn) },
							mismatch ? 409 : 502,
						);
					}
				},
			);
		})
		.get(`/${backend_id}/status`, (c) => {
			const sessionId = c.req.query("sessionId");
			if (!sessionId) return c.json({ error: "sessionId is required" }, 400);
			return onLeader(c, { action: "status", backend_id, session_id: sessionId }, async () => {
				const found = find(c, sessionId);
				if (found instanceof Response) return found;
				return c.json(viewOf(found.id, found.signIn));
			});
		})
		.post(`/${backend_id}/cancel`, async (c) => {
			const sessionId = text((await jsonBody(c)).sessionId);
			return onLeader(
				c,
				{ action: "cancel", backend_id, ...(sessionId && { session_id: sessionId }) },
				async () => {
					const found = find(c, sessionId);
					if (found instanceof Response) return found;
					await found.signIn.cancel();
					return c.json(viewOf(found.id, found.signIn));
				},
			);
		})
		// Any host may tombstone the login; every host sweeps on the tombstone (R-ET69).
		.post(`/${backend_id}/sign_out`, async (c) => {
			// Drops the sign-in in progress too, so no stale phase outlives the login.
			await cancelCurrent();
			try {
				await deps.signOut();
			} catch {
				return c.json({ error: "Signing out of Antigravity failed" }, 500);
			}
			return c.json({ backendId: backend_id, authenticated: false });
		});
	/** The OAuth providers list entry, on the leader only so a cluster lists it once. */
	function listing(loopback: boolean): AntigravityListing | null {
		if (deps.leaderSiteId() !== deps.siteId) return null;
		return {
			id: backend_id,
			provider: "antigravity",
			authenticated: deps.isSignedIn(),
			notice: deps.notice,
			loopback,
			session: current ? viewOf(current.id, current.signIn) : null,
		};
	}

	return { app, listing };
}
