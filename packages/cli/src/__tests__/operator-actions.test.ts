import { describe, expect, it } from "bun:test";
import {
	runCatalogRefresh,
	runSyncReconnect,
	STALE_DAEMON_HINT,
} from "../commands/operator-actions";
import {
	createSyncReconnectAction,
	type ReconnectableSyncClient,
} from "../commands/start/operator-actions";

/** A WsSyncClient stand-in that records every forceReconnect reason. */
function fakeClient(result: ReturnType<ReconnectableSyncClient["forceReconnect"]>) {
	const reasons: Array<string | undefined> = [];
	const client: ReconnectableSyncClient = {
		forceReconnect(reason) {
			reasons.push(reason);
			return result;
		},
	};
	return { client, reasons };
}

describe("createSyncReconnectAction (#377)", () => {
	it("calls forceReconnect('operator') on a spoke and returns its outcome", () => {
		for (const result of ["cycling", "dialing", "in_progress"] as const) {
			const { client, reasons } = fakeClient(result);
			const action = createSyncReconnectAction({ role: () => "spoke", client: () => client });
			expect(action()).toEqual({ ok: true, result });
			expect(reasons).toEqual(["operator"]);
		}
	});

	it("refuses on the hub without touching any client", () => {
		const { client, reasons } = fakeClient("cycling");
		const outcome = createSyncReconnectAction({ role: () => "hub", client: () => client })();
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) expect(outcome.reason).toBe("hub_role");
		expect(reasons).toEqual([]);
	});

	it("reports no_client before sync init or with sync unconfigured", () => {
		for (const role of ["spoke", undefined] as const) {
			const outcome = createSyncReconnectAction({ role: () => role, client: () => null })();
			expect(outcome.ok).toBe(false);
			if (!outcome.ok) expect(outcome.reason).toBe("no_client");
		}
	});

	it("reports stopped when the client is shutting down", () => {
		const { client } = fakeClient("stopped");
		const outcome = createSyncReconnectAction({ role: () => "spoke", client: () => client })();
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) expect(outcome.reason).toBe("stopped");
	});

	it("reads the client late, so a client assigned after construction is used", () => {
		let current: ReconnectableSyncClient | null = null;
		const action = createSyncReconnectAction({ role: () => "spoke", client: () => current });
		expect(action().ok).toBe(false);
		current = fakeClient("cycling").client;
		expect(action()).toEqual({ ok: true, result: "cycling" });
	});
});

/** A fake daemon on an ephemeral port that answers every request with `response()`. */
async function withDaemon(response: () => Response, run: (url: string) => Promise<void>) {
	const server = Bun.serve({ port: 0, hostname: "localhost", fetch: () => response() });
	try {
		await run(`http://localhost:${server.port}`);
	} finally {
		server.stop(true);
	}
}

async function failure(run: () => Promise<void>): Promise<string> {
	try {
		await run();
	} catch (error) {
		return (error as Error).message;
	}
	throw new Error("expected the operator action to fail");
}

describe("operator-action stale-daemon hint", () => {
	const actions = [
		["catalog-refresh", runCatalogRefresh],
		["sync-reconnect", runSyncReconnect],
	] as const;

	it("hints at a daemon restart on a non-JSON 404", async () => {
		for (const [, action] of actions) {
			await withDaemon(
				() => new Response("Not Found", { status: 404 }),
				async (url) => {
					const message = await failure(() => action({ url }));
					expect(message).toContain("HTTP 404");
					expect(message).toContain(STALE_DAEMON_HINT);
				},
			);
		}
	});

	it("omits the hint on a JSON 404 or a non-404 failure", async () => {
		const responses = [
			() => Response.json({ error: "No such thing" }, { status: 404 }),
			() => new Response("upstream down", { status: 502 }),
		];
		for (const [, action] of actions) {
			for (const response of responses) {
				await withDaemon(response, async (url) => {
					const message = await failure(() => action({ url }));
					expect(message).not.toContain(STALE_DAEMON_HINT);
				});
			}
		}
	});
});
