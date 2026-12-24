import { afterAll, afterEach, describe, expect, it, mock } from "bun:test";
import type { ComponentProps } from "svelte";
import type AppComponent from "../App.svelte";
import { __resetMcpAppsForTests } from "../lib/mcp-apps-bootstrap";
import { installDom } from "./harness/dom";

// App is the hash-router shell: it mounts TopBar, resolves the current hash to
// a view, redirects two legacy hashes, derives a `data-screen-label` from the
// route, and swaps the mounted view on `hashchange`. Each view fetches on
// mount, so the harness fakes every endpoint the reachable views touch; the
// assertions key off `data-screen-label` (set by App.screenLabel) plus a
// view-specific DOM marker so we prove the *right* child mounted, not just that
// something rendered. One shared harness window for the file (svelte caches the
// first window process-wide); teardown restores globals so later files are clean.

const dom = installDom({ url: "http://localhost/#/" });
afterAll(() => dom.teardown());

afterEach(() => {
	// App.svelte's onMount fires `void initMcpApps()`, which latches the
	// module-level `started` flag process-wide; a LATER file's bootstrap test
	// expects to be the first caller, so clear the latch here.
	__resetMcpAppsForTests();
});

// Fakes for every endpoint a reachable view hits on mount. Returning minimal
// but shape-valid payloads keeps each view from throwing during its onMount
// fetch (an unhandled rejection there would leak into later files).
function installRoutes() {
	// SystemMap: thread directory page.
	// listThreadsPage reads res.json() as a bare ThreadListEntry[]; the total
	// comes from the X-Total-Count header (absent here → falls back to length).
	// Match the exact directory path only, not /api/threads/<id>[/status|/messages]:
	// installRoutes() runs inside mountApp AFTER a test's per-route /line fakes, and
	// a broad /\/api\/threads/ would shadow them (later registration wins).
	dom.route("GET", "/api/threads", () => []);
	// SystemMap: memory graph & meta.
	dom.route("GET", "/api/memory/graph", () => ({ nodes: [], edges: [] }));
	dom.route("GET", "/api/memory/meta", () => ({
		tiers: ["pinned", "summary", "default", "detail"],
		relations: [],
		agents: [],
		pinned: { count: 0, count_cap: 10, size_cap: 2000 },
	}));
	// TopBar: advisory count badge poll.
	dom.route("GET", "/api/advisories/count", () => ({ count: 0 }));
	// AdvisoryView: listAdvisories returns a bare array; getNetwork hits
	// /api/status/network and NetworkStatus iterates .hosts and .syncState.
	dom.route("GET", /\/api\/advisories/, () => []);
	dom.route("GET", "/api/status/network", () => ({
		hosts: [],
		hub: null,
		syncState: [],
		localSiteId: "local",
	}));
	dom.route("GET", /\/api\/status\/models/, () => ({ models: [], default: "" }));
	// FilesView: listFiles returns a bare array.
	dom.route("GET", /\/api\/files/, () => []);
	// Timetable: listTasks returns a bare array.
	dom.route("GET", /\/api\/tasks/, () => []);
	// PersonaView: reads data.max_bytes off the payload.
	dom.route("GET", "/api/persona", () => ({
		persona: "",
		modified_at: null,
		max_bytes: 65536,
	}));
	// LineView mounts McpChallengeCard, which fetches /api/mcp-challenges and
	// reads data.challenges.length.
	dom.route("GET", "/api/mcp-challenges", () => ({
		challenges: [],
		loopback: false,
		canResolve: false,
	}));
	// WebhookView: listWebhooks returns a bare array; the kill-switch read
	// returns { allow_unauthenticated }.
	dom.route("GET", "/api/webhooks/unauthenticated-switch", () => ({
		allow_unauthenticated: false,
	}));
	dom.route("GET", /\/api\/webhooks/, () => []);
	// RSS, connectors, skills, mcp sub-views under Connections.
	// listRssFeeds hits /api/rss-feeds and returns a bare array.
	dom.route("GET", /\/api\/rss-feeds/, () => []);
	// ChecksView + SignalFlow: listChecks returns a bare array.
	dom.route("GET", /\/api\/checks/, () => []);
	// listConnectorBindings reads response.bindings; the view also calls
	// listModels (/api/status/models, faked above).
	dom.route("GET", /\/api\/connectors/, () => ({ bindings: [] }));
	// listSkills returns a bare array.
	dom.route("GET", /\/api\/skills/, () => []);
	// McpServersView reads body.servers.
	dom.route("GET", /\/api\/mcp\/servers/, () => ({ servers: [] }));
	// MCP apps bootstrap (fired from onMount via initMcpApps).
	dom.route("GET", "/api/mcp-apps", () => ({ servers: [] }));
	// MetricsView reads nested `.totals` off the metrics payload; a bare {} makes
	// it throw during the mount flush. Supply a shape-valid zeroed response.
	dom.route("GET", /\/api\/metrics/, () => ({
		tokens: {
			byModel: [],
			costByModelTimeline: [],
			byProvider: [],
			totals: {
				tokens_in: 0,
				tokens_out: 0,
				cache_read: 0,
				cache_write: 0,
				cost_usd: 0,
				turn_count: 0,
				error_count: 0,
			},
		},
		relay: {
			byHost: [],
			recentCycles: [],
			totals: { total_cycles: 0, success_rate: 0, avg_latency_ms: 0, expired_count: 0 },
		},
		context: {
			totals: {
				last_cache_hit_rate: 0,
				budget_pressure_count: 0,
				avg_truncated_messages: 0,
				total_turns_with_debug: 0,
			},
			timeline: [],
		},
	}));
}

// Each test mounts a fresh App. The previous App must be unmounted first: it
// keeps a `hashchange` listener on the shared window, so leaving it live would
// let a later test's navigate() re-render a stale container and bleed its route
// label into the assertion.
let active: { unmount: () => void } | null = null;

async function mountApp(hash: string, props: ComponentProps<typeof AppComponent> = {}) {
	if (active) {
		active.unmount();
		active = null;
	}
	dom.window.location.hash = hash;
	installRoutes();
	const App = (await import("../App.svelte")).default;
	const mounted = await dom.mount(App, props);
	active = mounted;
	return mounted;
}

function label(target: HTMLElement): string | null {
	return target.querySelector(".container")?.getAttribute("data-screen-label") ?? null;
}

// The screen label updates before the lazy route module resolves. Wait for the
// child to mount before reading its DOM; the harness only settles queued work.
const VIEW_POLL_TIMEOUT_MS = 4000;

async function waitForView(target: HTMLElement, selector: string, hash: string) {
	await expect
		.poll(() => target.querySelector(selector), {
			timeout: VIEW_POLL_TIMEOUT_MS,
			message: `Waiting for ${selector} at ${hash}`,
		})
		.not.toBeNull();
}

async function clickViewErrorAction(target: HTMLElement, action: string) {
	const button = [...target.querySelectorAll('main [role="alert"] button')].find(
		(btn) => btn.textContent === action,
	);
	if (!button) throw new Error(`Missing view error action: ${action}`);
	await dom.fire(button, "click");
}

describe("App hash router", () => {
	it("renders the System Map at the root hash", async () => {
		const { target } = await mountApp("#/");
		expect(label(target)).toBe("01 System Map");
		// SystemMap's distinctive directory header.
		expect(target.textContent).toContain("Directory");
		expect(target.textContent).toContain("Active Lines");
		// TopBar is always mounted in the shell.
		expect(target.querySelector("header.top-bar")).not.toBeNull();
		// First mount in the process pays svelte's one-time runtime init on top of
		// SystemMap's own mount, which exceeds the 5s default once.
	}, 20000);

	it("treats an empty hash as the root route", async () => {
		const { target } = await mountApp("");
		expect(label(target)).toBe("01 System Map");
		expect(target.textContent).toContain("Directory");
	});

	it("routes /line/<id> to the Line view keyed by thread id", async () => {
		// LineView fetches the thread, its status, and messages on mount.
		// getThreadStatus runs the payload through threadStatusSchema (zod), which
		// requires all five fields; a bare { active } throws and strands `thread`.
		dom.route("GET", /\/api\/threads\/[^/]+\/status$/, () => ({
			active: false,
			state: null,
			detail: null,
			tokens: 0,
			model: null,
		}));
		// listMessages reads res.json() as a bare Message[]; reconcileYardExecutions
		// and the user/assistant filters iterate it directly.
		dom.route("GET", /\/api\/threads\/[^/]+\/messages/, () => []);
		dom.route("GET", /\/api\/threads\/[^/]+$/, () => ({
			id: "abc123",
			title: "Line Thread",
			summary: null,
			color: 1,
			last_message_at: new Date().toISOString(),
			created_at: new Date().toISOString(),
		}));
		const priorRequests = dom.requests.length;
		const { target } = await mountApp("#/line/abc123");
		expect(label(target)).toBe("01 System Map · Line");
		// A request for the routed thread proves the lazy LineView mounted.
		await expect
			.poll(() => dom.requests.slice(priorRequests).some((r) => r.path === "/api/threads/abc123"), {
				timeout: VIEW_POLL_TIMEOUT_MS,
				message: "Waiting for a request matching /api/threads/abc123 at #/line/abc123",
			})
			.toBe(true);
	}, 8000);

	it("routes /timetable and its sections to the Timetable tab", async () => {
		for (const hash of [
			"#/timetable",
			"#/timetable/webhooks",
			"#/timetable/rss",
			"#/timetable/prechecks",
		]) {
			const { target } = await mountApp(hash);
			expect(label(target)).toBe("02 Timetable");
			await waitForView(target, 'section[aria-label="Timetable navigator"]', hash);
			expect(target.querySelector('nav[aria-label="Timetable sections"]')).not.toBeNull();
			expect(target.querySelector(".sub-link.active")?.getAttribute("href")).toBe(hash);
		}
	}, 20000);

	it("routes /network and its sections to the Network tab", async () => {
		for (const hash of ["#/network", "#/network/models", "#/network/access"]) {
			const { target } = await mountApp(hash);
			expect(label(target)).toBe("03 Network");
			await waitForView(target, 'nav[aria-label="Network sections"]', hash);
			expect(target.querySelector(".sub-link.active")?.getAttribute("href")).toBe(hash);
		}
	}, 16000);

	it("routes /interchanges and its sections to the Interchanges tab", async () => {
		for (const hash of [
			"#/interchanges",
			"#/interchanges/connectors",
			"#/interchanges/credentials",
		]) {
			const { target } = await mountApp(hash);
			expect(label(target)).toBe("04 Interchanges");
			await waitForView(target, 'nav[aria-label="Interchanges sections"]', hash);
			expect(target.querySelector(".sub-link.active")?.getAttribute("href")).toBe(hash);
		}
	}, 16000);

	it("routes /advisories to the Advisory view", async () => {
		const { target } = await mountApp("#/advisories");
		expect(label(target)).toBe("05 Advisories");
		await expect
			.poll(() => target.querySelector("main")?.textContent, {
				timeout: VIEW_POLL_TIMEOUT_MS,
				message: "Waiting for ‘No open advisories’ in main at #/advisories",
			})
			.toContain("No open advisories");
	}, 8000);

	it("routes /operations to the metrics view", async () => {
		const { target } = await mountApp("#/operations");
		expect(label(target)).toBe("06 Operations");
		await waitForView(target, "main .date-range-bar", "#/operations");
	}, 8000);

	it("routes /depot and its sections to the Depot tab", async () => {
		for (const hash of ["#/depot", "#/depot/skills", "#/depot/memory", "#/depot/files"]) {
			const { target } = await mountApp(hash);
			expect(label(target)).toBe("07 Depot");
			await waitForView(target, 'nav[aria-label="Depot sections"]', hash);
			expect(target.querySelector(".sub-link.active")?.getAttribute("href")).toBe(hash);
		}
	}, 20000);

	it("falls back to the System Map for an unknown hash", async () => {
		const { target } = await mountApp("#/does-not-exist");
		// Unknown routes label as such but still render the SystemMap fallback.
		expect(label(target)).toBe("00 Unknown");
		expect(target.textContent).toContain("Directory");
	});

	// Every pre-#497 hash lands on its new canonical home via location.replace.
	const LEGACY: [string, string, string][] = [
		["/files", "/depot/files", "07 Depot"],
		["/persona", "/depot", "07 Depot"],
		["/memory", "/depot/memory", "07 Depot"],
		["/skills", "/depot/skills", "07 Depot"],
		["/metrics", "/operations", "06 Operations"],
		["/settings/models", "/network/models", "03 Network"],
		["/webhooks", "/timetable/webhooks", "02 Timetable"],
		["/connections", "/interchanges", "04 Interchanges"],
		["/connections/webhooks", "/timetable/webhooks", "02 Timetable"],
		["/connections/rss", "/timetable/rss", "02 Timetable"],
		["/connections/connectors", "/interchanges/connectors", "04 Interchanges"],
		["/connections/mcp", "/interchanges", "04 Interchanges"],
		["/connections/credentials", "/interchanges/credentials", "04 Interchanges"],
		["/connections/skills", "/depot/skills", "07 Depot"],
	];
	for (const [legacy, canonical, screen] of LEGACY) {
		it(`redirects legacy #${legacy} to #${canonical}`, async () => {
			const { target } = await mountApp(`#${legacy}`);
			expect(label(target)).toBe(screen);
			expect(dom.window.location.hash).toBe(`#${canonical}`);
		});
	}

	it("swaps the mounted view when the hash changes after mount", async () => {
		const { target } = await mountApp("#/");
		expect(label(target)).toBe("01 System Map");
		await dom.navigate("#/operations");
		expect(label(target)).toBe("06 Operations");
		await waitForView(target, "main .date-range-bar", "#/operations");
		// A legacy hash navigated after mount is redirected too.
		await dom.navigate("#/persona");
		expect(label(target)).toBe("07 Depot");
		await waitForView(target, 'nav[aria-label="Depot sections"]', "#/depot");
		// And back to the map.
		await dom.navigate("#/");
		expect(label(target)).toBe("01 System Map");
		expect(target.textContent).toContain("Directory");
	}, 12000);

	it("offers Retry after a failed import and keeps the successful view cached", async () => {
		const view = await import("../views/AdvisoryView.svelte");
		const load = mock(async () => {
			if (load.mock.calls.length === 1) throw new Error("Temporary failure");
			return view;
		});
		const { target } = await mountApp("#/advisories", { viewLoaders: { advisories: load } });
		const error = target.querySelector('main [role="alert"]');
		expect(error?.textContent).toContain("Could not load advisories");
		await clickViewErrorAction(target, "Retry");
		expect(target.querySelector('main [role="alert"]')).toBeNull();
		expect(target.querySelector("main")?.textContent).toContain("No open advisories");

		await dom.navigate("#/");
		await dom.navigate("#/advisories");
		expect(target.querySelector("main")?.textContent).toContain("No open advisories");
		expect(load).toHaveBeenCalledTimes(2);
	}, 20000);

	it("shares a pending import on quick return and retries when revisited after rejection", async () => {
		const view = await import("../views/AdvisoryView.svelte");
		const first = Promise.withResolvers<typeof view>();
		const load = mock(() => (load.mock.calls.length === 1 ? first.promise : Promise.resolve(view)));
		const { target } = await mountApp("#/advisories", { viewLoaders: { advisories: load } });
		expect(target.querySelector(".loading-state")?.textContent).toContain("Loading advisories");
		await dom.navigate("#/");
		await dom.navigate("#/advisories");
		expect(load).toHaveBeenCalledTimes(1);
		await dom.navigate("#/");
		first.reject(new Error("Import failed while away"));
		await dom.settle();
		expect(target.querySelector("main")?.textContent).toContain("Directory");
		expect(target.querySelector('main [role="alert"]')).toBeNull();

		await dom.navigate("#/advisories");
		expect(load).toHaveBeenCalledTimes(2);
		expect(target.querySelector("main")?.textContent).toContain("No open advisories");
	}, 20000);

	it("reports a loaded view's render exception to the outer error boundary", async () => {
		// A test-only boundary observes the render error without leaking an unhandled
		// exception from Svelte's asynchronous await block into the runner.
		const { boundary } = await import("svelte/internal/client");
		const App = (await import("../App.svelte")).default;
		const renderError = new Error("View failed to render");
		const load = mock(async () => ({
			default: () => {
				throw renderError;
			},
		}));
		const onerror = mock((_error: unknown) => {});
		if (active) {
			active.unmount();
			active = null;
		}
		dom.window.location.hash = "#/advisories";
		installRoutes();
		const { target, unmount } = await dom.mount((anchor: Comment) => {
			boundary(anchor, { onerror }, (childAnchor: Comment) => {
				App(childAnchor, { viewLoaders: { advisories: load } });
			});
			return {};
		});
		try {
			expect(load).toHaveBeenCalledTimes(1);
			expect(onerror).toHaveBeenCalledTimes(1);
			expect(onerror).toHaveBeenCalledWith(renderError, expect.any(Function));
			expect(target.querySelector(".view-load-error")).toBeNull();
		} finally {
			unmount();
		}
	});

	it("offers a page reload at the same hash when the chunk still fails on retry", async () => {
		const load = mock(async () => {
			throw new TypeError("Failed to fetch dynamically imported module");
		});
		const { target } = await mountApp("#/network/models", { viewLoaders: { network: load } });
		const firstRetry = target.querySelector<HTMLButtonElement>(".view-load-actions button");
		if (!firstRetry) throw new Error("Missing initial Retry button");
		expect(dom.document.activeElement).toBe(dom.document.body);
		firstRetry.focus();
		await dom.fire(firstRetry, "click");
		expect(load).toHaveBeenCalledTimes(2);
		expect(target.querySelector('main [role="alert"]')?.textContent).toContain("upgraded");
		const nextRetry = target.querySelector(".view-load-actions button");
		expect(nextRetry).not.toBeNull();
		expect(nextRetry).not.toBe(firstRetry);
		expect(dom.document.activeElement).toBe(nextRetry);

		await dom.navigate("#/");
		await dom.navigate("#/network/models");
		expect(load).toHaveBeenCalledTimes(3);
		expect(dom.document.activeElement).toBe(dom.document.body);
		const previousLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
		if (!previousLocation) throw new Error("Expected a location from the DOM harness");
		const reload = mock(() => dom.window.location.hash);
		Object.defineProperty(globalThis, "location", { ...previousLocation, value: { reload } });
		try {
			await clickViewErrorAction(target, "Reload page");
			expect(reload).toHaveBeenCalledTimes(1);
			expect(reload.mock.results[0]?.value).toBe("#/network/models");
		} finally {
			Object.defineProperty(globalThis, "location", previousLocation);
		}
	}, 20000);

	it("serves cached page data without refetching when navigating away and back within the SWR window", async () => {
		const { target } = await mountApp("#/");
		const initialThreadFetches = dom.requests.filter((r) =>
			r.path.startsWith("/api/threads"),
		).length;
		const initialGraphFetches = dom.requests.filter((r) => r.path === "/api/memory/graph").length;
		expect(initialThreadFetches).toBeGreaterThanOrEqual(1);
		expect(initialGraphFetches).toBeGreaterThanOrEqual(1);

		// Navigate away to Timetable, then back to System Map.
		await dom.navigate("#/timetable");
		expect(label(target)).toBe("02 Timetable");
		await waitForView(target, 'nav[aria-label="Timetable sections"]', "#/timetable");
		await dom.navigate("#/");
		expect(label(target)).toBe("01 System Map");

		// Fresh SWR entries should hydrate immediately without issuing duplicate fetches.
		expect(dom.requests.filter((r) => r.path.startsWith("/api/threads")).length).toBe(
			initialThreadFetches,
		);
		expect(dom.requests.filter((r) => r.path === "/api/memory/graph").length).toBe(
			initialGraphFetches,
		);
	}, 8000);
});
