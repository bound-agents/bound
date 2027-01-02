import { beforeEach, describe, expect, it, vi } from "bun:test";
import type { BoundClient } from "@bound/client";
import { render } from "ink-testing-library";
import React from "react";
import type { McpServerManager } from "../mcp/manager";
import { App } from "../tui/App";
import { Banner } from "../tui/components/Banner";
import { StatusBar } from "../tui/components/StatusBar";
import {
	effortSavedMessage,
	effortShowMessage,
	effortUnknownMessage,
	effortUnsupportedMessage,
	modelReasoningFor,
	statusEffortLabel,
} from "../tui/util/effort";
import { frameLines, mountTerminal, visibleWidth } from "./ink-terminal-harness";

describe("statusEffortLabel", () => {
	it("shows the override or default for reasoning models", () => {
		expect(statusEffortLabel({ supported: true }, null)).toBe("default");
		expect(statusEffortLabel({ supported: true }, "high")).toBe("high");
	});
	it("hides effort for models known not to reason", () => {
		expect(statusEffortLabel({ supported: false }, "high")).toBeNull();
	});
	it("shows only an override when support is unknown", () => {
		expect(statusEffortLabel(undefined, null)).toBeNull();
		expect(statusEffortLabel(undefined, "low")).toBe("low");
	});
	it("prefers the routing entry, then the /models row", () => {
		const models = [
			{ id: "b", logical_model: "m", provider: "p", host: "h", via: "local", status: "local" },
		] as never;
		expect(
			modelReasoningFor("m", models, [
				{ logical_model: "m", reasoning: { supported: false } },
			] as never),
		).toEqual({ supported: false });
		const withRow = [{ ...(models as never[])[0], reasoning: { supported: true } }] as never;
		expect(modelReasoningFor("m", withRow, [])).toEqual({ supported: true });
		expect(modelReasoningFor("m", models, [])).toBeUndefined();
	});
});

describe("StatusBar effort segment", () => {
	const base = {
		threadId: "0192f1a4-7b3c-7def-8a90-123456789abc",
		connectionState: "connected" as const,
		mcpServerCount: 2,
		cwd: "/Users/operator/Documents/GitHub/bound/packages/less",
	};

	it("renders `effort default` for a reasoning model with no override", () => {
		const { lastFrame } = render(
			React.createElement(StatusBar, { ...base, model: "Opus", effort: "default" }),
		);
		expect(lastFrame() ?? "").toContain("effort default");
	});

	it("keeps the identity row on one physical line at narrow widths with the full thread id", async () => {
		for (const columns of [60, 80]) {
			const t = mountTerminal(
				React.createElement(StatusBar, {
					...base,
					model: `Claude Opus 5.5 ${"long name ".repeat(6)}`,
					servingModel: "Claude Sonnet 5.5",
					failoverHost: "DESKTOP-HP640DM",
					effort: "xhigh",
				}),
				{ rows: 20, columns, debug: true },
			);
			await new Promise((r) => setTimeout(r, 30));
			const lines = frameLines(t.stdout.lastFrame()).filter((l) => l.trim() !== "");
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain(base.threadId);
			expect(visibleWidth(lines[0] ?? "")).toBeLessThanOrEqual(columns);
			t.unmount();
		}
	});
});

describe("/effort banners", () => {
	const all = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
	const longName = "Claude Opus 5.5 with a very long display name";
	const messages = [
		effortShowMessage("minimal", all),
		effortShowMessage(null, all),
		effortUnknownMessage(all),
		effortSavedMessage(longName, "minimal"),
		effortSavedMessage(longName, null),
		effortUnsupportedMessage(longName),
	];

	it("fit one text line at 80 columns without losing any of the message", async () => {
		for (const message of messages) {
			const t = mountTerminal(
				React.createElement(Banner, { type: "error", message, onDismiss: () => {} }),
				{ rows: 20, columns: 80, debug: true },
			);
			await new Promise((r) => setTimeout(r, 30));
			const lines = frameLines(t.stdout.lastFrame()).filter((l) => l.trim() !== "");
			t.unmount();
			// Top border, one text line, bottom border.
			expect(lines).toHaveLength(3);
			expect(lines[1]).toContain(message);
		}
	});
});

describe("App /effort", () => {
	const tick = () => new Promise((resolve) => setTimeout(resolve, 150));
	const mcpManager = {
		getServerStates: vi.fn().mockReturnValue(new Map()),
		getRunningTools: vi.fn().mockReturnValue(new Map()),
		ensureAllEnabled: vi.fn(),
	} as unknown as McpServerManager;
	const logger = { info: vi.fn(), error: vi.fn() };
	let client: BoundClient & { setClusterDefaults: ReturnType<typeof vi.fn> };
	let efforts: Record<string, string>;

	const routingEntry = (logical: string, reasoning?: unknown) => ({
		logical_model: logical,
		display_name: logical.toUpperCase(),
		route_order: null,
		fallback_policy: { mode: "auto" },
		routes: [],
		stale_routes: [],
		...(reasoning ? { reasoning } : {}),
	});

	beforeEach(() => {
		efforts = {};
		client = {
			listThreads: vi.fn().mockResolvedValue([]),
			listModels: vi.fn().mockResolvedValue({ models: [], default: "" }),
			getRoutingModels: vi.fn().mockResolvedValue({
				models: [
					routingEntry("opus", { supported: true, effort_values: ["low", "high"] }),
					routingEntry("sonnet", { supported: true }),
					routingEntry("plain", { supported: false }),
					routingEntry("legacy"),
				],
			}),
			getClusterDefaults: vi.fn(async () => ({ roles: {}, model_efforts: { ...efforts } })),
			setClusterDefaults: vi.fn(async (body: { model_efforts: Record<string, string | null> }) => {
				for (const [k, v] of Object.entries(body.model_efforts)) {
					if (v === null) delete efforts[k];
					else efforts[k] = v;
				}
				return { ok: true };
			}),
			subscribe: vi.fn(),
			on: vi.fn().mockReturnValue(() => {}),
			off: vi.fn(),
			onToolCall: vi.fn(),
			sendMessage: vi.fn().mockReturnValue(true),
			connectionState: "connected",
		} as never;
	});

	async function run(model: string, command: string) {
		const app = render(
			React.createElement(App, {
				client,
				threadId: "thread-e1",
				configDir: "/tmp",
				cwd: "/home/user",
				hostname: "localhost",
				mcpManager,
				mcpConfigs: [],
				logger: logger as never,
				initialMessages: [],
				model,
				toolHandlers: new Map(),
			} as never),
		);
		await tick();
		app.stdin.write(command);
		await tick();
		app.stdin.write("\r");
		await tick();
		return app;
	}

	it("shows `effort default` for a reasoning model and hides it for a non-reasoning one", async () => {
		const a = await run("opus", "");
		expect(a.lastFrame() ?? "").toContain("effort default");
		a.unmount();
		const b = await run("plain", "");
		expect(b.lastFrame() ?? "").not.toContain("effort");
		b.unmount();
		const c = await run("legacy", "");
		expect(c.lastFrame() ?? "").not.toContain("effort");
		c.unmount();
	});

	it("validates against the model's own ladder", async () => {
		const app = await run("opus", "/effort xhigh");
		const frame = app.lastFrame() ?? "";
		expect(frame).toContain("Use low/high/clear");
		expect(client.setClusterDefaults).not.toHaveBeenCalled();
		app.unmount();
	});

	it("sets a ladder level and shows it in the status bar", async () => {
		const app = await run("opus", "/effort high");
		expect(client.setClusterDefaults).toHaveBeenCalledWith({ model_efforts: { opus: "high" } });
		await tick();
		expect(app.lastFrame() ?? "").toContain("effort high");
		app.unmount();
	});

	it("falls back to the whole vocabulary when no ladder is published", async () => {
		const app = await run("sonnet", "/effort xhigh");
		expect(client.setClusterDefaults).toHaveBeenCalledWith({ model_efforts: { sonnet: "xhigh" } });
		app.unmount();
	});

	it("clears with `clear`", async () => {
		efforts = { opus: "low" };
		const app = await run("opus", "/effort clear");
		expect(client.setClusterDefaults).toHaveBeenCalledWith({ model_efforts: { opus: null } });
		app.unmount();
	});

	it("says a non-reasoning model does not support effort instead of setting it", async () => {
		const app = await run("plain", "/effort high");
		expect(app.lastFrame() ?? "").toContain("does not support reasoning effort");
		expect(client.setClusterDefaults).not.toHaveBeenCalled();
		app.unmount();
	});
});
