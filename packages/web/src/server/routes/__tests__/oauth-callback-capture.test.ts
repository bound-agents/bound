import { afterEach, describe, expect, it } from "bun:test";
import type { OAuthCallbackDeliverPayload } from "@bound/shared";
import { createOAuthCallbackCaptureHost } from "../oauth-callback-capture";
import { startLoopbackCallbackListener } from "../oauth-providers";

/**
 * Capture-host side of spoke-relayed ChatGPT callback capture (#329). A real
 * Bun.serve listener binds an ephemeral port in place of 1455.
 */

const START = { action: "start" as const, session_id: "sess-1", state: "state-1", ttl_ms: 60_000 };

let cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup) fn();
	cleanup = [];
});

function harness(opts: { deliverThrows?: boolean; listenerThrows?: boolean } = {}) {
	const delivered: Array<{ target: string; payload: OAuthCallbackDeliverPayload }> = [];
	const ports: number[] = [];
	let failDeliver = opts.deliverThrows ?? false;
	const host = createOAuthCallbackCaptureHost({
		sendDeliver: async (target, payload) => {
			if (failDeliver) throw new Error("routing error");
			delivered.push({ target, payload });
		},
		hostNameFor: (siteId) => (siteId === "hub" ? "polaris" : undefined),
		startListener: (handler) => {
			if (opts.listenerThrows) throw new Error("EADDRINUSE");
			const l = startLoopbackCallbackListener(handler, 0);
			ports.push(l.port);
			return l;
		},
	});
	cleanup.push(() => host.stopAll());
	return {
		host,
		delivered,
		ports,
		allowDeliver: () => {
			failDeliver = false;
		},
	};
}

const hit = (port: number, query: string) =>
	fetch(`http://127.0.0.1:${port}/auth/callback?${query}`, { headers: { connection: "close" } });

const closed = async (port: number) => {
	for (let i = 0; i < 40; i++) {
		try {
			await fetch(`http://127.0.0.1:${port}/auth/callback`, { headers: { connection: "close" } });
		} catch {
			return true;
		}
		await new Promise((r) => setTimeout(r, 25));
	}
	return false;
};

describe("createOAuthCallbackCaptureHost", () => {
	it("captures code + state, serves an HTML page, relays it to the owner, and closes", async () => {
		const t = harness();
		expect(t.host.listen(START, "hub")).toEqual({ listening: true });
		const port = t.ports[0] as number;
		const res = await hit(port, "code=code-1&state=state-1");
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/html");
		const html = await res.text();
		expect(html).toContain("polaris is finishing the login");
		expect(html).not.toContain("code-1");
		expect(t.delivered).toEqual([
			{ target: "hub", payload: { session_id: "sess-1", state: "state-1", code: "code-1" } },
		]);
		expect(await closed(port)).toBe(true);
	});

	it("rejects a state mismatch or a missing code without relaying, and keeps listening", async () => {
		const t = harness();
		t.host.listen(START, "hub");
		const port = t.ports[0] as number;
		expect((await hit(port, "code=c&state=other")).status).toBe(400);
		expect((await hit(port, "state=state-1")).status).toBe(400);
		expect((await hit(port, "error=access_denied")).status).toBe(400);
		expect(t.delivered).toEqual([]);
		expect((await hit(port, "code=c&state=state-1")).status).toBe(200);
		expect(t.delivered).toHaveLength(1);
	});

	it("relays an authorize-leg error with the matching state", async () => {
		const t = harness();
		t.host.listen(START, "hub");
		const res = await hit(t.ports[0] as number, "error=access_denied&state=state-1");
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("Login failed: access_denied");
		expect(t.delivered[0]?.payload).toEqual({
			session_id: "sess-1",
			state: "state-1",
			error: "access_denied",
		});
	});

	it("keeps listening when the relay back fails, so a reload retries", async () => {
		const t = harness({ deliverThrows: true });
		t.host.listen(START, "laptop-owner");
		const port = t.ports[0] as number;
		const first = await hit(port, "code=c&state=state-1");
		expect(first.status).toBe(502);
		expect(await first.text()).toContain("the bound host");
		t.allowDeliver();
		expect((await hit(port, "code=c&state=state-1")).status).toBe(200);
		expect(t.delivered).toHaveLength(1);
	});

	it("answers listening:false when the port is busy", () => {
		const t = harness({ listenerThrows: true });
		const answer = t.host.listen(START, "hub");
		expect(answer.listening).toBe(false);
		expect(answer.error).toContain("localhost:1455 is busy");
	});

	it("reports a real EADDRINUSE as busy", () => {
		const holder = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("x") });
		cleanup.push(() => void holder.stop(true));
		const host = createOAuthCallbackCaptureHost({
			sendDeliver: async () => {},
			startListener: (handler) => startLoopbackCallbackListener(handler, holder.port as number),
		});
		const answer = host.listen(START, "hub");
		expect(answer.listening).toBe(false);
		expect(answer.error).toContain("busy");
	});

	it("stops on an owner's stop, ignores another peer's stop, and expires after ttl", async () => {
		const t = harness();
		t.host.listen(START, "hub");
		const port = t.ports[0] as number;
		t.host.listen({ action: "stop", session_id: "sess-1" }, "intruder");
		expect((await hit(port, "code=c&state=other")).status).toBe(400);
		t.host.listen({ action: "stop", session_id: "sess-1" }, "hub");
		expect(await closed(port)).toBe(true);

		t.host.listen({ ...START, session_id: "sess-2", ttl_ms: 30 }, "hub");
		expect(await closed(t.ports[1] as number)).toBe(true);
		expect(t.delivered).toEqual([]);
	});

	it("a newer start supersedes the active capture", async () => {
		const t = harness();
		t.host.listen(START, "hub");
		t.host.listen({ ...START, session_id: "sess-2", state: "state-2" }, "hub");
		expect(await closed(t.ports[0] as number)).toBe(true);
		expect((await hit(t.ports[1] as number, "code=c&state=state-2")).status).toBe(200);
		expect(t.delivered[0]?.payload.session_id).toBe("sess-2");
	});
});
