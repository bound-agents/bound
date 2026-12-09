import { describe, expect, it, vi } from "bun:test";
import type { BoundClient } from "@bound/client";
import type { AppLogger } from "../logging";
import { materializeDraftThread } from "../session/materialize";

function setup(overrides: { createThread?: () => Promise<unknown> } = {}) {
	const calls: string[] = [];
	const client = {
		createThread: vi.fn(
			overrides.createThread ??
				(async () => {
					calls.push("create");
					return { id: "t-new", title: null };
				}),
		),
		subscribe: vi.fn(() => {
			calls.push("subscribe");
		}),
	} as unknown as BoundClient;
	const logger = { info: vi.fn(), error: vi.fn() } as unknown as Pick<AppLogger, "info" | "error">;
	const acquireLock = vi.fn(() => {
		calls.push("lock");
	});
	const rememberLocalSession = vi.fn(() => {
		calls.push("remember");
	});
	return { calls, client, logger, acquireLock, rememberLocalSession };
}

describe("materializeDraftThread (#541)", () => {
	it("creates a boundless-tagged thread, then locks, registers, and subscribes in order", async () => {
		const { calls, client, logger, acquireLock, rememberLocalSession } = setup();
		const result = await materializeDraftThread({
			client,
			configDir: "/config",
			cwd: "/work",
			logger,
			deps: { acquireLock, rememberLocalSession },
		});
		expect(result.ok && result.thread.id).toBe("t-new");
		expect(client.createThread).toHaveBeenCalledWith({ interface: "boundless" });
		expect(acquireLock).toHaveBeenCalledWith("/config", "t-new", "/work");
		expect(rememberLocalSession).toHaveBeenCalledWith("/config", "t-new", "/work");
		expect(client.subscribe).toHaveBeenCalledWith("t-new");
		expect(calls).toEqual(["create", "lock", "remember", "subscribe"]);
	});

	it("stays in draft when createThread fails: no lock, no subscribe", async () => {
		const { client, logger, acquireLock, rememberLocalSession } = setup({
			createThread: async () => {
				throw new Error("daemon down");
			},
		});
		const result = await materializeDraftThread({
			client,
			configDir: "/config",
			cwd: "/work",
			logger,
			deps: { acquireLock, rememberLocalSession },
		});
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toContain("daemon down");
		expect(acquireLock).not.toHaveBeenCalled();
		expect(client.subscribe).not.toHaveBeenCalled();
	});

	it("does not subscribe when the lock cannot be taken", async () => {
		const { client, logger, rememberLocalSession } = setup();
		const result = await materializeDraftThread({
			client,
			configDir: "/config",
			cwd: "/work",
			logger,
			deps: {
				acquireLock: () => {
					throw new Error("thread is locked by pid 1");
				},
				rememberLocalSession,
			},
		});
		expect(result).toEqual({ ok: false, error: "thread is locked by pid 1" });
		expect(rememberLocalSession).not.toHaveBeenCalled();
		expect(client.subscribe).not.toHaveBeenCalled();
	});

	it("a session-registry write failure does not block the send", async () => {
		const { client, logger, acquireLock } = setup();
		const result = await materializeDraftThread({
			client,
			configDir: "/config",
			cwd: "/work",
			logger,
			deps: {
				acquireLock,
				rememberLocalSession: () => {
					throw new Error("EACCES");
				},
			},
		});
		expect(result.ok).toBe(true);
		expect(client.subscribe).toHaveBeenCalledWith("t-new");
	});
});
