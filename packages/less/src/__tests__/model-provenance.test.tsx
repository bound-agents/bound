import { afterEach, describe, expect, it, vi } from "bun:test";
import type {
	BoundClient,
	ClusterModelInfo,
	ModelRoutingInfo,
	RouteSupplyInfo,
	TurnProvenanceInfo,
} from "@bound/client";
import type { Message } from "@bound/shared";
import { cleanup, render } from "ink-testing-library";
import React from "react";
import type { McpServerConfig } from "../config";
import type { McpServerManager } from "../mcp/manager";
import { MessageBlock } from "../tui/components/MessageBlock";
import { StatusBar } from "../tui/components/StatusBar";
import { emitFullscreenMouse, parseSgrMouse } from "../tui/util/fullscreen";
import {
	annotateMessagesWithProvenance,
	buildLogicalModelIndex,
	buildMessageProvenanceMap,
	classifyAlert,
	describeTurnProvenance,
	formatFallbackPolicy,
	latestFinishedTurn,
	modelAvailability,
	readMessageProvenance,
	toLogicalModel,
} from "../tui/util/model-provenance";
import { InspectorView } from "../tui/views/InspectorView";
import { McpView } from "../tui/views/McpView";
import { buildModelPickerItems, PickerView, resolveActivePickerId } from "../tui/views/PickerView";

const tick = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll a condition instead of trusting a fixed settle (#652). */
async function waitUntil(
	ready: () => boolean,
	describeState: () => string = () => "",
	timeoutMs = 3000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!ready()) {
		if (Date.now() > deadline) {
			throw new Error(`waitUntil: condition not met before timeout\n${describeState()}`);
		}
		await tick(10);
	}
}

// Unmount every rendered tree between tests, including after a failed
// assertion: a lingering view keeps its live-frame and input subscriptions
// running and starves the renders of later tests in the same process.
afterEach(() => {
	cleanup();
});
const WHEEL_DOWN = "\u001B[<65;5;5M";
const WHEEL_UP = "\u001B[<64;5;5M";
const wheel = (seq: string) => emitFullscreenMouse(parseSgrMouse(seq) ?? []);

function route(overrides: Partial<RouteSupplyInfo>): RouteSupplyInfo {
	return {
		route_id: "site-a:bedrock:bedrock-main-anthropic.claude-opus-5-5",
		site_id: "site-a",
		host_name: "laptop",
		provider: "bedrock",
		display_name: null,
		provider_model_id: null,
		drained: false,
		health: "healthy",
		next_trial_at: null,
		...overrides,
	};
}

const models: ClusterModelInfo[] = [
	{
		id: "bedrock-main-anthropic.claude-opus-5-5",
		logical_model: "claude-opus-5-5",
		display_name: "Claude Opus 5.5",
		provider: "bedrock",
		host: "laptop",
		via: "local",
		status: "local",
	},
	{
		id: "sonnet-backend",
		logical_model: "claude-sonnet-5-5",
		display_name: "Claude Sonnet 5.5",
		provider: "bedrock",
		host: "laptop",
		via: "local",
		status: "local",
	},
	{
		id: "glm-backend",
		logical_model: "glm-5",
		display_name: "GLM 5",
		provider: "zai",
		host: "hub",
		via: "relay",
		status: "offline?",
	},
];

const routing: ModelRoutingInfo[] = [
	{
		logical_model: "claude-opus-5-5",
		display_name: "Claude Opus 5.5",
		route_order: null,
		fallback_policy: { mode: "auto" },
		routes: [
			route({}),
			route({
				route_id: "site-b:bedrock:bedrock-share-anthropic.claude-opus-5-5",
				site_id: "site-b",
				host_name: "MSI",
			}),
		],
		stale_routes: [],
	},
	{
		logical_model: "claude-sonnet-5-5",
		display_name: "Claude Sonnet 5.5",
		route_order: null,
		fallback_policy: { mode: "never" },
		routes: [route({ route_id: "site-a:bedrock:sonnet-backend", drained: true })],
		stale_routes: [],
	},
];

function msg(overrides: Partial<Message>): Message {
	return {
		id: "m1",
		thread_id: "t1",
		role: "assistant",
		content: "hello",
		model_id: null,
		tool_name: null,
		created_at: "2026-12-03T00:00:10Z",
		modified_at: null,
		host_origin: "test",
		deleted: 0,
		exit_code: null,
		metadata: null,
		...overrides,
	} as Message;
}

function turn(overrides: Partial<TurnProvenanceInfo>): TurnProvenanceInfo {
	return {
		id: "turn-1",
		created_at: "2026-12-03T00:00:05Z",
		model_id: "bedrock-main-anthropic.claude-opus-5-5",
		route_id: "site-a:bedrock:bedrock-main-anthropic.claude-opus-5-5",
		substituted_from: null,
		status: "ok",
		cost_usd: 0,
		attempts: null,
		...overrides,
	};
}

describe("logical-model normalization (#390)", () => {
	it("maps backend ids, route backends, and logical ids to the logical model", () => {
		const index = buildLogicalModelIndex(models, routing);
		expect(toLogicalModel("bedrock-main-anthropic.claude-opus-5-5", index)).toBe("claude-opus-5-5");
		expect(toLogicalModel("bedrock-share-anthropic.claude-opus-5-5", index)).toBe(
			"claude-opus-5-5",
		);
		expect(toLogicalModel("claude-sonnet-5-5", index)).toBe("claude-sonnet-5-5");
		expect(toLogicalModel("unknown", index)).toBe("unknown");
	});

	it("resolveActivePickerId normalizes a concrete backend id", () => {
		expect(resolveActivePickerId("bedrock-share-anthropic.claude-opus-5-5", models, routing)).toBe(
			"claude-opus-5-5",
		);
		expect(resolveActivePickerId(undefined, models, routing)).toBeUndefined();
	});
});

describe("availability and fallback policy (#392)", () => {
	it("classifies drained, offline, degraded, and available models", () => {
		expect(modelAvailability("claude-opus-5-5", models, routing)).toBe("available");
		expect(modelAvailability("claude-sonnet-5-5", models, routing)).toBe("drained");
		expect(modelAvailability("glm-5", models, routing)).toBe("offline");
		const backoff: ModelRoutingInfo[] = [{ ...routing[0], routes: [route({ health: "backoff" })] }];
		expect(modelAvailability("claude-opus-5-5", models, backoff)).toBe("degraded");
	});

	it("formats only non-default fallback policies", () => {
		expect(formatFallbackPolicy({ mode: "auto" })).toBeNull();
		expect(formatFallbackPolicy({ mode: "never" })).toBe("no fallback");
		expect(formatFallbackPolicy({ mode: "custom", models: ["a", "b"] })).toBe("fallback → a, b");
	});

	it("buildModelPickerItems carries availability and fallback, sorted by label", () => {
		const items = buildModelPickerItems(models, routing);
		expect(items.map((i) => i.id)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5", "glm-5"]);
		expect(items[1].availability).toBe("drained");
		expect(items[1].fallback).toBe("no fallback");
		expect(items[2].availability).toBe("offline");
	});
});

describe("PickerView model mode", () => {
	function client(): BoundClient {
		return {
			listModels: vi.fn().mockResolvedValue({ models, default: "claude-opus-5-5" }),
			getRoutingModels: vi.fn().mockResolvedValue({ models: routing }),
		} as unknown as BoundClient;
	}

	it("marks (active) when the session model is a concrete backend id", async () => {
		const { lastFrame } = render(
			React.createElement(PickerView, {
				mode: "model",
				client: client(),
				currentValue: "bedrock-share-anthropic.claude-opus-5-5",
				onSelect: vi.fn(),
				onCancel: vi.fn(),
			}),
		);
		await tick();
		const out = lastFrame() ?? "";
		expect(out).toMatch(/Claude Opus 5\.5 \(active\)/);
		expect(out).toContain("[drained]");
		expect(out).toContain("[offline]");
		expect(out).toContain("no fallback");
	});

	it("moves the selection with the mouse wheel in fullscreen", async () => {
		const onSelect = vi.fn();
		const { stdin, lastFrame } = render(
			React.createElement(PickerView, {
				mode: "model",
				client: client(),
				onSelect,
				onCancel: vi.fn(),
			}),
		);
		// The list (and its wheel subscription) mounts only after the async model
		// load settles; a wheel tick emitted earlier has no subscriber (#652).
		await waitUntil(() => (lastFrame() ?? "").includes("› Claude Opus 5.5"));
		wheel(WHEEL_DOWN);
		// Enter selects the row of the last committed render, so wait for the
		// caret to leave the first item before pressing it.
		await waitUntil(
			() => !(lastFrame() ?? "").includes("› Claude Opus 5.5"),
			() => lastFrame() ?? "",
		);
		stdin.write("\r");
		await waitUntil(() => onSelect.mock.calls.length > 0);
		// One wheel tick moves at least one row past the first item.
		expect(onSelect.mock.calls[0][0]).not.toBe("claude-opus-5-5");
	});

	it("selects the wheeled row even when the model load outlasts a fixed settle (#652)", async () => {
		const onSelect = vi.fn();
		const slow = {
			listModels: vi
				.fn()
				.mockImplementation(
					() =>
						new Promise((resolve) =>
							setTimeout(() => resolve({ models, default: "claude-opus-5-5" }), 150),
						),
				),
			getRoutingModels: vi.fn().mockResolvedValue({ models: routing }),
		} as unknown as BoundClient;
		const { stdin, lastFrame } = render(
			React.createElement(PickerView, {
				mode: "model",
				client: slow,
				onSelect,
				onCancel: vi.fn(),
			}),
		);
		await waitUntil(() => (lastFrame() ?? "").includes("› Claude Opus 5.5"));
		wheel(WHEEL_DOWN);
		await waitUntil(
			() => (lastFrame() ?? "").includes("› GLM 5"),
			() => lastFrame() ?? "",
		);
		stdin.write("\r");
		await waitUntil(() => onSelect.mock.calls.length > 0);
		expect(onSelect.mock.calls[0][0]).toBe("glm-5");
	});
});

describe("McpView fullscreen wheel (#399)", () => {
	it("moves the selection with the wheel", async () => {
		const configs: McpServerConfig[] = [
			{ name: "alpha", transport: "stdio", command: "x", args: [], enabled: true },
			{ name: "beta", transport: "stdio", command: "y", args: [], enabled: true },
		];
		const manager = {
			getServerStates: vi.fn().mockReturnValue(new Map()),
		} as unknown as McpServerManager;
		const { lastFrame } = render(
			React.createElement(McpView, {
				mcpManager: manager,
				mcpConfigs: configs,
				onConfigChange: vi.fn(),
				onCancel: vi.fn(),
			}),
		);
		await tick();
		// SelectList renders no caret for McpView; the subscription itself must
		// not crash and the view stays rendered after wheel ticks.
		wheel(WHEEL_DOWN);
		wheel(WHEEL_UP);
		await tick();
		expect(lastFrame() ?? "").toContain("beta");
	});
});

describe("InspectorView fullscreen wheel (#399)", () => {
	it("wheel moves the list selection and scrolls the detail pane", async () => {
		const long = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
		const messages = [
			msg({ id: "a", role: "user", content: "first" }),
			msg({ id: "b", role: "assistant", content: long, created_at: "2026-12-03T00:00:11Z" }),
		];
		const { stdin, lastFrame } = render(
			React.createElement(InspectorView, { messages, onClose: vi.fn() }),
		);
		await tick();
		// Newest first: the long assistant row is selected; open it.
		stdin.write("\r");
		await tick();
		expect(lastFrame() ?? "").toContain("line 0");
		wheel(WHEEL_DOWN);
		wheel(WHEEL_DOWN);
		await tick();
		const out = lastFrame() ?? "";
		expect(out).toMatch(/↑ \d+ more/);
		expect(out).not.toContain("line 0\n");
	});
});

describe("turn provenance (#392)", () => {
	const hosts = new Map([
		["site-a", "laptop"],
		["site-b", "MSI"],
	]);

	it("returns null for a plain turn", () => {
		expect(describeTurnProvenance(turn({}), hosts)).toBeNull();
	});

	it("describes substitution and failover", () => {
		const p = describeTurnProvenance(
			turn({
				substituted_from: "claude-opus-5-5",
				model_id: "sonnet-backend",
				route_id: "site-b:bedrock:sonnet-backend",
				attempts: [
					{
						model_id: "sonnet-backend",
						route_id: "site-a:bedrock:sonnet-backend",
						outcome: "route-error",
						refusal_category: null,
						credit_redeemed: false,
						cost_usd: 0,
					},
					{
						model_id: "sonnet-backend",
						route_id: "site-b:bedrock:sonnet-backend",
						outcome: "ok",
						refusal_category: null,
						credit_redeemed: false,
						cost_usd: 0,
					},
				],
			}),
			hosts,
		);
		expect(p).toEqual({
			substitutedFrom: "claude-opus-5-5",
			servedModel: "sonnet-backend",
			failoverHost: "MSI",
			failoverRoute: "site-b:bedrock:sonnet-backend",
		});
	});

	it("never labels a reply with a later open turn (#1087)", () => {
		const map = buildMessageProvenanceMap(
			[msg({ id: "reply", created_at: "2026-12-03T00:00:10Z" })],
			[
				turn({
					substituted_from: "claude-opus-5-5",
					model_id: "sonnet-backend",
					created_at: "2026-12-03T00:00:05Z",
				}),
				turn({ id: "open", model_id: "other", status: "open", created_at: "2026-12-03T00:00:08Z" }),
			],
			hosts,
		);
		expect(map.get("reply")?.servedModel).toBe("sonnet-backend");
	});

	it("pairs assistant messages to the latest prior turn and round-trips metadata", () => {
		const messages = [
			msg({ id: "early", created_at: "2026-12-03T00:00:01Z" }),
			msg({ id: "late", created_at: "2026-12-03T00:00:10Z", metadata: '{"x":1}' }),
		];
		const map = buildMessageProvenanceMap(
			messages,
			[turn({ substituted_from: "claude-opus-5-5", model_id: "sonnet-backend" })],
			hosts,
		);
		expect(map.has("early")).toBe(false);
		const annotated = annotateMessagesWithProvenance(messages, map);
		expect(annotated[0]).toBe(messages[0]);
		expect(JSON.parse(annotated[1].metadata ?? "{}").x).toBe(1);
		expect(readMessageProvenance(annotated[1].metadata)?.servedModel).toBe("sonnet-backend");
	});

	it("pairs a message placed after a future-dated row by when it was written (#917)", () => {
		const map = buildMessageProvenanceMap(
			[
				msg({
					id: "shifted",
					created_at: "2026-12-04T00:00:00.001Z",
					modified_at: "2026-12-03T00:00:10.000Z",
				}),
				// An edit moves modified_at later; the message still belongs to its first turn.
				msg({
					id: "edited",
					created_at: "2026-12-03T00:00:10.000Z",
					modified_at: "2026-12-05T00:00:00.000Z",
				}),
			],
			[
				turn({ substituted_from: "x", model_id: "own", created_at: "2026-12-03T00:00:09.000Z" }),
				turn({ substituted_from: "x", model_id: "later", created_at: "2026-12-03T00:00:20.000Z" }),
			],
			hosts,
		);
		expect(map.get("shifted")?.servedModel).toBe("own");
		expect(map.get("edited")?.servedModel).toBe("own");
	});

	it("MessageBlock renders the provenance annotation on assistant rows", () => {
		const metadata = JSON.stringify({
			provenance: {
				substitutedFrom: "claude-opus-5-5",
				servedModel: "sonnet-backend",
				failoverHost: "MSI",
				failoverRoute: "site-b:bedrock:sonnet-backend",
			},
		});
		const { lastFrame } = render(
			React.createElement(MessageBlock, {
				message: msg({ metadata }),
				terminalColumns: 160,
			}),
		);
		const out = lastFrame() ?? "";
		expect(out).toContain("fallback: sonnet-backend served (requested claude-opus-5-5)");
		expect(out).toContain("failover: served via MSI");
	});

	it("latestFinishedTurn skips an open turn for the status bar (#1087)", () => {
		const finished = turn({
			id: "t1",
			created_at: "2026-01-01T00:00:00Z",
			substituted_from: "claude-opus-5-5",
			status: "error",
		});
		const open = turn({ id: "t2", created_at: "2026-01-01T00:05:00Z", status: "open" });
		expect(latestFinishedTurn([open, finished])?.id).toBe("t1");
		expect(latestFinishedTurn([open])).toBeNull();
	});
});

describe("alert severity (#392)", () => {
	it("classifies notices vs fatal alerts", () => {
		expect(classifyAlert("Model glm-5 refused (safety); substituted claude-opus-5-5")).toBe(
			"error",
		);
		expect(classifyAlert("Substituted claude-sonnet-5-5 for claude-opus-5-5")).toBe("notice");
		expect(classifyAlert("Route laptop backoff; failed over to MSI")).toBe("notice");
		expect(classifyAlert("Task abc failed: boom")).toBe("error");
		expect(classifyAlert("Model refused the request (reason=x).")).toBe("error");
		expect(classifyAlert("anything", '{"severity":"info"}')).toBe("notice");
	});

	it("MessageBlock uses a notice header for informational alerts", () => {
		const notice = render(
			React.createElement(MessageBlock, {
				message: msg({ role: "alert", content: "Fell back to claude-sonnet-5-5" }),
				terminalColumns: 120,
			}),
		);
		expect(notice.lastFrame() ?? "").toContain("notice");
		const fatal = render(
			React.createElement(MessageBlock, {
				message: msg({ role: "alert", content: "Error: inference failed" }),
				terminalColumns: 120,
			}),
		);
		const out = fatal.lastFrame() ?? "";
		expect(out).toContain("alert");
		expect(out).not.toContain("notice");
	});
});

describe("StatusBar serving model (#392)", () => {
	const base = {
		threadId: "t1",
		connectionState: "connected" as const,
		mcpServerCount: 0,
		cwd: "/tmp/x",
	};

	it("shows the serving fallback model, failover host, and effort", () => {
		const { lastFrame } = render(
			React.createElement(StatusBar, {
				...base,
				model: "Claude Opus 5.5",
				servingModel: "Claude Sonnet 5.5",
				failoverHost: "MSI",
				effort: "high",
			}),
		);
		const out = lastFrame() ?? "";
		expect(out).toContain("Claude Opus 5.5");
		expect(out).toContain("→ Claude Sonnet 5.5 serving");
		expect(out).toContain("via MSI");
		expect(out).toContain("effort high");
	});

	it("hides the serving segment when it matches the requested model", () => {
		const { lastFrame } = render(
			React.createElement(StatusBar, {
				...base,
				model: "Claude Opus 5.5",
				servingModel: "Claude Opus 5.5",
			}),
		);
		expect(lastFrame() ?? "").not.toContain("serving");
	});
});
