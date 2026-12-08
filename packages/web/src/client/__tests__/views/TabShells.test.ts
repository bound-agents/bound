import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { installDom } from "../harness/dom";

// The four consolidated tabs that group several panels each render one
// navigator plus exactly one embedded child view per `section` prop. Network
// and Depot use a SubNavStrip; Timetable and Interchanges use their schematic
// (SignalFlow / BoundarySchematic) as the only navigator. Embedded children
// render a compact panel toolbar, never a Nº kicker or page-size h1. Child
// views fetch on mount, so every endpoint they call is routed to empty data.

const dom = installDom();
afterAll(() => dom.teardown());
const unmounts: Array<() => void> = [];
afterEach(() => {
	for (const u of unmounts.splice(0)) u();
});

function routeChildEndpoints() {
	dom.route("GET", /\/api\/tasks/, () => []);
	dom.route("GET", "/api/skills", () => []);
	dom.route("GET", "/api/webhooks", () => []);
	dom.route("GET", "/api/webhooks/unauthenticated-switch", () => ({ enabled: false }));
	dom.route("GET", "/api/rss-feeds", () => []);
	dom.route("GET", "/api/checks", () => []);
	dom.route("GET", "/api/connectors/bindings", () => ({ bindings: [] }));
	dom.route("GET", /\/api\/status\/models/, () => ({ models: [], default: "" }));
	dom.route("GET", "/api/status/network", () => ({
		hosts: [],
		hub: null,
		syncState: [],
		localSiteId: "local",
	}));
	dom.route("GET", "/api/mcp/servers", () => ({ servers: [] }));
	dom.route("GET", "/api/mcp-challenges/by-server", () => ({
		servers: {},
		loopback: false,
		canResolve: false,
	}));
	dom.route("GET", "/api/credentials", () => ({
		credentials: [],
		vault_ready: true,
		active_key_id: "vk_00000000000000000000000000000001",
	}));
	dom.route("GET", "/api/persona", () => ({ persona: "", modified_at: null, max_bytes: 65536 }));
	dom.route("GET", /\/api\/files/, () => []);
}

async function mountShell(name: string, section: string) {
	const Shell = (await import(`../../views/${name}.svelte`)).default;
	const handle = await dom.mount(Shell, { section });
	unmounts.push(handle.unmount);
	await dom.settle();
	return handle;
}

function stripLabels(target: HTMLElement): (string | null)[] {
	return Array.from(target.querySelectorAll(".sub-label")).map((n) => n.textContent);
}

function stripHrefs(target: HTMLElement): (string | null)[] {
	return Array.from(target.querySelectorAll(".sub-link")).map((a) => a.getAttribute("href"));
}

describe("consolidated tab shells", () => {
	beforeEach(() => {
		routeChildEndpoints();
	});

	it("Timetable uses SignalFlow as its only navigator, one click per subview", async () => {
		const { target } = await mountShell("TimetableShell", "tasks");
		expect(target.querySelector(".sub-nav")).toBeNull();
		expect(target.querySelector('[data-node="cron"]')?.classList.contains("current")).toBe(true);
		const expected: Record<string, string> = {
			cron: "#/timetable",
			webhooks: "#/timetable/webhooks",
			rss: "#/timetable/rss",
			prechecks: "#/timetable/prechecks",
		};
		for (const [node, hash] of Object.entries(expected)) {
			await dom.fire(target.querySelector(`[data-node="${node}"]`) as Element, "click");
			expect(window.location.hash).toBe(hash);
		}
		window.location.hash = "";
	});

	it("Timetable switches between webhooks, RSS, and the pre-checks placeholder", async () => {
		let { target } = await mountShell("TimetableShell", "webhooks");
		expect(target.textContent?.toLowerCase()).toContain("webhook");
		({ target } = await mountShell("TimetableShell", "rss"));
		expect(target.textContent?.toLowerCase()).toContain("rss");
		({ target } = await mountShell("TimetableShell", "prechecks"));
		expect(target.textContent).toContain("No pre-checks configured yet.");
		// The signal-flow schematic marks the pre-checks node current.
		expect(target.querySelector('[data-node="prechecks"]')?.classList.contains("current")).toBe(
			true,
		);
	});

	it("Network strip pairs topology with model routing", async () => {
		const { target } = await mountShell("NetworkShell", "models");
		expect(stripLabels(target)).toEqual(["Topology", "Model routing"]);
		expect(stripHrefs(target)).toEqual(["#/network", "#/network/models"]);
		const active = target.querySelector(".sub-link.active");
		expect(active?.querySelector(".sub-label")?.textContent).toBe("Model routing");
	});

	it("Interchanges uses the boundary schematic as its only navigator", async () => {
		const { target } = await mountShell("InterchangesShell", "mcp");
		expect(target.querySelector(".sub-nav")).toBeNull();
		const tabs = Array.from(target.querySelectorAll(".boundary-tab"));
		expect(tabs.map((t) => t.querySelector(".tab-label")?.textContent)).toEqual([
			"MCP Servers",
			"Platform connectors",
			"Credential vault",
		]);
		expect(tabs.map((t) => t.getAttribute("href"))).toEqual([
			"#/interchanges",
			"#/interchanges/connectors",
			"#/interchanges/credentials",
		]);
		expect(
			target.querySelector('.boundary-tab[aria-current="page"]')?.getAttribute("data-tab"),
		).toBe("mcp");
		expect(target.textContent?.toLowerCase()).toContain("mcp");
	});

	it("Interchanges switches to connectors and credentials", async () => {
		let { target } = await mountShell("InterchangesShell", "connectors");
		expect(target.textContent?.toLowerCase()).toContain("connector");
		({ target } = await mountShell("InterchangesShell", "credentials"));
		expect(target.textContent?.toLowerCase()).toContain("credential");
	});

	it("Depot strip lists persona, skills, memory, and files", async () => {
		const { target } = await mountShell("DepotShell", "persona");
		expect(stripLabels(target)).toEqual(["Persona", "Skills", "Memory", "Files"]);
		expect(stripHrefs(target)).toEqual([
			"#/depot",
			"#/depot/skills",
			"#/depot/memory",
			"#/depot/files",
		]);
	});

	it("embedded children render a compact toolbar with no Nº kicker or h1", async () => {
		const cases: Array<[string, string]> = [
			["TimetableShell", "tasks"],
			["TimetableShell", "webhooks"],
			["TimetableShell", "rss"],
			["TimetableShell", "prechecks"],
			["InterchangesShell", "mcp"],
			["InterchangesShell", "connectors"],
			["InterchangesShell", "credentials"],
			["NetworkShell", "topology"],
			["NetworkShell", "models"],
			["DepotShell", "persona"],
			["DepotShell", "skills"],
			["DepotShell", "memory"],
			["DepotShell", "files"],
		];
		for (const [shell, section] of cases) {
			const { target, unmount } = await mountShell(shell, section);
			const label = `${shell}/${section}`;
			expect([label, target.querySelectorAll("h1").length]).toEqual([label, 0]);
			expect([label, target.textContent?.includes("Nº")]).toEqual([label, false]);
			expect([label, target.querySelector(".section-header.toolbar") !== null]).toEqual([
				label,
				true,
			]);
			unmount();
		}
	});

	it("does not repeat list counts in a second list header", async () => {
		for (const [shell, section] of [
			["TimetableShell", "webhooks"],
			["TimetableShell", "rss"],
			["TimetableShell", "prechecks"],
			["InterchangesShell", "connectors"],
		]) {
			const { target, unmount } = await mountShell(shell, section);
			expect(target.querySelector(".list-header")).toBeNull();
			unmount();
		}
	});

	it("marks exactly one strip link active with aria-current", async () => {
		const { target } = await mountShell("DepotShell", "skills");
		const active = target.querySelector(".sub-link.active") as HTMLAnchorElement;
		expect(active.querySelector(".sub-label")?.textContent).toBe("Skills");
		expect(active.getAttribute("aria-current")).toBe("page");
		expect(target.querySelectorAll(".sub-link.active").length).toBe(1);
		expect(target.querySelectorAll('.sub-link[aria-current="page"]').length).toBe(1);
		expect(target.textContent?.toLowerCase()).toContain("skill");
	});
});
