<script lang="ts">
	import type { Component, Snippet } from "svelte";
	import { onDestroy, onMount } from "svelte";
	import Btn from "./components/Btn.svelte";
	import LoadingState from "./components/LoadingState.svelte";
	import TerminalDrawer from "./components/TerminalDrawer.svelte";
	import TopBar from "./components/TopBar.svelte";
	import { client } from "./lib/bound";
	import { requestMcpAppsRefresh } from "./lib/mcp-apps-refresh";
	import { isUnderRoute, parseLineRoute, routeSection } from "./lib/route-utils";
	import SystemMap from "./views/SystemMap.svelte";

	// Lazy-load non-landing views so the initial System Map bundle does not
	// parse/evaluate Shiki, Mermaid, or other tab trees on first paint (#257).
	// Once a view module resolves, hold it in `resolvedViews` so revisiting
	// that tab renders synchronously without flashing a loading bar.
	// biome-ignore lint/suspicious/noExplicitAny: dynamic Svelte view loaders have heterogeneous props
	type AnyView = Component<any>;
	type LazyViewKey =
		"line" | "timetable" | "network" | "interchanges" | "advisories" | "operations" | "depot";
	const VIEW_LOADERS: Record<LazyViewKey, () => Promise<{ default: AnyView }>> = {
		line: () => import("./views/LineView.svelte"),
		timetable: () => import("./views/TimetableShell.svelte"),
		network: () => import("./views/NetworkShell.svelte"),
		interchanges: () => import("./views/InterchangesShell.svelte"),
		advisories: () => import("./views/AdvisoryView.svelte"),
		operations: () => import("./views/MetricsView.svelte"),
		depot: () => import("./views/DepotShell.svelte"),
	};
	let { viewLoaders }: { viewLoaders?: Partial<typeof VIEW_LOADERS> } = $props();
	const resolvedViews = new Map<LazyViewKey, AnyView>();
	const pendingViews = new Map<LazyViewKey, Promise<AnyView>>();
	let viewAttempt = $state(0);
	let restoreRetryFocus = false;

	function retryView() {
		restoreRetryFocus = true;
		viewAttempt++;
	}

	function focusFailedRetry(actions: HTMLDivElement) {
		if (!restoreRetryFocus) return;
		restoreRetryFocus = false;
		// Do not steal focus if the user moved it while the retry was pending.
		if (document.activeElement === document.body) {
			actions.querySelector("button")?.focus({ preventScroll: true });
		}
	}

	function loadView(key: LazyViewKey): AnyView | Promise<AnyView> {
		const cached = resolvedViews.get(key);
		if (cached) return cached;
		const inflight = pendingViews.get(key);
		if (inflight) return inflight;
		const loader = viewLoaders?.[key] ?? VIEW_LOADERS[key];
		const promise = Promise.resolve()
			.then(loader)
			.then(({ default: view }) => {
				resolvedViews.set(key, view);
				return view;
			})
			.finally(() => pendingViews.delete(key));
		pendingViews.set(key, promise);
		return promise;
	}

	// Legacy routes from before the seven-tab consolidation (#497). Normalized
	// via location.replace so the address bar, TopBar highlight, and history all
	// land on the canonical hash.
	const ROUTE_REDIRECTS: Record<string, string> = {
		"/files": "/depot/files",
		"/persona": "/depot",
		"/memory": "/depot/memory",
		"/skills": "/depot/skills",
		"/metrics": "/operations",
		"/settings/models": "/network/models",
		"/webhooks": "/timetable/webhooks",
		"/connections": "/interchanges",
		"/connections/webhooks": "/timetable/webhooks",
		"/connections/rss": "/timetable/rss",
		"/connections/connectors": "/interchanges/connectors",
		"/connections/mcp": "/interchanges",
		"/connections/credentials": "/interchanges/credentials",
		"/connections/skills": "/depot/skills",
	};

	const TIMETABLE_SECTIONS = ["tasks", "webhooks", "rss", "prechecks"] as const;
	const NETWORK_SECTIONS = ["topology", "models", "access", "rollout"] as const;
	const INTERCHANGES_SECTIONS = ["mcp", "connectors", "credentials"] as const;
	const DEPOT_SECTIONS = ["persona", "skills", "memory", "files"] as const;

	function currentRoute(): string {
		const r = window.location.hash.slice(1) || "/";
		const target = ROUTE_REDIRECTS[r];
		if (target) {
			window.location.replace(`#${target}`);
			return target;
		}
		return r;
	}

	let route = $state(currentRoute());
	// App-shell terminal drawer (#613): survives view changes; tabs reattach after refresh.
	let terminalOpen = $state(false);
	let terminalCount = $state(0);

	// MCP App servers change while the page is open (#1118): a socket that
	// reconnects after a drop or daemon restart, and a resolved OAuth
	// challenge, both re-run discovery so new or recovered servers render.
	let sawDisconnect = false;
	const onConnectionState = (state: string) => {
		if (state === "disconnected") {
			sawDisconnect = true;
		} else if (state === "connected" && sawDisconnect) {
			sawDisconnect = false;
			void requestMcpAppsRefresh();
		}
	};
	const onChallengesUpdated = () => {
		void requestMcpAppsRefresh();
	};

	onMount(() => {
		window.addEventListener("hashchange", () => {
			const nextRoute = currentRoute();
			if (nextRoute !== route) restoreRetryFocus = false;
			route = nextRoute;
		});
		client.on("connection:state", onConnectionState);
		client.on("mcp_challenges:updated", onChallengesUpdated);
		// Connect to MCP App servers so persisted UI-bearing tool results can
		// render. Loaded dynamically after first paint so the MCP Apps SDK + zod
		// stay out of the initial System Map bundle and main-thread mount (#257).
		const bootMcpApps = () => {
			void import("./lib/mcp-apps-bootstrap").then(({ initMcpApps }) => initMcpApps());
		};
		if (typeof window.requestIdleCallback === "function") {
			window.requestIdleCallback(bootMcpApps, { timeout: 2000 });
		} else {
			setTimeout(bootMcpApps, 0);
		}
	});

	onDestroy(() => {
		client.off("connection:state", onConnectionState);
		client.off("mcp_challenges:updated", onChallengesUpdated);
	});

	function screenLabel(r: string): string {
		if (r === "/" || r === "") return "01 System Map";
		if (r.startsWith("/line/")) return "01 System Map · Line";
		if (isUnderRoute(r, "/timetable")) return "02 Timetable";
		if (isUnderRoute(r, "/network")) return "03 Network";
		if (isUnderRoute(r, "/interchanges")) return "04 Interchanges";
		if (isUnderRoute(r, "/advisories")) return "05 Advisories";
		if (isUnderRoute(r, "/operations")) return "06 Operations";
		if (isUnderRoute(r, "/depot")) return "07 Depot";
		return "00 Unknown";
	}
</script>

{#snippet lazyView(key: LazyViewKey, label: string, content: Snippet<[AnyView]>)}
	{#key viewAttempt}
		{#await loadView(key)}
			<LoadingState label={`Loading ${label}…`} variant="bar" />
		{:then View}
			{@render content(View)}
		{:catch}
			<div class="view-load-error" role="alert">
				<p>
					Could not load {label}. If the server was upgraded, reload the page to get the new
					version.
				</p>
				<div class="view-load-actions" {@attach focusFailedRetry}>
					<Btn size="sm" onclick={retryView}>Retry</Btn>
					<Btn size="sm" variant="ghost" onclick={() => location.reload()}>Reload page</Btn>
				</div>
			</div>
		{/await}
	{/key}
{/snippet}

<div class="container" data-screen-label={screenLabel(route)}>
	<TopBar />
	<main>
		<div class="view-transition">
			{#if route === "/" || route === ""}
				<SystemMap />
			{:else if route.startsWith("/line/")}
				{@const lineRoute = parseLineRoute(route)}
				<!-- Keyed so /line/A → /line/B (debugger source-thread nav, memory
				     graph) tears down and remounts: onMount-driven state (thread
				     fetch, WS subscription, panel reconstruction guard) is all
				     keyed to one threadId. -->
				{#snippet content(LineView: AnyView)}
					{#key lineRoute.threadId}
						<LineView threadId={lineRoute.threadId} from={lineRoute.from} />
					{/key}
				{/snippet}
				{@render lazyView("line", "thread", content)}
			{:else if isUnderRoute(route, "/timetable")}
				{@const section = routeSection(route, "/timetable", TIMETABLE_SECTIONS)}
				{#snippet content(TimetableShell: AnyView)}
					<TimetableShell {section} />
				{/snippet}
				{@render lazyView("timetable", "timetable", content)}
			{:else if isUnderRoute(route, "/network")}
				{@const section = routeSection(route, "/network", NETWORK_SECTIONS)}
				{#snippet content(NetworkShell: AnyView)}
					<NetworkShell {section} />
				{/snippet}
				{@render lazyView("network", "network", content)}
			{:else if isUnderRoute(route, "/interchanges")}
				{@const section = routeSection(route, "/interchanges", INTERCHANGES_SECTIONS)}
				{#snippet content(InterchangesShell: AnyView)}
					<InterchangesShell {section} />
				{/snippet}
				{@render lazyView("interchanges", "interchanges", content)}
			{:else if isUnderRoute(route, "/advisories")}
				{#snippet content(AdvisoryView: AnyView)}
					<AdvisoryView />
				{/snippet}
				{@render lazyView("advisories", "advisories", content)}
			{:else if isUnderRoute(route, "/operations")}
				{#snippet content(MetricsView: AnyView)}
					<MetricsView />
				{/snippet}
				{@render lazyView("operations", "operations", content)}
			{:else if isUnderRoute(route, "/depot")}
				{@const section = routeSection(route, "/depot", DEPOT_SECTIONS)}
				{#snippet content(DepotShell: AnyView)}
					<DepotShell {section} />
				{/snippet}
				{@render lazyView("depot", "depot", content)}
			{:else}
				<SystemMap />
			{/if}
		</div>
	</main>
	<TerminalDrawer bind:open={terminalOpen} bind:count={terminalCount} />
	<footer class="ribbon">
		<button
			type="button"
			class="ribbon-toggle"
			class:active={terminalOpen}
			aria-expanded={terminalOpen}
			onclick={() => (terminalOpen = !terminalOpen)}
		>
			<span class="ribbon-mark" aria-hidden="true">&gt;_</span>
			Terminal
			{#if terminalCount > 0}<span class="ribbon-count tnum">{terminalCount}</span>{/if}
		</button>
	</footer>
</div>

<style>
	:global(:root) {
		/* Signage paper — warm, matte, not quite white */
		--paper: #EFEAE0;
		--paper-2: #E8E2D5;
		--paper-3: #DFD8C7;
		--rule: #1A1814;
		--rule-soft: rgba(26,24,20,0.18);
		--rule-faint: rgba(26,24,20,0.08);
		--ink: #1A1814;
		--ink-2: #3A342B;
		--ink-3: #6B6558;
		--ink-4: #9A937F;

		/* One signal accent — vermilion */
		--accent: #C8331C;
		--accent-2: #9B2613;
		--accent-wash: rgba(200, 51, 28, 0.08);

		/* Notification rows — warm ochre, kept apart from the vermilion alert accent */
		--notify: #A86A12;
		--notify-wash: rgba(168, 106, 18, 0.08);

		/* Line identity palette — muted to sit on paper. Indexes 0..9 mirror the
		   canonical Tokyo Metro order (G, M, H, T, C, Y, Z, N, F, E). */
		--line-0: #D9861A; /* Ginza      — amber   */
		--line-1: #C8331C; /* Marunouchi — red     */
		--line-2: #7D8B93; /* Hibiya     — silver  */
		--line-3: #1E7FA8; /* Tozai      — blue    */
		--line-4: #2E7D47; /* Chiyoda    — green   */
		--line-5: #A8885A; /* Yurakucho  — gold    */
		--line-6: #6B5BB3; /* Hanzomon   — violet  */
		--line-7: #0E8E83; /* Namboku    — teal    */
		--line-8: #8B5E34; /* Fukutoshin — brown   */
		--line-9: #9B2A6E; /* Oedo       — ruby    */

		/* Mirror the line-N vars under single-letter aliases for code that
		   prefers --line-M / --line-T / etc. */
		--line-G: var(--line-0);
		--line-M: var(--line-1);
		--line-H: var(--line-2);
		--line-T: var(--line-3);
		--line-C: var(--line-4);
		--line-Y: var(--line-5);
		--line-Z: var(--line-6);
		--line-N: var(--line-7);
		--line-F: var(--line-8);
		--line-E: var(--line-9);

		/* Semantic (back-compat + new names) */
		--ok: #2E7D47;
		--warn: #C37A0F;
		--err: #B82817;
		--idle: #9A937F;
		--status-active: var(--ok);
		--status-idle: var(--idle);
		--alert-warning: var(--warn);
		--alert-disruption: var(--err);

		/* Back-compat — maps old bg / text vars to signage tones so any
		   uncorrected component still reads as paper. */
		--bg-primary: var(--paper);
		--bg-secondary: var(--paper-2);
		--bg-surface: var(--paper-3);
		--text-primary: var(--ink);
		--text-secondary: var(--ink-2);
		--text-muted: var(--ink-3);

		/* Dimensions */
		--line-weight: 4px;
		--line-weight-active: 6px;
		--station-radius: 6px;
		--station-radius-hover: 9px;

		/* Typography */
		--font-display: "Space Grotesk", "Helvetica Neue", Helvetica, Arial, sans-serif;
		--font-body: "Space Grotesk", "Helvetica Neue", Helvetica, Arial, sans-serif;
		--font-header: "Helvetica Neue", Helvetica, "Arial Black", Arial, sans-serif;
		--font-mono: "JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace;
		--font-serif: "Fraunces", Georgia, serif;

		--text-xs: 0.75rem;
		--text-sm: 0.875rem;
		--text-base: 1rem;
		--text-lg: 1.125rem;
		--text-xl: 1.5rem;

		--r-sm: 3px;
		--r-md: 4px;

		color-scheme: light;
	}

	:global(*),
	:global(*::before),
	:global(*::after) {
		box-sizing: border-box;
	}
	:global(html),
	:global(body),
	:global(#app) {
		height: 100%;
	}

	:global(body) {
		margin: 0;
		padding: 0;
		background: var(--paper);
		color: var(--ink);
		font-family: var(--font-body);
		font-size: 14px;
		line-height: 1.45;
		-webkit-font-smoothing: antialiased;
		-moz-osx-font-smoothing: grayscale;
		font-feature-settings: "ss01", "cv11";
	}

	/* Paper texture — a very subtle printed-paper feel */
	:global(body::before) {
		content: "";
		position: fixed;
		inset: 0;
		pointer-events: none;
		z-index: 1;
		background-image:
			radial-gradient(rgba(26, 24, 20, 0.035) 1px, transparent 1px),
			radial-gradient(rgba(26, 24, 20, 0.02) 1px, transparent 1px);
		background-size:
			3px 3px,
			7px 7px;
		background-position:
			0 0,
			1px 2px;
		mix-blend-mode: multiply;
		opacity: 0.6;
	}

	:global(button) {
		font-family: inherit;
		color: inherit;
	}
	:global(input),
	:global(textarea),
	:global(select) {
		font-family: inherit;
	}

	/* Scrollbars */
	:global(::-webkit-scrollbar) {
		width: 10px;
		height: 10px;
	}
	:global(::-webkit-scrollbar-track) {
		background: transparent;
	}
	:global(::-webkit-scrollbar-thumb) {
		background: rgba(26, 24, 20, 0.18);
		border-radius: 10px;
		border: 2px solid var(--paper);
	}
	:global(::-webkit-scrollbar-thumb:hover) {
		background: rgba(26, 24, 20, 0.3);
	}
	:global(*) {
		scrollbar-width: thin;
		scrollbar-color: rgba(26, 24, 20, 0.18) transparent;
	}

	/* Reusable helpers */
	:global(.mono) {
		font-family: var(--font-mono);
		font-variant-numeric: tabular-nums;
	}
	:global(.tnum) {
		font-variant-numeric: tabular-nums;
	}
	:global(.kicker) {
		font-size: 11px;
		font-weight: 600;
		letter-spacing: 0.16em;
		text-transform: uppercase;
		color: var(--ink-3);
	}

	/* Mermaid diagrams (rendered client-side from ```mermaid fences) */
	:global(pre.mermaid) {
		text-align: center;
	}
	:global(pre.mermaid.mermaid-rendered) {
		background: transparent;
		padding: 8px 0;
		overflow-x: auto;
		white-space: normal;
	}
	:global(pre.mermaid.mermaid-rendered svg) {
		max-width: 100%;
		height: auto;
	}
	:global(pre.mermaid.mermaid-error) {
		border-left: 3px solid var(--accent, #c0392b);
	}
	:global(.rule) {
		height: 1px;
		background: var(--ink);
	}
	:global(.rule-faint) {
		height: 1px;
		background: var(--rule-soft);
	}

	/* Global keyframes — placed inside :global {} so Svelte doesn't scope them. */
	:global {
		@keyframes pulse {
			0%,
			100% {
				opacity: 1;
			}
			50% {
				opacity: 0.25;
			}
		}
		@keyframes marquee {
			from {
				transform: translateX(0);
			}
			to {
				transform: translateX(-50%);
			}
		}
		@keyframes fadeIn {
			from {
				opacity: 0;
				transform: translateY(4px);
			}
			to {
				opacity: 1;
				transform: translateY(0);
			}
		}
	}

	/* Loading splash that appears before the app mounts */
	:global(.loading-splash) {
		position: fixed;
		inset: 0;
		display: grid;
		place-items: center;
		background: var(--paper);
		z-index: 1000;
		color: var(--ink-3);
		font-family: var(--font-body);
		font-size: 12px;
		letter-spacing: 0.2em;
		text-transform: uppercase;
	}

	.container {
		display: flex;
		flex-direction: column;
		height: 100vh;
		width: 100vw;
		position: relative;
		z-index: 2;
	}

	main {
		flex: 1;
		overflow: hidden;
		display: flex;
		flex-direction: column;
		min-height: 0;
	}

	.ribbon {
		flex-shrink: 0;
		display: flex;
		align-items: stretch;
		border-top: 1px solid var(--ink);
		background: var(--paper);
		padding-bottom: env(safe-area-inset-bottom);
		position: relative;
		z-index: 3;
	}
	.ribbon-toggle {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		border: none;
		border-right: 1px solid var(--rule-soft);
		background: none;
		padding: 4px 14px;
		font-size: 11px;
		font-weight: 600;
		letter-spacing: 0.16em;
		text-transform: uppercase;
		color: var(--ink-2);
		cursor: pointer;
	}
	.ribbon-toggle.active {
		background: var(--ink);
		color: var(--paper);
	}
	.ribbon-mark {
		font-family: var(--font-mono);
		letter-spacing: 0;
		color: var(--accent);
	}
	.ribbon-count {
		min-width: 18px;
		padding: 0 5px;
		border-radius: 9px;
		background: var(--accent);
		color: var(--paper);
		letter-spacing: 0;
		text-align: center;
	}

	.view-transition {
		animation: viewFadeIn 0.22s ease-out;
		flex: 1;
		display: flex;
		flex-direction: column;
		min-height: 0;
	}

	.view-load-error {
		padding: 24px;
		color: var(--err);
		text-align: center;
	}
	.view-load-error p {
		margin: 0 0 12px;
	}
	.view-load-actions {
		display: flex;
		flex-wrap: wrap;
		justify-content: center;
		gap: 8px;
	}

	@keyframes viewFadeIn {
		from {
			opacity: 0;
			transform: translateY(4px);
		}
		to {
			opacity: 1;
			transform: translateY(0);
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.view-transition {
			animation: none;
		}
	}
</style>
