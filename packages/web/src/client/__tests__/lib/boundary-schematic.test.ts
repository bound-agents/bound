import { describe, expect, it } from "bun:test";
import {
	type BoundaryInputs,
	buildBoundaryZones,
	classifyPulse,
	countRefreshes,
	LANDMARK_H,
	layoutBoundary,
} from "../../lib/boundary-schematic";

const EMPTY: BoundaryInputs = { mcpServers: null, bindings: null, vault: null, hosts: null };

const tools = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `t${i}` }));

const FULL: BoundaryInputs = {
	mcpServers: [
		{ name: "github", source: "cluster", tools: tools(40) },
		{ name: "sentry", source: "cluster", tools: tools(12) },
		{ name: "docs", source: "local", tools: tools(3) },
		{ name: "local-jail", source: "bms", tools: tools(5) },
	],
	bindings: [
		{ server_name: "discord", event_name: "message.received" },
		{ server_name: "discord", event_name: "reaction.added" },
		{ server_name: "slack", event_name: "message.received" },
	],
	vault: {
		vault_ready: true,
		active_key_id: "vk_0123456789abcdef",
		credentials: [
			{ id: "a", kind: "oauth_bundle", status: "active", refresh_owner: "site-1" },
			{ id: "b", kind: "oauth_bundle", status: "active", refresh_owner: "site-1" },
			{ id: "c", kind: "oauth_bundle", status: "error", refresh_owner: "site-2" },
			{ id: "d", kind: "secret", status: "active", refresh_owner: null },
		],
	},
	hosts: [
		{ site_id: "s1", host_name: "hub", online_at: "2026-12-08T00:00:00Z" },
		{ site_id: "s2", host_name: "laptop", online_at: null },
	],
	clientSessions: [
		{ connection_id: "conn-1", site_id: "s1" },
		{ connection_id: "conn-2", site_id: "s1" },
		{ connection_id: "conn-3", site_id: "s2" },
	],
};

function landmark(inputs: BoundaryInputs, id: string) {
	const lm = buildBoundaryZones(inputs)
		.flatMap((z) => z.landmarks)
		.find((l) => l.id === id);
	if (!lm) throw new Error(`missing landmark ${id}`);
	return lm;
}

describe("buildBoundaryZones", () => {
	it("renders three zones left to right with a bounded landmark set", () => {
		const zones = buildBoundaryZones(FULL);
		expect(zones.map((z) => z.id)).toEqual(["gateways", "vault", "execution"]);
		const all = zones.flatMap((z) => z.landmarks);
		expect(all.length).toBeGreaterThanOrEqual(6);
		expect(all.length).toBeLessThanOrEqual(12);
	});

	it("aggregates tools, channels, and secrets into counts instead of plotting them", () => {
		expect(landmark(FULL, "platform-connectors")).toMatchObject({ count: 2, detail: "3 bindings" });
		expect(landmark(FULL, "remote-mcp")).toMatchObject({ count: 2, detail: "52 tools" });
		expect(landmark(FULL, "local-mcp")).toMatchObject({ count: 1, detail: "3 tools" });
		expect(landmark(FULL, "credential-store")).toMatchObject({
			count: 4,
			status: "warn",
			detail: "1 need attention",
		});
		expect(landmark(FULL, "refresh-owners")).toMatchObject({
			count: 2,
			detail: "3 OAuth credentials",
		});
		expect(landmark(FULL, "vault-key")).toMatchObject({ count: 1, status: "ok" });
		expect(landmark(FULL, "boundless-sandboxes")).toMatchObject({
			count: 3,
			detail: "across 2 hosts",
			status: "ok",
		});
		expect(landmark(FULL, "bms-jails")).toMatchObject({ count: 2, detail: "1 online" });
		expect(landmark(FULL, "bms-mcp")).toMatchObject({ count: 1, detail: "5 tools", status: "ok" });
		expect(landmark({ ...FULL, clientSessions: [] }, "boundless-sandboxes")).toMatchObject({
			count: 0,
			detail: "none attached",
			status: "idle",
		});

		// Divergent MCP servers surface as warn status with count in detail.
		const diverged: BoundaryInputs = {
			...FULL,
			mcpServers: [
				{
					name: "github",
					source: "cluster",
					tools: tools(10),
					divergence: [{ field: "tools", message: "mismatch" }],
				},
			],
		};
		expect(landmark(diverged, "remote-mcp")).toMatchObject({
			count: 1,
			status: "warn",
			detail: "10 tools · 1 divergent",
		});

		// A thousand tools still yields the same landmark count.
		const huge = {
			...FULL,
			mcpServers: [{ name: "big", source: "cluster" as const, tools: tools(1000) }],
		};
		const n = (i: BoundaryInputs) => buildBoundaryZones(i).flatMap((z) => z.landmarks).length;
		expect(n(huge)).toBe(n(FULL));
	});

	it("marks every landmark unknown with a null count when nothing has loaded", () => {
		const all = buildBoundaryZones(EMPTY).flatMap((z) => z.landmarks);
		for (const lm of all) {
			expect(lm.count).toBeNull();
			expect(lm.status).toBe("unknown");
			expect(lm.detail).toBe("unavailable");
		}
	});

	it("shows idle zeros for loaded-but-empty sources", () => {
		const empty: BoundaryInputs = {
			mcpServers: [],
			bindings: [],
			vault: { credentials: [], vault_ready: true, active_key_id: null },
			hosts: [],
			clientSessions: [],
		};
		expect(landmark(empty, "platform-connectors")).toMatchObject({ count: 0, status: "idle" });
		expect(landmark(empty, "credential-store")).toMatchObject({ count: 0, status: "idle" });
		expect(landmark(empty, "vault-key")).toMatchObject({
			count: 0,
			status: "warn",
			detail: "no active key",
		});
		expect(landmark(empty, "boundless-sandboxes")).toMatchObject({ count: 0, status: "idle" });
	});

	it("keeps loaded sources intact when another source failed (partial state)", () => {
		const partial: BoundaryInputs = { ...FULL, vault: null, hosts: null };
		expect(landmark(partial, "remote-mcp").count).toBe(2);
		expect(landmark(partial, "platform-connectors").count).toBe(2);
		expect(landmark(partial, "credential-store")).toMatchObject({ count: null, status: "unknown" });
		expect(landmark(partial, "bms-jails")).toMatchObject({ count: null, status: "unknown" });
	});

	it("flags a locked vault on this host", () => {
		const locked = {
			...FULL,
			vault: { ...(FULL.vault as NonNullable<BoundaryInputs["vault"]>), vault_ready: false },
		};
		expect(landmark(locked, "vault-key")).toMatchObject({
			status: "warn",
			detail: "locked on this host",
		});
	});

	it("routes each zone and landmark to a management panel", () => {
		const zones = buildBoundaryZones(FULL);
		expect(zones.map((z) => z.section)).toEqual(["connectors", "credentials", "mcp"]);
		expect(landmark(FULL, "platform-connectors").section).toBe("connectors");
		expect(landmark(FULL, "remote-mcp").section).toBe("mcp");
		expect(landmark(FULL, "refresh-owners").section).toBe("credentials");
	});
});

describe("layoutBoundary", () => {
	const zones = buildBoundaryZones(FULL);

	it("lays zones out left to right on wide screens", () => {
		const l = layoutBoundary(zones, false);
		const [g, v, e] = ["gateways", "vault", "execution"].map((id) => l.zones.get(id as never));
		expect(g && v && e).toBeTruthy();
		expect((g?.x ?? 0) < (v?.x ?? 0)).toBe(true);
		expect((v?.x ?? 0) < (e?.x ?? 0)).toBe(true);
		expect(g?.y).toBe(v?.y);
		expect(l.conduits.map((c) => c.id).sort()).toEqual([
			"gateways-execution",
			"gateways-vault",
			"vault-execution",
		]);
		expect(l.conduits.map((c) => c.label)).toEqual([
			"AUTH / TOKENS",
			"SCOPED INJECT",
			"DIRECT MCP TOOL CALLS",
		]);
	});

	it("stacks zones top to bottom on narrow screens with >= 44px landmarks", () => {
		const l = layoutBoundary(zones, true);
		expect(l.width).toBe(360);
		const g = l.zones.get("gateways");
		const v = l.zones.get("vault");
		const e = l.zones.get("execution");
		expect(g?.x).toBe(v?.x);
		expect((g?.y ?? 0) + (g?.h ?? 0) < (v?.y ?? 0)).toBe(true);
		expect((v?.y ?? 0) + (v?.h ?? 0) < (e?.y ?? 0)).toBe(true);
		expect(LANDMARK_H).toBeGreaterThanOrEqual(44);
		for (const box of l.landmarks.values()) {
			expect(box.h).toBeGreaterThanOrEqual(44);
			expect(box.x + box.w).toBeLessThanOrEqual(l.width);
		}
		expect(l.height).toBeGreaterThan((e?.y ?? 0) + (e?.h ?? 0));
	});
});

describe("pulses", () => {
	const names = new Set(["github"]);

	it("classifies OAuth challenge updates and MCP tool calls", () => {
		expect(classifyPulse("mcp_challenges:updated", {}, names)).toBe("oauth");
		expect(
			classifyPulse(
				"message:created",
				{ role: "tool_call", content: JSON.stringify([{ type: "tool_use", name: "github" }]) },
				names,
			),
		).toBe("mcp-call");
		expect(
			classifyPulse("message:created", { role: "tool_call", tool_name: "github" }, names),
		).toBe("mcp-call");
	});

	it("ignores non-MCP tool calls, other roles, and malformed payloads", () => {
		expect(
			classifyPulse(
				"message:created",
				{ role: "tool_call", content: '[{"name":"memory"}]' },
				names,
			),
		).toBeNull();
		expect(
			classifyPulse("message:created", { role: "assistant", tool_name: "github" }, names),
		).toBeNull();
		expect(
			classifyPulse("message:created", { role: "tool_call", content: "not json" }, names),
		).toBeNull();
		expect(classifyPulse("message:created", null, names)).toBeNull();
		expect(classifyPulse("task:updated", {}, names)).toBeNull();
	});

	it("counts credentials whose refresh timestamp advanced between polls", () => {
		const prev = [
			{ id: "a", last_refreshed_at: "2026-12-08T00:00:00Z" },
			{ id: "b", last_refreshed_at: null },
			{ id: "c", last_refreshed_at: "2026-12-08T00:00:00Z" },
		];
		const next = [
			{ id: "a", last_refreshed_at: "2026-12-08T01:00:00Z" },
			{ id: "b", last_refreshed_at: "2026-12-08T01:00:00Z" },
			{ id: "c", last_refreshed_at: "2026-12-08T00:00:00Z" },
			{ id: "new", last_refreshed_at: "2026-12-08T01:00:00Z" },
		];
		expect(countRefreshes(prev, next)).toBe(2);
		expect(countRefreshes(null, next)).toBe(0);
		expect(countRefreshes(prev, null)).toBe(0);
	});
});
