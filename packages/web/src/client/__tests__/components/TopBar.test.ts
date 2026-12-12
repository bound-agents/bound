import { afterAll, describe, expect, it } from "bun:test";
import { installDom } from "../harness/dom";

// TopBar loads the advisory count on mount, polls it, renders a nav with an
// active-tab highlight keyed off the current hash, and shows a live clock.
// The harness fakes GET /api/advisories/count (the only request it makes).
// Hash-dependent assertions set window.location.hash before mounting rather
// than re-installing jsdom per test (the harness is one-per-file).

const dom = installDom({ url: "http://localhost/#/" });
afterAll(() => dom.teardown());

describe("TopBar", () => {
	async function mountTopBar(hash: string, red: number, yellow = 0) {
		dom.window.location.hash = hash;
		dom.route("GET", "/api/advisories/count", () => ({ red, yellow }));
		const TopBar = (await import("../../components/TopBar.svelte")).default;
		const mounted = await dom.mount(TopBar, {});
		await dom.settle();
		return mounted;
	}

	it("loads the advisory count and renders it as a badge on the Advisories tab", async () => {
		const { target } = await mountTopBar("#/", 4);
		expect(dom.requests.some((r) => r.path === "/api/advisories/count")).toBe(true);
		// The count badge only appears when > 0.
		const badge = target.querySelector(".count-red .count-inner");
		expect(badge?.textContent).toBe("4");
		expect(target.querySelector(".count-yellow")).toBeNull();
	});

	it("renders red and yellow badges side by side", async () => {
		const { target } = await mountTopBar("#/", 2, 5);
		expect(target.querySelector(".count-red .count-inner")?.textContent).toBe("2");
		expect(target.querySelector(".count-yellow .count-inner")?.textContent).toBe("5");
	});

	it("hides the red badge when only friction is untriaged", async () => {
		const { target } = await mountTopBar("#/", 0, 3);
		expect(target.querySelector(".count-red")).toBeNull();
		expect(target.querySelector(".count-yellow .count-inner")?.textContent).toBe("3");
	});

	it("omits the advisory badge when the count is zero", async () => {
		const { target } = await mountTopBar("#/", 0);
		expect(target.querySelector(".count")).toBeNull();
	});

	it("renders exactly the seven consolidated tabs in route order", async () => {
		const { target } = await mountTopBar("#/", 0);
		const links = Array.from(target.querySelectorAll("a.nav-btn"));
		expect(links.map((a) => a.getAttribute("href"))).toEqual([
			"#/",
			"#/timetable",
			"#/network",
			"#/interchanges",
			"#/advisories",
			"#/operations",
			"#/depot",
		]);
		expect(links.map((a) => a.querySelector(".route")?.textContent)).toEqual([
			"01",
			"02",
			"03",
			"04",
			"05",
			"06",
			"07",
		]);
		expect(links.map((a) => a.querySelector(".label")?.textContent)).toEqual([
			"System Map",
			"Timetable",
			"Network",
			"Interchanges",
			"Advisories",
			"Operations",
			"Depot",
		]);
	});

	it("marks the home tab active at the root hash", async () => {
		const { target } = await mountTopBar("#/", 0);
		const links = Array.from(target.querySelectorAll("a.nav-btn"));
		const home = links.find((a) => a.getAttribute("href") === "#/");
		expect(home?.classList.contains("active")).toBe(true);
		// A non-root tab is not active.
		const ops = links.find((a) => a.getAttribute("href") === "#/operations");
		expect(ops?.classList.contains("active")).toBe(false);
	});

	it("keeps System Map active while a line is open", async () => {
		const { target } = await mountTopBar("#/line/abc?from=/timetable", 0);
		const active = Array.from(target.querySelectorAll("a.nav-btn.active"));
		expect(active.map((a) => a.getAttribute("href"))).toEqual(["#/"]);
	});

	it("marks a sub-section route active on its parent tab", async () => {
		const { target } = await mountTopBar("#/depot/skills", 0);
		const active = Array.from(target.querySelectorAll("a.nav-btn.active"));
		expect(active.map((a) => a.getAttribute("href"))).toEqual(["#/depot"]);
	});

	it("marks a nested route active via prefix match", async () => {
		const { target } = await mountTopBar("#/network/detail", 0);
		const links = Array.from(target.querySelectorAll("a.nav-btn"));
		const network = links.find((a) => a.getAttribute("href") === "#/network");
		expect(network?.classList.contains("active")).toBe(true);
		const home = links.find((a) => a.getAttribute("href") === "#/");
		expect(home?.classList.contains("active")).toBe(false);
	});

	it("updates the active tab when the hash changes", async () => {
		const { target } = await mountTopBar("#/", 0);
		await dom.navigate("#/timetable");
		const links = Array.from(target.querySelectorAll("a.nav-btn"));
		const timetable = links.find((a) => a.getAttribute("href") === "#/timetable");
		expect(timetable?.classList.contains("active")).toBe(true);
		const home = links.find((a) => a.getAttribute("href") === "#/");
		expect(home?.classList.contains("active")).toBe(false);
	});

	it("renders a clock with a timezone kicker", async () => {
		const { target } = await mountTopBar("#/", 0);
		const clockTime = target.querySelector(".clock-time");
		// tick() runs on mount, so the clock is HH:MM:SS.
		expect(clockTime?.textContent).toMatch(/^\d{2}:\d{2}:\d{2}$/);
		expect(target.querySelector(".clock-kicker")?.textContent).toContain("Local time");
	});

	it("swallows a failed advisory-count fetch without throwing", async () => {
		dom.window.location.hash = "#/";
		// 500 response → fetchJson throws → the component's catch ignores it.
		dom.route("GET", "/api/advisories/count", () => new Response("boom", { status: 500 }));
		const TopBar = (await import("../../components/TopBar.svelte")).default;
		const { target } = await dom.mount(TopBar, {});
		await dom.settle();
		// Count stays 0, so no badge, and the component still rendered.
		expect(target.querySelector(".count")).toBeNull();
		expect(target.textContent).toContain("BOUND");
	});

	it("excludes skipped hosts from the rollout progress denominator", async () => {
		dom.window.location.hash = "#/";
		dom.route("GET", "/api/advisories/count", () => ({ red: 0, yellow: 0 }));
		dom.route("GET", "/api/rollout", () => ({
			target: { version: "0.0.299", hub_only: false, set_at: "2026-12-11T00:00:00.000Z" },
			halt: null,
			hosts: [
				{
					site_id: "s1",
					host_name: "dev-spoke",
					version: "dev",
					online_at: null,
					is_hub: false,
					state: "skipped",
				},
				{
					site_id: "s2",
					host_name: "spoke",
					version: "0.0.299",
					online_at: null,
					is_hub: false,
					state: "upgraded",
				},
				{
					site_id: "h1",
					host_name: "hub",
					version: "0.0.298",
					online_at: null,
					is_hub: true,
					state: "upgrading",
				},
			],
		}));
		const TopBar = (await import("../../components/TopBar.svelte")).default;
		const { target } = await dom.mount(TopBar, {});
		await dom.settle();
		expect(target.querySelector(".rollout")?.textContent?.trim()).toBe("Rollout 0.0.299 · 1/2");
	});

	it("hides the rollout badge once every participating host has upgraded", async () => {
		dom.window.location.hash = "#/";
		dom.route("GET", "/api/advisories/count", () => ({ red: 0, yellow: 0 }));
		dom.route("GET", "/api/rollout", () => ({
			target: { version: "0.0.301", hub_only: true, set_at: "2026-12-11T00:00:00.000Z" },
			halt: null,
			hosts: [
				{
					site_id: "s1",
					host_name: "dev-spoke",
					version: "dev",
					online_at: null,
					is_hub: false,
					state: "skipped",
				},
				{
					site_id: "h1",
					host_name: "hub",
					version: "0.0.301",
					online_at: null,
					is_hub: true,
					state: "upgraded",
				},
			],
		}));
		const TopBar = (await import("../../components/TopBar.svelte")).default;
		const { target } = await dom.mount(TopBar, {});
		await dom.settle();
		expect(target.querySelector(".rollout")).toBeNull();
	});
});
