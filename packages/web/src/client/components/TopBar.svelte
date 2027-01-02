<script lang="ts">
	import { onDestroy, onMount } from "svelte";
	import { client } from "../lib/bound";

	let currentHash = $state(window.location.hash);

	function isActive(hash: string): boolean {
		const current = (currentHash.slice(1) || "/").split("?")[0];
		// System Map owns the root and every line it opens.
		if (hash === "#/") return current === "/" || current.startsWith("/line/");
		const base = hash.slice(1);
		return current === base || current.startsWith(`${base}/`);
	}

	const NAV = [
		{ hash: "#/", route: "01", label: "System Map" },
		{ hash: "#/timetable", route: "02", label: "Timetable" },
		{ hash: "#/network", route: "03", label: "Network" },
		{ hash: "#/interchanges", route: "04", label: "Interchanges" },
		{ hash: "#/advisories", route: "05", label: "Advisories" },
		{ hash: "#/operations", route: "06", label: "Operations" },
		{ hash: "#/depot", route: "07", label: "Depot" },
	];

	let advisoryCount = $state({ red: 0, yellow: 0 });
	let advisoryPollInterval: ReturnType<typeof setInterval> | null = null;

	// Staged rollout (#344): a compact line while a target or halt is live.
	let rollout = $state<{ text: string; halted: boolean; title: string } | null>(null);

	async function loadRollout(): Promise<void> {
		try {
			const view = await client.getRollout();
			if (view.target === null && view.halt === null) {
				rollout = null;
				return;
			}
			const participating = view.hosts.filter((h) => h.state !== "skipped");
			const done = participating.filter((h) => h.state === "upgraded").length;
			if (view.halt === null && done === participating.length) {
				rollout = null;
				return;
			}
			const version = view.target?.version ?? view.halt?.version ?? "?";
			rollout = view.halt
				? {
						text: `Rollout ${version} halted on ${view.halt.host_name}`,
						halted: true,
						title: view.halt.error,
					}
				: {
						text: `Rollout ${version} · ${done}/${participating.length}`,
						halted: false,
						title: view.hosts.map((h) => `${h.host_name}: ${h.state}`).join("\n"),
					};
		} catch {
			// Ignore rollout fetch errors
		}
	}

	async function loadAdvisoryCount(): Promise<void> {
		try {
			const data = await client.countAdvisories();
			advisoryCount = { red: data.red ?? 0, yellow: data.yellow ?? 0 };
		} catch {
			// Ignore count fetch errors
		}
	}

	function onHashChange(): void {
		currentHash = window.location.hash;
	}

	// Local-time clock with the IANA TZ short name derived from Intl.
	let clock = $state("");
	let tz = $state("");
	let clockInterval: ReturnType<typeof setInterval> | null = null;

	function tick(): void {
		const d = new Date();
		const hh = String(d.getHours()).padStart(2, "0");
		const mm = String(d.getMinutes()).padStart(2, "0");
		const ss = String(d.getSeconds()).padStart(2, "0");
		clock = `${hh}:${mm}:${ss}`;
	}

	onMount(() => {
		try {
			const name = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
			const short = name.split("/").pop()?.replace(/_/g, " ") ?? "";
			tz = short || "Local";
		} catch {
			tz = "Local";
		}

		tick();
		clockInterval = setInterval(tick, 1000);

		window.addEventListener("hashchange", onHashChange);
		loadAdvisoryCount();
		loadRollout();
		advisoryPollInterval = setInterval(() => {
			loadAdvisoryCount();
			loadRollout();
		}, 10000);
	});

	onDestroy(() => {
		window.removeEventListener("hashchange", onHashChange);
		if (advisoryPollInterval !== null) clearInterval(advisoryPollInterval);
		if (clockInterval !== null) clearInterval(clockInterval);
	});
</script>

<header class="top-bar">
	<!-- Brandmark block — black ink against paper -->
	<a class="brand" href="#/" aria-label="Bound home">
		<svg width="22" height="22" viewBox="0 0 40 40" aria-hidden="true">
			<circle cx="20" cy="20" r="16.5" fill="#ffffff" stroke="var(--accent)" stroke-width="7" />
			<path
				fill="#1a1814"
				fill-rule="evenodd"
				d="M15 13h6.1c2.5 0 3.9 1.2 3.9 3.2 0 1.5-.8 2.6-2.1 3.1 1.7.5 2.7 1.8 2.7 3.7 0 2.5-1.7 4-4.4 4H15V13Zm2.9 2.3v3.3h2.9c1 0 1.5-.6 1.5-1.65S21.8 15.3 20.8 15.3h-2.9Zm0 5.5v3.9h3.1c1.1 0 1.8-.7 1.8-1.95s-.7-1.95-1.8-1.95h-3.1Z"
			/>
		</svg>
		BOUND
	</a>

	<nav class="nav-links">
		{#each NAV as item}
			{@const active = isActive(item.hash)}
			<a class="nav-btn" href={item.hash} class:active>
				<span class="route">{item.route}</span>
				<span class="label">{item.label}</span>
				{#if item.hash === "#/advisories"}
					{#if advisoryCount.red > 0}
						<span class="count count-red" title="Advisories that need you"
							><span class="count-inner">{advisoryCount.red}</span></span
						>
					{/if}
					{#if advisoryCount.yellow > 0}
						<span class="count count-yellow" title="Untriaged friction"
							><span class="count-inner">{advisoryCount.yellow}</span></span
						>
					{/if}
				{/if}
				{#if active}
					<span class="active-rail"></span>
				{/if}
			</a>
		{/each}
	</nav>

	<div class="spacer"></div>

	{#if rollout}
		<div class="rollout" class:rollout-halted={rollout.halted} title={rollout.title}>
			{rollout.text}
		</div>
	{/if}

	<div class="clock">
		<div class="clock-kicker">Local time · {tz}</div>
		<div class="clock-time mono tnum">{clock}</div>
	</div>
</header>

<style>
	.top-bar {
		position: relative;
		z-index: 10;
		display: flex;
		align-items: center;
		border-bottom: 1px solid var(--ink);
		background: var(--paper);
		flex-shrink: 0;
	}

	.brand {
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 14px 22px;
		background: var(--ink);
		color: var(--paper);
		border: none;
		cursor: pointer;
		/* The top bar is align-items: center, so when a nav tab word-wraps on a
		   narrow width the bar grows taller and the brand block — keyed off its
		   own padding — gets centered with paper-colored gaps above and below
		   its ink fill (#163). Stretch it to the full bar height like the nav
		   row (#99); align-items: center above keeps the glyph + wordmark
		   vertically centered within the taller block. */
		align-self: stretch;
		font-family: var(--font-display);
		font-size: 18px;
		font-weight: 700;
		letter-spacing: 0.04em;
		text-decoration: none;
	}

	.brand:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: -4px;
	}

	.nav-links {
		display: flex;
		align-items: stretch;
		/* The top bar is align-items: center, which would vertically center this
		   row inside the taller brand block and leave a gap above/below the active
		   tab's highlight. Stretch the row to the full bar height so the selected
		   tab background fills the space edge to edge (#99). */
		align-self: stretch;
	}

	.nav-btn {
		position: relative;
		padding: 14px 16px;
		background: transparent;
		border: none;
		border-right: 1px solid var(--rule-faint);
		cursor: pointer;
		display: flex;
		align-items: center;
		gap: 10px;
		color: var(--ink-2);
		transition: background 0.12s ease;
		text-decoration: none;
	}

	.nav-btn:hover:not(.active) {
		background: rgba(26, 24, 20, 0.04);
	}

	.nav-btn.active {
		background: var(--paper-3);
		color: var(--ink);
	}

	.route {
		font-family: var(--font-body);
		font-variant-numeric: tabular-nums;
		font-size: 10px;
		font-weight: 600;
		letter-spacing: 0.16em;
		color: var(--ink-4);
	}

	.nav-btn.active .route {
		color: var(--accent);
	}

	.label {
		font-family: var(--font-display);
		font-size: 14px;
		font-weight: 600;
		letter-spacing: -0.005em;
	}

	.count {
		display: inline-grid;
		grid-template-columns: 1fr;
		min-width: 20px;
		height: 20px;
		padding: 0 6px;
		background: var(--accent);
		color: #fff;
		font-family: var(--font-header);
		font-size: 12px;
		font-weight: 700;
		border-radius: 999px;
		font-variant-numeric: tabular-nums lining-nums;
		box-sizing: border-box;
	}

	.count-yellow {
		background: var(--warn);
		color: var(--ink);
	}

	.count-inner {
		line-height: 18px;
		text-align: center;
		display: block;
	}

	.active-rail {
		position: absolute;
		left: 0;
		right: 0;
		bottom: -1px;
		height: 3px;
		background: var(--accent);
	}

	.spacer {
		flex: 1;
	}

	.rollout {
		padding: 4px 10px;
		margin: 0 12px;
		border: 1px solid var(--ink);
		font-family: var(--font-body);
		font-variant-numeric: tabular-nums;
		font-size: 11px;
		letter-spacing: 0.04em;
		color: var(--ink);
		white-space: nowrap;
	}

	.rollout-halted {
		background: var(--accent);
		border-color: var(--accent);
		color: #fff;
	}

	.clock {
		display: flex;
		align-items: center;
		gap: 18px;
		padding: 0 22px;
		color: var(--ink-2);
	}

	.clock-kicker {
		font-size: 10px;
		font-weight: 600;
		letter-spacing: 0.16em;
		text-transform: uppercase;
		color: var(--ink-4);
		text-align: right;
	}

	.clock-time {
		font-size: 16px;
		font-weight: 500;
		letter-spacing: 0.04em;
		color: var(--ink);
		text-align: right;
	}

	/* Narrow desktop: tighten padding so seven tabs, route numbers, and the
	   clock still share one row down to 1180px. */
	@media (max-width: 1400px) {
		.clock-kicker {
			display: none;
		}
		.clock {
			padding: 0 14px;
		}
		.brand {
			padding: 14px 16px;
		}
		.nav-btn {
			padding: 14px 12px;
			gap: 8px;
		}
	}

	/* Below 1180px the clock yields and route numbers drop so the tabs keep one row. */
	@media (max-width: 1179px) and (min-width: 641px) {
		.clock {
			display: none;
		}
		.brand {
			padding: 14px 12px;
			gap: 8px;
			font-size: 16px;
		}
		.nav-btn {
			padding: 14px 7px;
			gap: 5px;
		}
		.route {
			display: none;
		}
		.label {
			font-size: 13px;
		}
	}

	/* Phone: the brand + 7 nav tabs + clock can't share one row at ~390px without
	   overflowing the viewport. Wrap the bar, drop the nav to its own full-width
	   row as a horizontally-scrollable strip (a platform departure ticker), and
	   shed the clock to give the tabs the width. */
	@media (max-width: 640px) {
		.top-bar {
			flex-wrap: wrap;
		}

		.brand {
			padding: 12px 16px;
			font-size: 16px;
		}

		.nav-links {
			order: 3;
			flex-basis: 100%;
			min-width: 0;
			overflow-x: auto;
			overflow-y: hidden;
			scroll-snap-type: x proximity;
			border-top: 1px solid var(--rule-faint);
			-webkit-overflow-scrolling: touch;
			scrollbar-width: none;
		}

		.nav-links::-webkit-scrollbar {
			display: none;
		}

		.nav-btn {
			flex: 0 0 auto;
			padding: 12px 14px;
			white-space: nowrap;
			scroll-snap-align: start;
		}

		.clock {
			display: none;
		}
	}
</style>
