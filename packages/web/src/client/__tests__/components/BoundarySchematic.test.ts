import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { installDom } from "../harness/dom";

// Boundary & Vault schematic (#502): live aggregation into zone counts,
// empty/partial rendering, and selection wiring from a zone or landmark click
// to the routed management panel underneath.

const dom = installDom();
afterAll(() => dom.teardown());
const unmounts: Array<() => void> = [];
afterEach(() => {
	for (const u of unmounts.splice(0)) u();
	window.location.hash = "";
});

function routeEmptyChildren() {
	dom.route("GET", /\/api\/status\/models/, () => ({ models: [], default: "" }));
	dom.route("GET", "/api/mcp/remote", () => ({ servers: [] }));
	dom.route("GET", "/api/mcp-challenges/by-server", () => ({
		servers: {},
		loopback: false,
		canResolve: false,
	}));
}

function routeLive() {
	dom.route("GET", "/api/mcp/servers", () => ({
		servers: [
			{
				name: "github",
				source: "cluster",
				hosts: [],
				divergence: [],
				tools: Array.from({ length: 30 }, (_, i) => ({ name: `t${i}`, annotations: {} })),
			},
			{ name: "docs", source: "local", hosts: [], divergence: [], tools: [] },
		],
	}));
	dom.route("GET", "/api/connectors/bindings", () => ({
		bindings: [
			{ id: "1", server_name: "discord", event_name: "message.received" },
			{ id: "2", server_name: "discord", event_name: "reaction.added" },
		],
	}));
	dom.route("GET", "/api/credentials", () => ({
		credentials: [
			{
				id: "c1",
				kind: "oauth_bundle",
				status: "active",
				refresh_owner: "s1",
				scope_type: "mcp_server",
				scope_id: "github",
				key_id: "vk_00000000000000000000000000000001",
				generation: 1,
				updated_by: "s1",
				expires_at: null,
				last_refreshed_at: null,
				last_error: null,
				created_at: "2026-12-08T00:00:00Z",
				modified_at: "2026-12-08T00:00:00Z",
			},
		],
		vault_ready: true,
		active_key_id: "vk_00000000000000000000000000000001",
	}));
	dom.route("GET", "/api/status/network", () => ({
		hosts: [
			{ site_id: "s1", host_name: "hub", online_at: "2026-12-08T00:00:00Z" },
			{ site_id: "s2", host_name: "laptop", online_at: null },
		],
		hub: null,
		syncState: [],
		localSiteId: "s1",
		clientSessions: [
			{ connection_id: "conn-1", site_id: "s1" },
			{ connection_id: "conn-2", site_id: "s2" },
		],
	}));
}

async function mountShell(section: string) {
	const Shell = (await import("../../views/InterchangesShell.svelte")).default;
	const handle = await dom.mount(Shell, { section });
	unmounts.push(handle.unmount);
	await dom.settle();
	return handle;
}

function countOf(target: HTMLElement, id: string): string | null | undefined {
	return target.querySelector(`[data-landmark="${id}"] .lm-count`)?.textContent;
}

describe("BoundarySchematic in InterchangesShell", () => {
	// Warm the shell import so the first case does not pay the cold compile under the 5s timeout.
	beforeAll(async () => {
		await import("../../views/InterchangesShell.svelte");
	}, 60000);
	beforeEach(() => routeEmptyChildren());

	it("renders three zones with aggregated live counts, never one node per tool", async () => {
		routeLive();
		const { target } = await mountShell("mcp");
		const zones = Array.from(target.querySelectorAll("[data-zone]")).map((z) =>
			z.getAttribute("data-zone"),
		);
		expect(zones).toEqual(["gateways", "vault", "execution"]);
		const landmarks = target.querySelectorAll("[data-landmark]");
		expect(landmarks.length).toBeGreaterThanOrEqual(6);
		expect(landmarks.length).toBeLessThanOrEqual(12);
		expect(countOf(target, "platform-connectors")).toBe("1");
		expect(countOf(target, "remote-mcp")).toBe("1");
		expect(target.querySelector('[data-landmark="remote-mcp"] .lm-detail')?.textContent).toBe(
			"30 tools",
		);
		expect(countOf(target, "credential-store")).toBe("1");
		expect(countOf(target, "boundless-sandboxes")).toBe("2");
		expect(
			target.querySelector('[data-landmark="boundless-sandboxes"] .lm-detail')?.textContent,
		).toBe("across 2 hosts");
		expect(countOf(target, "bms-jails")).toBe("2");
		expect(target.querySelectorAll(".conduit").length).toBe(3);
	});

	it("renders unknown counts for sources that failed while others still load", async () => {
		routeLive();
		dom.route("GET", "/api/credentials", () => new Response("nope", { status: 503 }));
		const { target } = await mountShell("mcp");
		expect(countOf(target, "credential-store")).toBe("—");
		expect(countOf(target, "vault-key")).toBe("—");
		expect(countOf(target, "platform-connectors")).toBe("1");
	});

	it("renders idle zeros on an empty cluster", async () => {
		dom.route("GET", "/api/mcp/servers", () => ({ servers: [] }));
		dom.route("GET", "/api/connectors/bindings", () => ({ bindings: [] }));
		dom.route("GET", "/api/credentials", () => ({
			credentials: [],
			vault_ready: true,
			active_key_id: null,
		}));
		dom.route("GET", "/api/status/network", () => ({
			hosts: [],
			hub: null,
			syncState: [],
			localSiteId: "x",
		}));
		const { target } = await mountShell("mcp");
		expect(countOf(target, "platform-connectors")).toBe("0");
		expect(target.querySelector('[data-landmark="platform-connectors"]')?.classList).toContain(
			"status-idle",
		);
		expect(target.querySelector('[data-landmark="vault-key"]')?.classList).toContain("status-warn");
	});

	it("marks the zone backing the active section", async () => {
		routeLive();
		const { target } = await mountShell("credentials");
		const active = Array.from(target.querySelectorAll("[data-zone].active")).map((z) =>
			z.getAttribute("data-zone"),
		);
		expect(active).toEqual(["vault"]);
	});

	it("switches the routed panel when a zone or landmark is clicked or keyed", async () => {
		routeLive();
		const { target } = await mountShell("mcp");
		(target.querySelector('[data-landmark="platform-connectors"]') as SVGElement).dispatchEvent(
			new window.MouseEvent("click", { bubbles: true }),
		);
		await dom.settle();
		expect(window.location.hash).toBe("#/interchanges/connectors");

		(target.querySelector('[data-zone="vault"]') as SVGElement).dispatchEvent(
			new window.MouseEvent("click", { bubbles: true }),
		);
		await dom.settle();
		expect(window.location.hash).toBe("#/interchanges/credentials");

		(target.querySelector('[data-landmark="remote-mcp"]') as SVGElement).dispatchEvent(
			new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
		);
		await dom.settle();
		expect(window.location.hash).toBe("#/interchanges");

		// SubNavStrip routes through the same sections.
		const subLinks = Array.from(target.querySelectorAll(".sub-link"));
		expect(subLinks.map((a) => a.getAttribute("href"))).toEqual([
			"#/interchanges",
			"#/interchanges/connectors",
			"#/interchanges/credentials",
		]);
	});

	it("highlights only the MCP landmarks when MCP is active, never Execution Zones", async () => {
		routeLive();
		const { target } = await mountShell("mcp");
		expect(target.querySelectorAll("[data-zone].active").length).toBe(0);
		const activeLandmarks = Array.from(target.querySelectorAll("[data-landmark].active")).map((l) =>
			l.getAttribute("data-landmark"),
		);
		expect(activeLandmarks).toEqual(["remote-mcp", "local-mcp"]);
		const execution = target.querySelector('[data-zone="execution"]');
		expect(execution?.classList.contains("informational")).toBe(true);
		expect(execution?.classList.contains("active")).toBe(false);
		for (const id of ["boundless-sandboxes", "bms-jails", "bms-mcp"]) {
			expect(target.querySelector(`[data-landmark="${id}"]`)?.classList.contains("active")).toBe(
				false,
			);
		}
	});

	it("marks only the connectors landmark when connectors is active", async () => {
		routeLive();
		const { target } = await mountShell("connectors");
		expect(target.querySelectorAll("[data-zone].active").length).toBe(0);
		expect(
			Array.from(target.querySelectorAll("[data-landmark].active")).map((l) =>
				l.getAttribute("data-landmark"),
			),
		).toEqual(["platform-connectors"]);
		const activeTab = target.querySelector(".sub-link.active");
		expect(activeTab?.querySelector(".sub-label")?.textContent).toBe("Platform connectors");
	});

	it("renders skeleton placeholders and pending vault pill while loading, then settles", async () => {
		let release: (() => void) | null = null;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		routeLive();
		dom.route("GET", "/api/credentials", async () => {
			await gate;
			return {
				credentials: [],
				vault_ready: true,
				active_key_id: "vk_00000000000000000000000000000001",
			};
		});
		const Shell = (await import("../../views/InterchangesShell.svelte")).default;
		const handle = await dom.mount(Shell, { section: "mcp" });
		unmounts.push(handle.unmount);

		const section = handle.target.querySelector("section.boundary");
		expect(section?.getAttribute("aria-busy")).toBe("true");
		expect(handle.target.querySelector(".vault-pill")?.textContent?.trim()).toBe("Checking vault…");
		expect(handle.target.querySelectorAll(".lm-skeleton").length).toBeGreaterThan(0);

		release?.();
		await dom.settle();
		expect(section?.getAttribute("aria-busy")).toBe("false");
		expect(handle.target.querySelector(".vault-pill")?.textContent?.trim()).toBe(
			"XChaCha20-Poly1305",
		);
		expect(handle.target.querySelectorAll(".lm-skeleton").length).toBe(0);
	});

	it("renders the schematic header bar, vault cipher pill, and conduit labels", async () => {
		routeLive();
		const { target } = await mountShell("mcp");
		expect(target.querySelector(".schematic-bar .vault-pill")?.textContent?.trim()).toBe(
			"XChaCha20-Poly1305",
		);
		const labels = Array.from(target.querySelectorAll(".conduit-label")).map((el) =>
			el.textContent?.trim(),
		);
		expect(labels).toEqual(["AUTH / TOKENS", "SCOPED INJECT", "DIRECT MCP TOOL CALLS"]);
	});
	it("exposes navigable zones and landmarks as buttons and Execution Zones as read-only", async () => {
		routeLive();
		const { target } = await mountShell("mcp");
		for (const el of target.querySelectorAll("[data-zone], [data-landmark]")) {
			expect(el.getAttribute("aria-label")).toBeTruthy();
			const informational = el.classList.contains("informational");
			expect(el.getAttribute("role")).toBe(
				informational ? (el.hasAttribute("data-zone") ? "group" : "img") : "button",
			);
			expect(el.getAttribute("tabindex")).toBe(informational ? null : "0");
		}
		// Clicking a read-only landmark does not navigate.
		window.location.hash = "#/interchanges/connectors";
		(target.querySelector('[data-landmark="bms-jails"]') as SVGElement).dispatchEvent(
			new window.MouseEvent("click", { bubbles: true }),
		);
		await dom.settle();
		expect(window.location.hash).toBe("#/interchanges/connectors");
	});
});
