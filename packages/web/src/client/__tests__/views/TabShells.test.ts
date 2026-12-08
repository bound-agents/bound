import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { installDom } from "../harness/dom";

// The four consolidated tabs that group several panels (Timetable, Network,
// Interchanges, Depot) each render a SubNavStrip plus exactly one child view
// per `section` prop. These tests assert the strip links (label, href,
// active/aria-current marking) and that the content pane switches to the right
// child. Child views fetch on mount, so every endpoint they call is routed to
// empty data; assertions key on each child's distinct chrome.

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

	it("Timetable strip lists tasks, event drivers, and the pre-checks slot", async () => {
		const { target } = await mountShell("TimetableShell", "tasks");
		expect(stripLabels(target)).toEqual(["Tasks", "Webhooks", "RSS feeds", "Pre-checks"]);
		expect(stripHrefs(target)).toEqual([
			"#/timetable",
			"#/timetable/webhooks",
			"#/timetable/rss",
			"#/timetable/prechecks",
		]);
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

	it("Interchanges strip covers MCP, platform connectors, and the credential vault", async () => {
		const { target } = await mountShell("InterchangesShell", "mcp");
		expect(stripLabels(target)).toEqual(["MCP Servers", "Platform connectors", "Credential vault"]);
		expect(stripHrefs(target)).toEqual([
			"#/interchanges",
			"#/interchanges/connectors",
			"#/interchanges/credentials",
		]);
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
