/**
 * Antigravity sign-in through the OAuth provider routes
 * (2026-12-29-antigravity-external-turns.md R-ET24, R-ET67, R-ET68, R-ET69, R-ET169).
 */
import { describe, expect, it } from "bun:test";
import type { OAuthProviderRequestPayload } from "@bound/shared";
import {
	ANTIGRAVITY_BACKEND_ID,
	type AntigravityOAuthDeps,
	type AntigravitySignIn,
	type AntigravitySignInState,
} from "../oauth-antigravity";
import { createOAuthProvidersRoutes, type OAuthProviderRelay } from "../oauth-providers";

const CODE = "4/0AUTH-CODE-SECRET";
const NOTICE = "turn telemetry off";
const URL = "https://accounts.google.com/o/oauth2/auth?x=1";

class FakeSignIn implements AntigravitySignIn {
	state: AntigravitySignInState = { phase: "idle" };
	codes: string[] = [];
	sealed = false;
	failCode = false;
	constructor(readonly runId: string) {}
	async begin() {
		this.state = { phase: "awaiting_code", url: URL, notice: NOTICE };
		return { url: URL, notice: NOTICE };
	}
	async submitCode(code: string) {
		this.codes.push(code);
		if (this.failCode) {
			this.state = { phase: "failed", reason: "agy login failed (exit 1)" };
			throw new Error(`harness said ${code}`);
		}
		this.state = { phase: "awaiting_confirmation", account: "ada@example.com", notice: NOTICE };
		return { account: "ada@example.com", notice: NOTICE };
	}
	async confirm(account: string) {
		if (this.state.phase !== "awaiting_confirmation" || account !== this.state.account) {
			this.state = {
				phase: "failed",
				reason: "the confirmed account is not the signed-in account",
			};
			throw new Error("mismatch");
		}
		this.sealed = true;
		this.state = { phase: "signed_in", account };
	}
	async cancel() {
		this.state = { phase: "cancelled" };
	}
}

function host(siteId: string, leader: { value: string | null }) {
	const signIns: FakeSignIn[] = [];
	const signOuts: string[] = [];
	const deps: AntigravityOAuthDeps = {
		siteId,
		leaderSiteId: () => leader.value,
		createSignIn: (runId) => {
			const s = new FakeSignIn(runId);
			signIns.push(s);
			return s;
		},
		signOut: async () => {
			signOuts.push(siteId);
		},
		isSignedIn: () => signIns.some((s) => s.sealed),
		notice: NOTICE,
	};
	return { deps, signIns, signOuts };
}

/** Two hosts, A (operator) and B, wired by an in-memory `oauth_provider_request` relay. */
function cluster(leaderId: string | null = "site-b") {
	const leader = { value: leaderId };
	const handlers = new Map<string, Parameters<OAuthProviderRelay["onRequest"]>[0]>();
	const requests: Array<{ to: string; payload: OAuthProviderRequestPayload }> = [];
	const relayFor = (self: string, peer: string): OAuthProviderRelay => ({
		listHosts: () => [{ siteId: peer, hostName: peer }],
		request: async (to, payload) => {
			requests.push({ to, payload: JSON.parse(JSON.stringify(payload)) });
			const h = handlers.get(to);
			if (!h) throw new Error(`no route to ${to}`);
			return JSON.parse(JSON.stringify(await h(JSON.parse(JSON.stringify(payload)))));
		},
		onRequest: (h) => handlers.set(self, h),
	});
	const a = host("site-a", leader);
	const b = host("site-b", leader);
	const mk = (self: string, peer: string, h: ReturnType<typeof host>) =>
		createOAuthProvidersRoutes({
			listBackends: () => [],
			onTokensSaved: async () => true,
			loopback: true,
			localHost: { siteId: self, hostName: self },
			providerRelay: relayFor(self, peer),
			antigravity: h.deps,
		});
	return {
		leader,
		requests,
		a,
		b,
		appA: mk("site-a", "site-b", a),
		appB: mk("site-b", "site-a", b),
	};
}

const post = (app: ReturnType<typeof createOAuthProvidersRoutes>, path: string, body = {}) =>
	app.request(path, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});

const P = `/${ANTIGRAVITY_BACKEND_ID}`;

describe("Antigravity sign-in on the leader", () => {
	it("runs start -> complete -> confirm and seals on the exact account", async () => {
		const { appB, b } = cluster();
		const start = await post(appB, `${P}/start`);
		expect(start.status).toBe(200);
		const started = (await start.json()) as { sessionId: string; url: string; notice: string };
		expect(started).toMatchObject({ flow: "agy_login", url: URL, notice: NOTICE });

		const done = await post(appB, `${P}/complete`, { sessionId: started.sessionId, code: CODE });
		expect(done.status).toBe(200);
		const doneText = await done.text();
		expect(JSON.parse(doneText)).toMatchObject({
			status: "awaiting_confirmation",
			account: "ada@example.com",
		});
		expect(doneText).not.toContain(CODE);
		expect(b.signIns[0]?.codes).toEqual([CODE]);

		const ok = await post(appB, `${P}/confirm`, {
			sessionId: started.sessionId,
			account: "ada@example.com",
		});
		expect(ok.status).toBe(200);
		expect(await ok.json()).toMatchObject({ status: "signed_in", account: "ada@example.com" });
		expect(b.signIns[0]?.sealed).toBe(true);

		const status = await appB.request(`${P}/status?sessionId=${started.sessionId}`);
		expect(await status.json()).toMatchObject({ status: "signed_in" });
	});

	it("refuses a confirmation for another account and seals nothing", async () => {
		const { appB, b } = cluster();
		const { sessionId } = (await (await post(appB, `${P}/start`)).json()) as { sessionId: string };
		await post(appB, `${P}/complete`, { sessionId, code: CODE });
		const res = await post(appB, `${P}/confirm`, { sessionId, account: "eve@example.com" });
		expect(res.status).toBe(409);
		expect(b.signIns[0]?.sealed).toBe(false);
	});

	it("keeps the code and harness output out of a failed complete", async () => {
		const { appB, b } = cluster();
		const { sessionId } = (await (await post(appB, `${P}/start`)).json()) as { sessionId: string };
		(b.signIns[0] as FakeSignIn).failCode = true;
		const res = await post(appB, `${P}/complete`, { sessionId, code: CODE });
		expect(res.status).toBe(502);
		const text = await res.text();
		expect(text).toContain("agy login failed (exit 1)");
		expect(text).not.toContain(CODE);
	});

	it("rejects a complete without a code, and a second complete", async () => {
		const { appB } = cluster();
		const { sessionId } = (await (await post(appB, `${P}/start`)).json()) as { sessionId: string };
		expect((await post(appB, `${P}/complete`, { sessionId })).status).toBe(400);
		await post(appB, `${P}/complete`, { sessionId, code: CODE });
		expect((await post(appB, `${P}/complete`, { sessionId, code: CODE })).status).toBe(409);
		expect((await post(appB, `${P}/complete`, { sessionId: "other", code: CODE })).status).toBe(
			404,
		);
	});

	it("cancels the sign-in, and a new start cancels the previous one", async () => {
		const { appB, b } = cluster();
		const { sessionId } = (await (await post(appB, `${P}/start`)).json()) as { sessionId: string };
		const res = await post(appB, `${P}/cancel`, { sessionId });
		expect(await res.json()).toMatchObject({ status: "cancelled" });
		await post(appB, `${P}/start`);
		await post(appB, `${P}/start`);
		expect(b.signIns.map((s) => s.state.phase)).toEqual([
			"cancelled",
			"cancelled",
			"awaiting_code",
		]);
		expect(new Set(b.signIns.map((s) => s.runId)).size).toBe(3);
	});

	it("serializes concurrent starts, so the earlier sign-in is cancelled and never orphaned", async () => {
		const { appB, b } = cluster();
		await Promise.all([post(appB, `${P}/start`), post(appB, `${P}/start`)]);
		expect(b.signIns.map((s) => s.state.phase)).toEqual(["cancelled", "awaiting_code"]);
	});

	it("sign-out drops the sign-in in progress", async () => {
		const { appB } = cluster();
		await post(appB, `${P}/start`);
		await post(appB, `${P}/sign_out`);
		const body = (await (await appB.request("/")).json()) as {
			providers: Array<{ id: string; session: unknown }>;
		};
		const agy = body.providers.find((p) => p.id === ANTIGRAVITY_BACKEND_ID);
		expect(agy).toBeDefined();
		expect(agy?.session).toBeNull();
	});

	it("lists Antigravity once, on the leader, with the telemetry notice", async () => {
		const { appA } = cluster();
		const body = (await (await appA.request("/")).json()) as {
			providers: Array<{ id: string; notice?: string; host: { siteId: string } }>;
		};
		const agy = body.providers.filter((p) => p.id === ANTIGRAVITY_BACKEND_ID);
		expect(agy).toHaveLength(1);
		expect(agy[0]).toMatchObject({ notice: NOTICE, host: { siteId: "site-b" } });
	});
});

describe("Antigravity sign-in from another host", () => {
	it("forwards every step to the leader and runs nothing locally", async () => {
		const { appA, a, b, requests } = cluster();
		const { sessionId } = (await (await post(appA, `${P}/start`)).json()) as { sessionId: string };
		await post(appA, `${P}/complete`, { sessionId, code: CODE });
		const ok = await post(appA, `${P}/confirm`, { sessionId, account: "ada@example.com" });
		expect(await ok.json()).toMatchObject({ status: "signed_in" });
		await appA.request(`${P}/status?sessionId=${sessionId}`);
		await post(appA, `${P}/cancel`, { sessionId });
		expect(a.signIns).toHaveLength(0);
		expect(b.signIns[0]?.sealed).toBe(true);
		expect(requests.map((r) => [r.to, r.payload.action])).toEqual([
			["site-b", "start"],
			["site-b", "complete"],
			["site-b", "confirm"],
			["site-b", "status"],
			["site-b", "cancel"],
		]);
		expect(requests[1]?.payload).toEqual({
			action: "complete",
			backend_id: ANTIGRAVITY_BACKEND_ID,
			session_id: sessionId,
			code: CODE,
		});
	});

	it("answers unavailable when no leader is elected", async () => {
		const { appA, requests } = cluster(null);
		const res = await post(appA, `${P}/start`);
		expect(res.status).toBe(503);
		expect(requests).toHaveLength(0);
	});

	it("never forwards a relayed action again when leadership moved", async () => {
		const { appA, b, requests } = cluster();
		// A still thinks B leads, but B has seen leadership move to A: B must not bounce it back.
		b.deps.leaderSiteId = () => "site-a";
		const res = await post(appA, `${P}/start`);
		expect(res.status).toBe(409);
		expect(requests.map((r) => r.to)).toEqual(["site-b"]);
		expect(b.signIns).toHaveLength(0);
	});

	it("reports a leader that does not answer", async () => {
		const { appA, leader } = cluster();
		leader.value = "site-c";
		const res = await post(appA, `${P}/start`);
		expect(res.status).toBe(502);
	});

	it("signs out on the host it is asked on", async () => {
		const { appA, a, b } = cluster();
		const res = await post(appA, `${P}/sign_out`);
		expect(await res.json()).toEqual({ backendId: ANTIGRAVITY_BACKEND_ID, authenticated: false });
		expect(a.signOuts).toEqual(["site-a"]);
		expect(b.signOuts).toEqual([]);
	});
});

describe("without Antigravity deps", () => {
	it("offers no Antigravity routes", async () => {
		const app = createOAuthProvidersRoutes({
			listBackends: () => [],
			onTokensSaved: async () => true,
			loopback: true,
		});
		expect((await post(app, `${P}/start`)).status).toBe(404);
	});
});
