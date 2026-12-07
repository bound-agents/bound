import { describe, expect, it } from "bun:test";
import type { AllowlistConfig } from "@bound/shared";
import { createTelegramApi, TelegramApiError } from "../connectors/telegram-api.js";
import type { PlatformMcpRegistry } from "../mcp-registry.js";
import {
	setupTelegramServers,
	telegramIdentitiesFromAllowlist,
} from "../setup-platform-servers.js";
import { createMockTelegramApi, silentLogger, telegramConfig } from "./telegram-test-helpers.js";

describe("createTelegramApi", () => {
	it("POSTs JSON to /bot<token>/<method> and unwraps result", async () => {
		const requests: Array<{ url: string; init?: RequestInit }> = [];
		const api = createTelegramApi(
			"123:abc",
			async (url, init) => {
				requests.push({ url, init });
				return Response.json({ ok: true, result: { id: 1 } });
			},
			"https://tg.test",
		);
		await expect(api.call("getMe", { x: 1 })).resolves.toEqual({ id: 1 });
		expect(requests[0].url).toBe("https://tg.test/bot123:abc/getMe");
		expect(requests[0].init?.method).toBe("POST");
		expect(requests[0].init?.body).toBe(JSON.stringify({ x: 1 }));
	});

	it("throws TelegramApiError with retry_after and never leaks the token", async () => {
		const api = createTelegramApi(
			"123:abc",
			async () =>
				Response.json(
					{
						ok: false,
						error_code: 429,
						description: "Too Many Requests: retry after 3",
						parameters: { retry_after: 3 },
					},
					{ status: 429 },
				),
			"https://tg.test",
		);
		const err = (await api.call("sendMessage").catch((e: unknown) => e)) as TelegramApiError;
		expect(err).toBeInstanceOf(TelegramApiError);
		expect(err.errorCode).toBe(429);
		expect(err.retryAfter).toBe(3);
		expect(err.message).not.toContain("123:abc");
	});

	it("reports non-JSON responses with the HTTP status", async () => {
		const api = createTelegramApi("t", async () => new Response("<html>", { status: 502 }));
		await expect(api.call("getUpdates")).rejects.toMatchObject({ errorCode: 502 });
	});

	it("downloads files from /file/bot<token>/<path>", async () => {
		let seen = "";
		const api = createTelegramApi(
			"t",
			async (url) => {
				seen = url;
				return new Response(new Uint8Array([1, 2, 3]));
			},
			"https://tg.test",
		);
		expect(Array.from(await api.downloadFile("photos/a.jpg"))).toEqual([1, 2, 3]);
		expect(seen).toBe("https://tg.test/file/bott/photos/a.jpg");
		const failing = createTelegramApi("t", async () => new Response("", { status: 404 }));
		await expect(failing.downloadFile("x")).rejects.toMatchObject({ errorCode: 404 });
	});
});

describe("telegramIdentitiesFromAllowlist", () => {
	it("maps platforms.telegram IDs to allowlist usernames", () => {
		const allowlist: AllowlistConfig = {
			default_web_user: "alice",
			users: {
				alice: { display_name: "Alice", platforms: { telegram: "111", discord: "9" } },
				bob: { display_name: "Bob", platforms: { discord: "8" } },
				carol: { display_name: "Carol" },
			},
		};
		expect(telegramIdentitiesFromAllowlist(allowlist)).toEqual({ "111": "alice" });
		expect(telegramIdentitiesFromAllowlist(undefined)).toEqual({});
	});
});

function mockRegistry() {
	const registered: Array<{ name: string; server: { close: () => Promise<void> } }> = [];
	const registry = {
		registerServer: async (name: string, server: { close: () => Promise<void> }) => {
			registered.push({ name, server });
		},
	} as unknown as PlatformMcpRegistry;
	return { registry, registered };
}

describe("setupTelegramServers", () => {
	it("ignores non-telegram connectors", async () => {
		const { registry, registered } = mockRegistry();
		let built = false;
		await setupTelegramServers(
			{ ...telegramConfig(), platform: "discord" },
			registry,
			silentLogger,
			undefined,
			{
				apiFactory: () => {
					built = true;
					return createMockTelegramApi().api;
				},
			},
		);
		expect(built).toBe(false);
		expect(registered).toHaveLength(0);
	});

	it("validates the token with getMe before registering", async () => {
		const { registry, registered } = mockRegistry();
		const mock = createMockTelegramApi();
		mock.on("getMe", () => {
			throw new TelegramApiError("getMe", 401, "Unauthorized");
		});
		await expect(
			setupTelegramServers(telegramConfig(), registry, silentLogger, undefined, {
				apiFactory: () => mock.api,
			}),
		).rejects.toMatchObject({ errorCode: 401 });
		expect(registered).toHaveLength(0);
		expect(mock.callsTo("getUpdates")).toHaveLength(0);
	});

	it("throws without a token", async () => {
		const { registry } = mockRegistry();
		await expect(
			setupTelegramServers(telegramConfig({ token: undefined }), registry, silentLogger),
		).rejects.toThrow("bot token");
	});

	it("registers under the platform name, admits allowlist identities, and polls", async () => {
		const { registry, registered } = mockRegistry();
		const mock = createMockTelegramApi();
		await setupTelegramServers(telegramConfig({ allowed_users: [] }), registry, silentLogger, [], {
			apiFactory: (token) => {
				expect(token).toBe("123:secret-token");
				return mock.api;
			},
			allowlist: {
				default_web_user: "alice",
				users: { alice: { display_name: "Alice", platforms: { telegram: "111" } } },
			},
		});
		expect(registered.map((r) => r.name)).toEqual(["telegram"]);
		expect(mock.callsTo("getMe")).toHaveLength(1);
		expect(mock.callsTo("getUpdates").length).toBeGreaterThanOrEqual(1);
		await registered[0].server.close();
	});

	it("closes the poller when registration fails", async () => {
		const mock = createMockTelegramApi();
		const registry = {
			registerServer: async () => {
				throw new Error("registry down");
			},
		} as unknown as PlatformMcpRegistry;
		await expect(
			setupTelegramServers(telegramConfig(), registry, silentLogger, undefined, {
				apiFactory: () => mock.api,
			}),
		).rejects.toThrow("registry down");
		const pollsAfterClose = mock.callsTo("getUpdates").length;
		await new Promise((r) => setTimeout(r, 20));
		expect(mock.callsTo("getUpdates").length).toBe(pollsAfterClose);
	});
});
