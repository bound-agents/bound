<script lang="ts">
	import type {
		ClusterDefaultsResponse,
		FallbackPolicyInfo,
		ModelReferenceReportInfo,
		ModelRoutingInfo,
		NetworkStatus,
		RouteSupplyInfo,
	} from "@bound/client";
	import { onMount, tick } from "svelte";
	import {
		BUILT_IN_MODEL_ROLE_MODALITIES,
		modelRoleModality,
		routeMatchesModality,
	} from "../../lib/model-modality";
	import Btn from "../components/Btn.svelte";
	import ModelHealthDot from "../components/ModelHealthDot.svelte";
	import ModelPromptAdditionsPanel from "../components/ModelPromptAdditionsPanel.svelte";
	import OAuthProvidersPanel from "../components/OAuthProvidersPanel.svelte";
	import Page from "../components/Page.svelte";
	import RoutingRails from "../components/RoutingRails.svelte";
	import SectionHeader from "../components/SectionHeader.svelte";
	import Select from "../components/Select.svelte";
	import TextInput from "../components/TextInput.svelte";
	import { client } from "../lib/bound";
	import {
		HEALTH_STATE_LABELS,
		type ModelHealthState,
		modelHealthState,
		routeHealthDetail,
	} from "../lib/model-health";
	import { buildModelLabels, compareLabels } from "../lib/model-labels";
	import { fetchCached, peekCache } from "../lib/swr-cache";

	/** Mounted inside a tab shell: render a compact panel toolbar, not page chrome. */
	let { embedded = false }: { embedded?: boolean } = $props();

	// Settings › Models (2026-11-21-model-routing.md §9.3, 2026-11-21-model-catalog.md §9).
	// A searchable model list beside a detail pane. Routes render as
	// `provider:model on host`; "Enabled" is the inverse of an operator drain.
	// Automatic health states are read-only. Roles & aliases edit routing.model_roles.

	const RESERVED_ROLES = Object.keys(BUILT_IN_MODEL_ROLE_MODALITIES);

	const cachedRouting =
		peekCache<Awaited<ReturnType<typeof client.getRoutingModels>>>("routing:models");
	const cachedDefaults = peekCache<ClusterDefaultsResponse>("routing:defaults");
	const cachedNet = peekCache<NetworkStatus>("network");
	const cachedRefs = peekCache<ModelReferenceReportInfo>("routing:references");
	const hasCached = cachedRouting !== undefined && cachedDefaults !== undefined;

	let models = $state<ModelRoutingInfo[]>(cachedRouting?.models ?? []);
	let defaults = $state<ClusterDefaultsResponse | null>(cachedDefaults ?? null);
	let loading = $state(!hasCached);
	let error = $state<string | null>(null);
	let busy = $state<string | null>(null);
	let query = $state("");
	let listFilter = $state<"all" | "roles" | "issues">("all");
	let selected = $state<string | null>(
		cachedRouting
			? ([...cachedRouting.models].sort((a, b) => compareLabels(a.display_name, b.display_name))[0]
					?.logical_model ?? null)
			: null,
	);
	// The route focused from the Routing Rails schematic, if any.
	let selectedRoute = $state<string | null>(null);
	let network = $state<NetworkStatus | null>(cachedNet ?? null);
	let detailHeading = $state<HTMLElement | null>(null);
	let routeList = $state<HTMLElement | null>(null);

	/** A host reads offline once its heartbeat is older than this. */
	const HOST_STALE_MS = 5 * 60_000;
	/** Host liveness from network state; undefined when the host is not listed. */
	const hostOnline = $derived.by(() => {
		const net = network;
		if (!net) return undefined;
		const at = now;
		return (siteId: string): boolean | undefined => {
			if (siteId === net.localSiteId) return true;
			const host = net.hosts.find((h) => h.site_id === siteId);
			if (!host) return undefined;
			const ts = (host.modified_at ?? host.online_at) as string | null | undefined;
			if (!ts) return false;
			return at - new Date(ts).getTime() < HOST_STALE_MS;
		};
	});

	async function selectModel(logical: string): Promise<void> {
		selected = logical;
		selectedRoute = null;
		query = "";
		await tick();
		detailHeading?.scrollIntoView?.({ block: "nearest" });
		detailHeading?.focus();
	}

	async function selectRoute(logical: string, routeId: string): Promise<void> {
		selected = logical;
		selectedRoute = routeId;
		query = "";
		await tick();
		const row = [...(routeList?.querySelectorAll<HTMLElement>("[data-route-id]") ?? [])].find(
			(el) => el.dataset.routeId === routeId,
		);
		row?.scrollIntoView?.({ block: "nearest" });
		row?.querySelector<HTMLInputElement>('input[role="switch"]')?.focus();
	}
	type RoleRow = { key: number; name: string; model: string };
	let roles = $state<RoleRow[]>([]);
	let roleKey = 0;
	// The roles as last loaded; a refresh never clobbers unsaved edits.
	let loadedRoles = "";
	const roleSnapshot = (rows: RoleRow[]) => JSON.stringify(rows.map((r) => [r.name, r.model]));
	let rolesError = $state<string | null>(null);
	let rolesSaved = $state(false);
	let now = $state(Date.now());
	let refs = $state<ModelReferenceReportInfo | null>(cachedRefs ?? null);
	const knownModels = $derived(new Set(models.map((m) => m.logical_model)));

	function roleCandidates(name: string): ModelRoutingInfo[] {
		const modality = modelRoleModality(name.trim());
		return modality
			? sorted.filter((m) => m.routes.some((r) => routeMatchesModality(r, modality)))
			: sorted;
	}
	const attention = $derived.by(() => {
		if (!refs) return [] as string[];
		return [
			...refs.danglingRoles.map((r) => `Role "${r.role}" points to ${r.logicalModel}`),
			...refs.staleFallbackModels.map((m) => `Fallback list names ${m}`),
			...refs.danglingAgents.map((a) => `Agent "${a.agentName}" uses ${a.logicalModel}`),
			...refs.danglingTasks.map(
				(t) => `Task ${t.taskId.slice(0, 8)} uses ${t.logicalModel}${t.parked ? " (parked)" : ""}`,
			),
			...(refs.resumableParkedTasks ?? []).map(
				(t) =>
					`Parked task ${t.taskId.slice(0, 8)} can resume: ${t.logicalModel} is advertised again`,
			),
		];
	});

	const labels = $derived(buildModelLabels(models));
	const rolesByModel = $derived.by(() => {
		const map = new Map<string, string[]>();
		for (const [role, logical] of Object.entries(defaults?.roles ?? {})) {
			if (!logical) continue;
			const list = map.get(logical) ?? [];
			list.push(role);
			map.set(logical, list);
		}
		return map;
	});
	function hasIssue(m: ModelRoutingInfo): boolean {
		const h = modelHealth(m);
		if (h === "degraded" || h === "none") return true;
		if (m.stale_routes.length > 0) return true;
		return m.routes.some((r) => r.drained || hostOnline?.(r.site_id) === false);
	}
	const sorted = $derived(
		[...models].sort((a, b) => compareLabels(a.display_name, b.display_name)),
	);
	const issueCount = $derived(sorted.filter((m) => hasIssue(m)).length);
	const roleModelCount = $derived(sorted.filter((m) => rolesByModel.has(m.logical_model)).length);
	const filtered = $derived.by(() => {
		const q = query.trim().toLowerCase();
		return sorted.filter((m) => {
			if (listFilter === "roles" && !rolesByModel.has(m.logical_model)) return false;
			if (listFilter === "issues" && !hasIssue(m)) return false;
			if (!q) return true;
			return (
				m.display_name.toLowerCase().includes(q) ||
				m.logical_model.toLowerCase().includes(q) ||
				(rolesByModel.get(m.logical_model) ?? []).some((r) => r.toLowerCase().includes(q))
			);
		});
	});
	const current = $derived(models.find((m) => m.logical_model === selected) ?? null);

	// Health comes from each serving host's own router; re-read it on the same
	// cadence as the countdown so a mounted page tracks recovery and backoff.
	const HEALTH_REFRESH_MS = 30_000;

	onMount(() => {
		void load();
		const timer = setInterval(() => {
			now = Date.now();
			void refreshHealth();
		}, HEALTH_REFRESH_MS);
		return () => clearInterval(timer);
	});

	/**
	 * Re-read routes (health included) without touching role edits or the error
	 * banner. Skipped while an edit is in flight; that edit reloads on its own.
	 */
	async function refreshHealth(): Promise<void> {
		if (busy !== null || loading) return;
		try {
			const [m, net] = await Promise.all([
				fetchCached("routing:models", () => client.getRoutingModels(), { force: true }),
				fetchCached("network", () => client.getNetwork(), { force: true }).catch(() => network),
			]);
			if (busy !== null) return;
			models = m.models;
			network = net;
		} catch {
			// Keep the last view; the next tick tries again.
		}
	}

	async function load(force = false): Promise<void> {
		try {
			error = null;
			const [m, d] = await Promise.all([
				fetchCached("routing:models", () => client.getRoutingModels(), { force }),
				fetchCached("routing:defaults", () => client.getClusterDefaults(), { force }),
			]);
			models = m.models;
			defaults = d;
			refs = await fetchCached("routing:references", () => client.getModelReferences(), {
				force,
			}).catch(() => null);
			network = await fetchCached("network", () => client.getNetwork(), { force }).catch(
				() => network,
			);
			const dirty = loadedRoles !== "" && roleSnapshot(roles) !== loadedRoles;
			if (!dirty) {
				roles = rolesFrom(d.roles);
				loadedRoles = roleSnapshot(roles);
			}
			if (!selected || !models.some((x) => x.logical_model === selected)) {
				selected =
					[...models].sort((a, b) => compareLabels(a.display_name, b.display_name))[0]
						?.logical_model ?? null;
			}
		} catch (e) {
			error = e instanceof Error ? e.message : "Failed to load models";
		} finally {
			loading = false;
		}
	}

	function rolesFrom(raw: Record<string, string>): RoleRow[] {
		const out: RoleRow[] = RESERVED_ROLES.map((name) => ({
			key: roleKey++,
			name,
			model: raw[name] ?? "",
		}));
		for (const [name, model] of Object.entries(raw).sort(([a], [b]) => compareLabels(a, b))) {
			if (!(RESERVED_ROLES as readonly string[]).includes(name))
				out.push({ key: roleKey++, name, model });
		}
		return out;
	}

	function modelHealth(m: ModelRoutingInfo): ModelHealthState {
		return modelHealthState(m.routes);
	}

	function hostCount(m: ModelRoutingInfo): number {
		return new Set(m.routes.map((r) => r.site_id)).size;
	}

	function displayFor(logical: string): string {
		return models.find((m) => m.logical_model === logical)?.display_name ?? logical;
	}

	/** Read-only automatic health text, e.g. "Backing off, retrying in 4m". */
	function healthText(r: RouteSupplyInfo, at: number): string {
		return routeHealthDetail({ ...r, drained: false }, at);
	}

	async function run(key: string, fn: () => Promise<unknown>, failure: string): Promise<void> {
		busy = key;
		try {
			await fn();
			await load(true);
		} catch (e) {
			error = e instanceof Error ? e.message : failure;
		} finally {
			busy = null;
		}
	}

	function moveRoute(m: ModelRoutingInfo, index: number, dir: -1 | 1): void {
		const order = m.routes.map((r) => r.route_id);
		const target = index + dir;
		if (target < 0 || target >= order.length) return;
		[order[index], order[target]] = [order[target] as string, order[index] as string];
		void run(
			m.logical_model,
			() => client.setRouteOrder(m.logical_model, order),
			"Failed to reorder",
		);
	}

	/** Enabled = not drained. Turning off the last enabled route asks first. */
	function setEnabled(r: RouteSupplyInfo, enabled: boolean, m?: ModelRoutingInfo): void {
		let reason: string | undefined;
		if (!enabled && m && m.routes.filter((x) => !x.drained).length === 1) {
			const answer = window.prompt(
				`Disable the last route for ${m.display_name}? It will stop serving. Optional reason:`,
				"",
			);
			if (answer === null) {
				models = [...models];
				return;
			}
			reason = answer.trim() || undefined;
		}
		void run(
			r.route_id,
			() => (enabled ? client.undrainRoute(r.route_id) : client.drainRoute(r.route_id, reason)),
			"Failed to change route",
		);
	}

	function resetOrder(m: ModelRoutingInfo): void {
		void run(m.logical_model, () => client.setRouteOrder(m.logical_model, []), "Failed to reset");
	}

	function setDefaultFallbacks(list: string[]): void {
		void run(
			"defaults",
			() => client.setClusterDefaults({ default_fallback_models: list }),
			"Failed to update cluster fallback list",
		);
	}

	/** The cluster default fallback list, tolerating a malformed payload. */
	function defaultFallbacks(): string[] {
		const list = defaults?.default_fallback_models;
		return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : [];
	}
	const cdList = $derived(defaultFallbacks());

	function moveDefaultFallback(index: number, dir: -1 | 1): void {
		const next = swapped(defaultFallbacks(), index, dir);
		if (next) setDefaultFallbacks(next);
	}

	/** A copy of `list` with `index` swapped one step in `dir`, or null at an edge. */
	function swapped(list: string[], index: number, dir: -1 | 1): string[] | null {
		const target = index + dir;
		if (index < 0 || target < 0 || target >= list.length) return null;
		const out = [...list];
		[out[index], out[target]] = [out[target] as string, out[index] as string];
		return out;
	}

	/** Models offered by an "Add fallback model" picker: never one already listed or `self`. */
	function fallbackCandidates(present: readonly string[], self?: string): ModelRoutingInfo[] {
		const taken = new Set(present);
		return sorted.filter(
			(x) =>
				x.logical_model !== self &&
				!taken.has(x.logical_model) &&
				x.routes.some((r) => routeMatchesModality(r, "chat")),
		);
	}

	/** Health of a fallback target; a model absent from the cluster has no route. */
	function fallbackHealth(logical: string): ModelHealthState {
		return modelHealthState(chatRoutesFor(logical));
	}

	function chatRoutesFor(logical: string): RouteSupplyInfo[] {
		return (models.find((x) => x.logical_model === logical)?.routes ?? []).filter((r) =>
			routeMatchesModality(r, "chat"),
		);
	}

	function fallbackHealthTitle(logical: string): string {
		if (!knownModels.has(logical)) return "Unavailable: not advertised in this cluster";
		const routes = chatRoutesFor(logical);
		if (routes.length === 0) return "No chat route available";
		const state = modelHealthState(routes);
		if (state === "none") {
			return "Disabled: every route is drained";
		}
		if (state === "degraded") return "Degraded: routes are backing off";
		return HEALTH_STATE_LABELS[state];
	}

	function clearRole(i: number): void {
		const row = roles[i];
		if (row) row.model = "";
		rolesSaved = false;
	}

	function removeStale(m: ModelRoutingInfo, routeId: string): void {
		const order = (m.route_order ?? []).filter((id) => id !== routeId);
		void run(routeId, () => client.setRouteOrder(m.logical_model, order), "Failed to remove");
	}

	function setFallback(m: ModelRoutingInfo, policy: FallbackPolicyInfo): void {
		void run(
			m.logical_model,
			() => client.setFallbackPolicy(m.logical_model, policy),
			"Failed to update fallback policy",
		);
	}

	/** The policy mode, defaulting to `auto` when the payload is malformed. */
	function fallbackMode(m: ModelRoutingInfo): FallbackPolicyInfo["mode"] {
		const mode = m.fallback_policy?.mode;
		return mode === "custom" || mode === "never" ? mode : "auto";
	}

	/** The custom fallback list, tolerating a missing or malformed `models`. */
	function fallbackModels(m: ModelRoutingInfo): string[] {
		const policy = m.fallback_policy;
		if (policy?.mode !== "custom" || !Array.isArray(policy.models)) return [];
		return policy.models.filter((x): x is string => typeof x === "string");
	}

	function onFallbackMode(m: ModelRoutingInfo, mode: string): void {
		if (mode === "auto") setFallback(m, { mode: "auto" });
		else if (mode === "never") setFallback(m, { mode: "never" });
		else setFallback(m, { mode: "custom", models: fallbackModels(m) });
	}

	function addFallbackModel(m: ModelRoutingInfo, logical: string): void {
		if (!logical || fallbackMode(m) !== "custom") return;
		const list = fallbackModels(m);
		if (logical === m.logical_model || list.includes(logical)) return;
		setFallback(m, { mode: "custom", models: [...list, logical] });
	}

	function removeFallbackModel(m: ModelRoutingInfo, logical: string): void {
		if (fallbackMode(m) !== "custom") return;
		setFallback(m, {
			mode: "custom",
			models: fallbackModels(m).filter((x) => x !== logical),
		});
	}

	function moveFallbackModel(m: ModelRoutingInfo, index: number, dir: -1 | 1): void {
		if (fallbackMode(m) !== "custom") return;
		const next = swapped(fallbackModels(m), index, dir);
		if (next) setFallback(m, { mode: "custom", models: next });
	}

	function addAlias(): void {
		roles = [...roles, { key: roleKey++, name: "", model: "" }];
		rolesSaved = false;
	}

	function removeAlias(i: number): void {
		roles = roles.filter((_, idx) => idx !== i);
		rolesSaved = false;
	}

	async function saveRoles(): Promise<void> {
		rolesError = null;
		rolesSaved = false;
		const out: Record<string, string> = Object.create(null);
		const seen = new Set<string>();
		for (const r of roles) {
			const name = r.name.trim();
			if (!name && !r.model) continue;
			if (!name || name.includes("@")) {
				rolesError = "Enter an alias name without '@'.";
				return;
			}
			if (seen.has(name)) {
				rolesError = `"${name}" is defined twice.`;
				return;
			}
			seen.add(name);
			if (!r.model) continue;
			if (
				knownModels.has(r.model) &&
				!roleCandidates(name).some((m) => m.logical_model === r.model)
			) {
				rolesError = `"${name}" requires a ${modelRoleModality(name)} route.`;
				return;
			}
			if (!knownModels.has(r.model) && defaults?.roles[name] !== r.model) {
				rolesError = `"${name}" points to a model not available in this cluster.`;
				return;
			}
			out[name] = r.model;
		}
		busy = "roles";
		try {
			await client.setClusterDefaults({ roles: out });
			rolesSaved = true;
			loadedRoles = "";
			await load(true);
		} catch (e) {
			rolesError = e instanceof Error ? e.message : "Failed to save roles";
		} finally {
			busy = null;
		}
	}
</script>

<Page {embedded}>
	<SectionHeader
		compact={embedded}
		title={embedded ? "Model routing" : "Models"}
		subtitle={loading
			? "Route order, availability, and fallback models"
			: `${models.length} model${models.length === 1 ? "" : "s"}${issueCount > 0 ? ` · ${issueCount} with drained or degraded routes` : ""}`}
	/>

	{#if loading}
		<p class="muted">Loading models...</p>
	{:else if error && models.length === 0}
		<p class="error" role="alert">{error}</p>
	{:else}
		{#if error}
			<p class="error" role="alert">{error}</p>
		{/if}
		{#if attention.length > 0}
			<div class="attention" role="status">
				<strong>Needs attention</strong>
				<ul>
					{#each attention as item (item)}<li>{item}</li>{/each}
				</ul>
			</div>
		{/if}
		<div class="layout">
			<aside class="list">
				<TextInput
					type="search"
					size="sm"
					fullWidth
					inputClass="search"
					placeholder="Search models or roles"
					ariaLabel="Search models"
					bind:value={query}
				/>
				<div class="list-filters" role="group" aria-label="Filter models">
					<button
						type="button"
						class="filter-chip"
						class:active={listFilter === "all"}
						onclick={() => {
							listFilter = "all";
						}}>All ({sorted.length})</button
					>
					<button
						type="button"
						class="filter-chip"
						class:active={listFilter === "roles"}
						onclick={() => {
							listFilter = "roles";
						}}>Roles ({roleModelCount})</button
					>
					{#if issueCount > 0}
						<button
							type="button"
							class="filter-chip"
							class:active={listFilter === "issues"}
							onclick={() => {
								listFilter = "issues";
							}}>Attention ({issueCount})</button
						>
					{/if}
				</div>
				<ul class="model-list" aria-label="Models">
					{#each filtered as m (m.logical_model)}
						{@const assignedRoles = rolesByModel.get(m.logical_model) ?? []}
						<li>
							<button
								type="button"
								class="model-item"
								aria-current={m.logical_model === selected ? "true" : undefined}
								class:active={m.logical_model === selected}
								onclick={() => {
									selected = m.logical_model;
									selectedRoute = null;
								}}
							>
								<ModelHealthDot state={modelHealth(m)} />
								<span class="name">{m.display_name}</span>
								<span class="count"
									>{m.routes.length} route{m.routes.length === 1 ? "" : "s"} · {hostCount(m)} host{hostCount(
										m,
									) === 1
										? ""
										: "s"}{#if assignedRoles.length > 0}<span class="item-roles">
											{#each assignedRoles as role (role)}<span class="role-pill">{role}</span
												>{/each}</span
										>{/if}</span
								>
							</button>
						</li>
					{/each}
					{#if filtered.length === 0}
						<li class="muted empty">No models match.</li>
					{/if}
				</ul>
			</aside>

			<section class="detail" aria-label="Model detail">
				{#if listFilter === "roles" && defaults}
					<section class="roles" aria-label="Roles and aliases">
						<div class="roles-head">
							<h3>Roles &amp; aliases</h3>
							<p class="muted">
								Reusable names agents and tasks can reference instead of a specific model.
							</p>
						</div>
						<div class="role-grid">
							{#each roles as r, i (r.key)}
								{@const candidates = roleCandidates(r.name)}
								{@const unavailable =
									r.model && !candidates.some((m) => m.logical_model === r.model)}
								<div class="role-row">
									{#if i < RESERVED_ROLES.length}
										<span class="role-name">{r.name}</span>
									{:else}
										<TextInput
											size="sm"
											mono
											fullWidth
											inputClass="role-name-input"
											ariaLabel="Alias name"
											placeholder="alias name"
											bind:value={r.name}
										/>
									{/if}
									<Select
										size="sm"
										fullWidth
										ariaLabel="Model for {r.name || 'alias'}"
										bind:value={r.model}
									>
										<option value="">Not set</option>
										{#if unavailable}
											<option value={r.model} disabled
												>⚠ {r.model} ({knownModels.has(r.model)
													? "incompatible"
													: "unavailable"})</option
											>
										{/if}
										{#each candidates as x (x.logical_model)}
											<option value={x.logical_model}>{x.display_name}</option>
										{/each}
									</Select>
									<div class="role-row-actions">
										{#if unavailable}
											<button
												type="button"
												class="link"
												aria-label="Clear {r.name || 'alias'}"
												onclick={() => clearRole(i)}>Clear</button
											>
										{/if}
										{#if i >= RESERVED_ROLES.length}
											<button
												type="button"
												class="link"
												aria-label="Remove alias"
												onclick={() => removeAlias(i)}>Remove</button
											>
										{/if}
									</div>
								</div>
							{/each}
						</div>
						<div class="role-actions">
							<Btn size="sm" onclick={addAlias}>Add alias</Btn>
							<Btn
								size="sm"
								variant="primary"
								disabled={busy !== null}
								onclick={() => void saveRoles()}>Save</Btn
							>
							{#if rolesSaved}<span class="ok">Saved</span>{/if}
							{#if rolesError}<span class="error" role="alert">{rolesError}</span>{/if}
						</div>
					</section>
				{/if}

				{#if current}
					{@const m = current}
					{@const currentRoles = rolesByModel.get(m.logical_model) ?? []}
					<header class="detail-head">
						<ModelHealthDot state={modelHealth(m)} />
						<h3 tabindex="-1" bind:this={detailHeading}>{m.display_name}</h3>
						<span class="detail-id mono">{m.logical_model}</span>
						{#if currentRoles.length > 0}
							<span class="detail-roles">
								{#each currentRoles as role (role)}
									<span class="role-pill">{role}</span>
								{/each}
							</span>
						{/if}
					</header>

					<RoutingRails
						embedded
						models={[m]}
						routeLabel={(id) => labels.routeLabel(id)}
						{hostOnline}
						selectedModel={selected}
						{selectedRoute}
						onSelectModel={(id) => void selectModel(id)}
						onSelectRoute={(id, route) => void selectRoute(id, route)}
					/>
					<div class="kicker">
						Route order
						<span class="order-mode"
							>{m.route_order && m.route_order.length > 0 ? "Custom order" : "Default order"}</span
						>
						{#if m.route_order && m.route_order.length > 0}
							<button
								type="button"
								class="link"
								disabled={busy !== null}
								onclick={() => resetOrder(m)}>Reset to default</button
							>
						{/if}
					</div>
					<ol class="routes" bind:this={routeList}>
						{#each m.routes as r, i (r.route_id)}
							<li
								class="route-row"
								class:drained={r.drained}
								class:focused={r.route_id === selectedRoute}
								data-route-id={r.route_id}
							>
								<span class="r-order">
									<button
										type="button"
										aria-label="Move up"
										disabled={i === 0 || busy !== null}
										onclick={() => moveRoute(m, i, -1)}>↑</button
									>
									<button
										type="button"
										aria-label="Move down"
										disabled={i === m.routes.length - 1 || busy !== null}
										onclick={() => moveRoute(m, i, 1)}>↓</button
									>
								</span>
								<span class="r-route mono" title={labels.routeLabel(r.route_id)}
									>{labels.routeLabel(r.route_id)}</span
								>
								<span class="r-host"
									>on {r.host_name}{r.modality === "decision" ? " · Decision" : ""}</span
								>
								{#if r.drained}
									<span class="r-health" title={r.drained_at ?? undefined}
										>Disabled{r.drain_reason ? `: ${r.drain_reason}` : ""}{r.drained_at
											? ` · ${new Date(r.drained_at).toLocaleString()}`
											: ""}</span
									>
								{:else}
									<span class="r-health {r.health}">{healthText(r, now)}</span>
								{/if}
								<label class="toggle">
									<input
										type="checkbox"
										role="switch"
										checked={!r.drained}
										disabled={busy !== null}
										aria-label="Enabled: {labels.routeLabel(r.route_id)} on {r.host_name}"
										onchange={(e) =>
											setEnabled(r, (e.currentTarget as HTMLInputElement).checked, m)}
									/>
									<span>Enabled</span>
								</label>
							</li>
						{/each}
						{#each m.stale_routes as s (s.route_id)}
							<li class="route-row stale">
								<span class="r-route" title="{s.host_name ?? 'Unknown host'} / {s.provider ?? '?'}"
									>{s.host_name ?? "Unknown host"} / {s.provider ?? "?"}</span
								>
								<span class="r-stale-tag">Unavailable</span>
								<Btn
									size="sm"
									variant="danger"
									disabled={busy !== null}
									onclick={() => removeStale(m, s.route_id)}>Remove</Btn
								>
							</li>
						{/each}
					</ol>

					<div class="kicker">Fallback policy</div>
					<div class="fallback">
						<Select
							size="sm"
							ariaLabel="Fallback policy for {m.display_name}"
							value={fallbackMode(m)}
							disabled={busy !== null}
							onchange={(v) => onFallbackMode(m, v)}
						>
							<option value="auto">Cluster default</option>
							<option value="custom">Custom list</option>
							<option value="never">Never fall back</option>
						</Select>
						{#if fallbackMode(m) === "auto"}
							<span class="muted"
								>Uses: {defaultFallbacks().map(displayFor).join(", ") || "None"}</span
							>
						{/if}
						{#if fallbackMode(m) === "custom"}
							{@const fbList = fallbackModels(m)}
							<ul class="chips" aria-label="Fallback models for {m.display_name}">
								{#each fbList as fb, i (fb)}
									<li class="chip">
										<ModelHealthDot state={fallbackHealth(fb)} title={fallbackHealthTitle(fb)} />
										{displayFor(fb)}
										<button
											type="button"
											aria-label="Move {displayFor(fb)} up"
											disabled={i === 0 || busy !== null}
											onclick={() => moveFallbackModel(m, i, -1)}>↑</button
										>
										<button
											type="button"
											aria-label="Move {displayFor(fb)} down"
											disabled={i === fbList.length - 1 || busy !== null}
											onclick={() => moveFallbackModel(m, i, 1)}>↓</button
										>
										<button
											type="button"
											aria-label="Remove {displayFor(fb)}"
											disabled={busy !== null}
											onclick={() => removeFallbackModel(m, fb)}>×</button
										>
									</li>
								{/each}
							</ul>
							<Select
								size="sm"
								ariaLabel="Add fallback model"
								disabled={busy !== null}
								value=""
								onchange={(v) => addFallbackModel(m, v)}
							>
								<option value="">Add a model…</option>
								{#each fallbackCandidates(fbList, m.logical_model) as x (x.logical_model)}
									<option value={x.logical_model}>{x.display_name}</option>
								{/each}
							</Select>
						{/if}
					</div>
				{:else}
					<p class="muted">No models available yet.</p>
				{/if}
			</section>
		</div>

		<div class="prompt-additions">
			<ModelPromptAdditionsPanel models={sorted} selectedModel={selected} />
		</div>

		<div class="cluster-footer">
			{#if defaults}
				<section class="cluster-fallback" aria-label="Cluster fallback list">
					<h3>Cluster fallback list</h3>
					<p class="muted">
						Ordered fallback models used when a model's policy is set to Cluster default.
					</p>
					<div class="cd-row">
						<ul class="chips" aria-label="Cluster fallback list">
							{#each cdList as fb, i (fb)}
								<li class="chip">
									<ModelHealthDot state={fallbackHealth(fb)} title={fallbackHealthTitle(fb)} />
									{displayFor(fb)}
									<button
										type="button"
										aria-label="Move {displayFor(fb)} up in cluster fallback list"
										disabled={i === 0 || busy !== null}
										onclick={() => moveDefaultFallback(i, -1)}>↑</button
									>
									<button
										type="button"
										aria-label="Move {displayFor(fb)} down in cluster fallback list"
										disabled={i === cdList.length - 1 || busy !== null}
										onclick={() => moveDefaultFallback(i, 1)}>↓</button
									>
									<button
										type="button"
										aria-label="Remove {displayFor(fb)} from cluster fallback list"
										disabled={busy !== null}
										onclick={() => setDefaultFallbacks(cdList.filter((x) => x !== fb))}>×</button
									>
								</li>
							{/each}
						</ul>
						<Select
							size="sm"
							ariaLabel="Add cluster fallback model"
							value=""
							disabled={busy !== null}
							onchange={(v) => {
								if (v && !cdList.includes(v)) setDefaultFallbacks([...cdList, v]);
							}}
						>
							<option value="">Add a model…</option>
							{#each fallbackCandidates(cdList) as x (x.logical_model)}
								<option value={x.logical_model}>{x.display_name}</option>
							{/each}
						</Select>
					</div>
				</section>
			{/if}
			<OAuthProvidersPanel />
		</div>
	{/if}
</Page>

<style>
	.attention {
		margin: 8px 0;
		padding: 6px 10px;
		border: 1px solid var(--warn);
		font-size: var(--text-sm);
	}
	.attention ul {
		margin: 4px 0 0;
		padding-left: 16px;
	}
	.order-mode {
		margin-left: 8px;
		color: var(--ink-3);
		text-transform: none;
	}
	.muted {
		color: var(--ink-3);
		font-size: var(--text-sm);
	}
	.error {
		color: var(--err);
		font-size: var(--text-sm);
	}
	.ok {
		color: var(--ok);
		font-size: var(--text-sm);
	}
	.mono {
		font-family: var(--font-mono);
	}
	.layout {
		display: grid;
		grid-template-columns: minmax(220px, 320px) 1fr;
		gap: 16px;
		margin-top: 12px;
		align-items: start;
	}
	.list {
		display: flex;
		flex-direction: column;
		gap: 8px;
		border: 1px solid var(--rule-soft);
		padding: 8px;
	}
	.list-filters {
		display: flex;
		flex-wrap: wrap;
		gap: 4px;
	}
	.filter-chip {
		padding: 2px 7px;
		font-family: var(--font-mono);
		font-size: 11px;
		color: var(--ink-3);
		background: transparent;
		border: 1px solid var(--rule-soft);
		cursor: pointer;
	}
	.filter-chip:hover {
		border-color: var(--ink);
		color: var(--ink);
	}
	.filter-chip.active {
		background: var(--ink);
		border-color: var(--ink);
		color: var(--paper);
	}
	.model-list {
		list-style: none;
		margin: 0;
		padding: 0;
		max-height: 62vh;
		overflow-y: auto;
	}
	.model-item {
		display: grid;
		grid-template-columns: auto 1fr;
		column-gap: 8px;
		align-items: center;
		width: 100%;
		padding: 6px 8px;
		background: transparent;
		border: none;
		border-left: 3px solid transparent;
		cursor: pointer;
		text-align: left;
		color: var(--ink-2);
		font-size: var(--text-sm);
	}
	/* Same selection grammar as RoutingRails: vermilion rule on an accent wash. */
	.model-item.active,
	.model-item[aria-current="true"] {
		border-left-color: var(--accent);
		background: var(--accent-wash);
		color: var(--accent-2);
	}
	.model-item .count {
		grid-column: 2;
		font-size: 11px;
		color: var(--ink-4);
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px;
	}
	.item-roles,
	.detail-roles {
		display: inline-flex;
		flex-wrap: wrap;
		gap: 4px;
	}
	.role-pill {
		padding: 0 5px;
		font-family: var(--font-mono);
		font-size: 10px;
		letter-spacing: 0.04em;
		color: var(--ink-2);
		border: 1px solid var(--rule-soft);
		background: var(--paper-2);
	}
	.detail {
		border: 1px solid var(--rule-soft);
		padding: 14px 16px;
		min-width: 0;
	}
	.detail-head {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px 10px;
	}
	.detail-head h3 {
		margin: 0;
		font-family: var(--font-display);
	}
	.detail-id {
		font-size: 11.5px;
		color: var(--ink-3);
	}
	.kicker {
		margin: 16px 0 6px;
		font-size: 10px;
		letter-spacing: 0.08em;
		text-transform: uppercase;
		color: var(--ink-4);
	}
	.routes {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 4px;
	}
	.route-row {
		display: grid;
		grid-template-columns: auto minmax(0, 1fr) auto auto auto;
		gap: 10px;
		align-items: center;
		padding: 6px 8px;
		border: 1px solid var(--rule-soft);
		font-size: var(--text-sm);
	}
	.route-row.drained {
		opacity: 0.6;
	}
	.route-row.focused {
		border-color: var(--accent);
		background: var(--accent-wash);
		box-shadow: inset 3px 0 0 var(--accent);
	}
	.detail-head h3:focus {
		outline: none;
	}
	.detail-head h3:focus-visible {
		outline: 2px solid var(--accent);
	}
	.route-row.stale {
		grid-template-columns: 1fr auto auto;
		border-style: dashed;
	}
	.r-order button {
		background: transparent;
		border: 1px solid var(--rule-soft);
		cursor: pointer;
		color: var(--ink-2);
		padding: 0 5px;
	}
	.r-host {
		color: var(--ink-3);
	}
	.r-health {
		font-size: 11px;
		color: var(--ink-4);
	}
	.r-health.healthy {
		color: var(--ok);
	}
	.r-health.backoff,
	.r-health.half_open {
		color: var(--warn);
	}
	.r-stale-tag {
		font-size: 11px;
		color: var(--warn);
	}
	.toggle {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		font-size: 12px;
	}
	.fallback {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		align-items: center;
	}
	.chips {
		display: flex;
		flex-wrap: wrap;
		gap: 4px;
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.chip {
		border: 1px solid var(--rule-soft);
		padding: 2px 6px;
		font-size: 12px;
	}
	.chip button,
	.link {
		background: transparent;
		border: none;
		cursor: pointer;
		color: var(--ink-3);
	}
	.roles {
		margin: 0 0 18px;
		padding: 0 0 16px;
		border-bottom: 1px solid var(--rule-soft);
	}
	.roles-head h3,
	.cluster-fallback h3 {
		margin: 0 0 4px;
		font-family: var(--font-display);
		font-size: 15px;
	}
	.roles-head .muted,
	.cluster-fallback > .muted {
		margin: 0 0 10px;
	}
	.role-grid {
		display: flex;
		flex-direction: column;
		gap: 6px;
		margin: 8px 0 10px;
	}
	.role-row {
		display: grid;
		grid-template-columns: 140px minmax(0, 260px) auto;
		gap: 8px;
		align-items: center;
	}
	.role-row-actions {
		display: inline-flex;
		gap: 8px;
		align-items: center;
	}
	.role-name {
		font-family: var(--font-mono);
		font-size: var(--text-sm);
	}
	.role-actions {
		display: flex;
		gap: 8px;
		align-items: center;
	}
	.cluster-footer {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
		gap: 20px 32px;
		align-items: start;
		margin-top: 24px;
		padding-top: 16px;
		border-top: 1px solid var(--rule-soft);
	}
	.prompt-additions {
		margin-top: 24px;
		padding-top: 16px;
		border-top: 1px solid var(--rule-soft);
	}
	.cd-row {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: 8px;
		margin-top: 8px;
		font-size: var(--text-sm);
	}
	.cd-label {
		color: var(--ink-3);
	}
	.r-route {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.model-item:focus-visible,
	button:focus-visible,
	input:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 1px;
	}

	@media (max-width: 640px) {
		.r-order button,
		.toggle,
		.model-item {
			min-height: 44px;
		}
		.r-order button {
			min-width: 44px;
		}
	}
	@media (max-width: 760px) {
		.layout,
		.cluster-footer {
			grid-template-columns: 1fr;
		}
		.route-row {
			grid-template-columns: auto minmax(0, 1fr) auto;
		}
		.role-row {
			grid-template-columns: minmax(0, 1fr);
		}
	}
</style>
