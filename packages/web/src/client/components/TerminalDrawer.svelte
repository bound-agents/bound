<script lang="ts">
	import type { TerminalSessionInfo } from "@bound/client";
	import { onDestroy, onMount } from "svelte";
	import { client, connectWebSocket } from "../lib/bound";
	import {
		applyCtrl,
		keyboardInset,
		loadTerminalDrawerState,
		pickActiveTerminal,
		saveTerminalDrawerState,
		TERMINAL_TOUCH_KEYS,
	} from "../lib/terminal-ui";

	interface Props {
		open: boolean;
		/** Live session count, for the ribbon badge. */
		count?: number;
	}

	let { open = $bindable(), count = $bindable(0) }: Props = $props();

	// biome-ignore lint/suspicious/noExplicitAny: xterm types load with the lazy module
	type XTerm = any;
	interface TermView {
		term: XTerm;
		fit: { fit(): void };
		host: HTMLElement;
		observer: ResizeObserver;
	}

	const storage = typeof localStorage === "undefined" ? null : localStorage;
	const saved = loadTerminalDrawerState(storage);
	if (saved.open) open = true;

	let sessions = $state<TerminalSessionInfo[]>([]);
	let activeId = $state<string | null>(saved.activeId);
	let notice = $state<string | null>(null);
	let workspaceNotice = $state<string | null>(null);
	let ctrlArmed = $state(false);
	let kbInset = $state(0);
	let pendingRequest: string | null = null;
	let queuedCreate: { cols: number; rows: number; requestId: string } | null = null;
	const views = new Map<string, TermView>();
	const attached = new Set<string>();
	let xtermModules: Promise<{ Terminal: XTerm; FitAddon: XTerm }> | null = null;

	function loadXterm() {
		xtermModules ??= Promise.all([
			import("@xterm/xterm"),
			import("@xterm/addon-fit"),
			import("@xterm/xterm/css/xterm.css"),
		]).then(([x, f]) => ({ Terminal: x.Terminal, FitAddon: f.FitAddon }));
		return xtermModules;
	}

	$effect(() => {
		saveTerminalDrawerState(storage, { open, activeId });
	});

	$effect(() => {
		count = sessions.filter((s) => s.status === "running").length;
	});

	function sendInput(id: string, data: string): void {
		const out = ctrlArmed ? applyCtrl(data) : data;
		ctrlArmed = false;
		client.sendTerminalInput(id, out);
	}

	/** Svelte action: mount one session's xterm into its tab pane. */
	function terminalPane(node: HTMLElement, id: string) {
		let disposed = false;
		void loadXterm().then(({ Terminal, FitAddon }) => {
			if (disposed || views.has(id)) return;
			const term = new Terminal({
				cursorBlink: true,
				fontFamily: '"JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace',
				fontSize: 13,
				scrollback: 5000,
				theme: {
					background: "#1A1814",
					foreground: "#EFEAE0",
					cursor: "#C8331C",
					selectionBackground: "rgba(239, 234, 224, 0.28)",
				},
			});
			const fit = new FitAddon();
			term.loadAddon(fit);
			term.open(node);
			term.onData((data: string) => sendInput(id, data));
			term.onResize(({ cols, rows }: { cols: number; rows: number }) =>
				client.resizeTerminal(id, cols, rows),
			);
			const observer = new ResizeObserver(() => {
				if (node.offsetWidth > 0 && node.offsetHeight > 0) fit.fit();
			});
			observer.observe(node);
			views.set(id, { term, fit, host: node, observer });
			fit.fit();
			client.attachTerminal(id, { cols: term.cols, rows: term.rows });
			attached.add(id);
		});
		return {
			destroy() {
				disposed = true;
				disposeView(id);
			},
		};
	}

	function disposeView(id: string): void {
		const view = views.get(id);
		if (!view) return;
		view.observer.disconnect();
		view.term.dispose();
		views.delete(id);
		if (attached.delete(id)) client.detachTerminal(id);
	}

	function syncSessions(next: TerminalSessionInfo[]): void {
		sessions = next;
		const ids = next.map((s) => s.id);
		for (const id of [...views.keys()]) if (!ids.includes(id)) disposeView(id);
		activeId = pickActiveTerminal(ids, activeId);
	}

	function newRequestId(): string {
		if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
			return crypto.randomUUID();
		}
		return `term-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
	}

	function newTab(): void {
		notice = null;
		pendingRequest = newRequestId();
		const view = activeId ? views.get(activeId) : undefined;
		const req = {
			cols: view?.term.cols ?? 80,
			rows: view?.term.rows ?? 24,
			requestId: pendingRequest,
		};
		if (client.connectionState === "connected") {
			client.createTerminal(req);
		} else {
			queuedCreate = req;
			connectWebSocket();
		}
	}

	function closeTab(id: string): void {
		client.closeTerminal(id);
		attached.delete(id);
	}

	function sendKey(seq: string): void {
		if (!activeId) return;
		ctrlArmed = false;
		client.sendTerminalInput(activeId, seq);
		views.get(activeId)?.term.focus();
	}

	async function copySelection(): Promise<void> {
		const text = activeId ? (views.get(activeId)?.term.getSelection() ?? "") : "";
		if (!text) return;
		try {
			await navigator.clipboard.writeText(text);
		} catch {
			notice = "Copy needs clipboard permission.";
		}
	}

	async function paste(): Promise<void> {
		if (!activeId) return;
		try {
			const text = await navigator.clipboard.readText();
			if (text) views.get(activeId)?.term.paste(text);
		} catch {
			notice = "Paste needs clipboard permission.";
		}
	}

	const offs: Array<() => void> = [];
	function listen<E extends Parameters<typeof client.on>[0]>(
		event: E,
		handler: Parameters<typeof client.on<E>>[1],
	): void {
		client.on(event, handler);
		offs.push(() => client.off(event, handler));
	}

	function updateInset(): void {
		kbInset = keyboardInset(window.visualViewport, window.innerHeight);
	}

	onMount(() => {
		listen("terminal:sessions", (e) => syncSessions(e.sessions));
		listen("terminal:created", (e) => {
			if (!sessions.some((s) => s.id === e.session.id)) sessions = [...sessions, e.session];
			if (e.request_id && e.request_id === pendingRequest) {
				pendingRequest = null;
				activeId = e.session.id;
			}
		});
		listen("terminal:attached", (e) => {
			const view = views.get(e.session.id);
			if (!view) return;
			view.term.reset();
			if (e.replay) view.term.write(e.replay);
		});
		listen("terminal:output", (e) => views.get(e.session_id)?.term.write(e.data));
		listen("terminal:notice", (e) => {
			const title = sessions.find((s) => s.id === e.session_id)?.title;
			workspaceNotice = title ? `${title}: ${e.message}` : e.message;
		});
		listen("terminal:exit", (e) => {
			sessions = sessions.map((s) => (s.id === e.session_id ? e.session : s));
			const code = e.session.exit_code === null ? "" : ` ${e.session.exit_code}`;
			views.get(e.session_id)?.term.write(`\r\n\x1b[2m[shell exited${code}]\x1b[0m\r\n`);
		});
		listen("terminal:closed", (e) => syncSessions(sessions.filter((s) => s.id !== e.session_id)));
		listen("terminal:error", (e) => {
			if (e.code === "not_running") return;
			notice =
				e.code === "unavailable"
					? "Terminals are unavailable on this host."
					: `Terminal: ${e.message}`;
		});
		listen("open", () => {
			client.listTerminals();
			if (queuedCreate) {
				const req = queuedCreate;
				queuedCreate = null;
				client.createTerminal(req);
			}
		});
		connectWebSocket();
		if (client.connectionState === "connected") {
			client.listTerminals();
		}

		const vv = window.visualViewport;
		vv?.addEventListener("resize", updateInset);
		vv?.addEventListener("scroll", updateInset);
		offs.push(() => {
			vv?.removeEventListener("resize", updateInset);
			vv?.removeEventListener("scroll", updateInset);
		});
		updateInset();
	});

	onDestroy(() => {
		queuedCreate = null;
		for (const off of offs.splice(0)) off();
		for (const id of [...views.keys()]) disposeView(id);
	});

	$effect(() => {
		// Refit the visible pane when it is shown or switched to.
		if (!open || !activeId) return;
		const view = views.get(activeId);
		queueMicrotask(() => {
			view?.fit.fit();
			view?.term.focus();
		});
	});
</script>

<section
	class="drawer"
	class:open
	style:--kb-inset={`${kbInset}px`}
	aria-label="Terminals"
	aria-hidden={!open}
>
	<header class="tabs" role="tablist">
		{#each sessions as session (session.id)}
			<div
				class="tab"
				class:active={session.id === activeId}
				class:exited={session.status === "exited"}
			>
				<button
					type="button"
					role="tab"
					class="tab-label"
					aria-selected={session.id === activeId}
					onclick={() => (activeId = session.id)}
				>
					<span class="dot" aria-hidden="true"></span>{session.title}
				</button>
				<button
					type="button"
					class="tab-close"
					title="Close {session.title}"
					onclick={() => closeTab(session.id)}>×</button
				>
			</div>
		{/each}
		<button type="button" class="tab-new" title="New terminal" onclick={newTab}>+ New</button>
		<span class="spacer"></span>
		<button type="button" class="tab-hide" title="Hide terminals" onclick={() => (open = false)}
			>▾</button
		>
	</header>

	{#if notice}
		<p class="notice" role="status">{notice}</p>
	{/if}

	<div class="panes">
		{#if sessions.length === 0}
			<div class="empty">
				<p class="kicker">No open shells</p>
				<button type="button" class="tab-new" onclick={newTab}>Open a shell</button>
			</div>
		{/if}
		{#each sessions as session (session.id)}
			<div class="pane" class:visible={session.id === activeId} use:terminalPane={session.id}></div>
		{/each}
	</div>
	{#if workspaceNotice}
		<div class="workspace-notice notice">
			<span role="status">{workspaceNotice}</span>
			<button type="button" onclick={() => (workspaceNotice = null)}>Dismiss</button>
		</div>
	{/if}

	<div class="touch-keys" aria-label="Terminal keys">
		<button
			type="button"
			class:armed={ctrlArmed}
			aria-pressed={ctrlArmed}
			onclick={() => (ctrlArmed = !ctrlArmed)}>Ctrl</button
		>
		{#each TERMINAL_TOUCH_KEYS as key (key.label)}
			<button type="button" title={key.title} onclick={() => sendKey(key.seq)}>{key.label}</button>
		{/each}
		<span class="spacer"></span>
		<button type="button" onclick={copySelection}>Copy</button>
		<button type="button" onclick={paste}>Paste</button>
	</div>
</section>

<style>
	.drawer {
		display: none;
		flex-direction: column;
		height: min(45vh, 420px);
		border-top: 3px solid var(--ink);
		background: var(--paper-2);
		position: relative;
		z-index: 3;
	}
	.drawer.open {
		display: flex;
	}
	.tabs {
		display: flex;
		align-items: stretch;
		gap: 2px;
		padding: 4px 8px 0;
		border-bottom: 1px solid var(--rule-soft);
		overflow-x: auto;
		flex-shrink: 0;
	}
	.tab {
		display: flex;
		align-items: center;
		border: 1px solid var(--rule-soft);
		border-bottom: none;
		background: var(--paper-3);
		font-family: var(--font-mono);
		font-size: 12px;
	}
	.tab.active {
		background: var(--ink);
		color: var(--paper);
	}
	.tab-label,
	.tab-close,
	.tab-new,
	.tab-hide,
	.touch-keys button {
		background: none;
		border: none;
		cursor: pointer;
		padding: 4px 8px;
		font: inherit;
	}
	.dot {
		display: inline-block;
		width: 7px;
		height: 7px;
		border-radius: 50%;
		background: var(--ok);
		margin-right: 6px;
	}
	.tab.exited .dot {
		background: var(--idle);
	}
	.tab-new,
	.tab-hide {
		font-size: 12px;
		font-weight: 600;
		letter-spacing: 0.08em;
		text-transform: uppercase;
		color: var(--ink-2);
	}
	.spacer {
		flex: 1;
	}
	.notice {
		margin: 0;
		padding: 4px 12px;
		font-size: 12px;
		color: var(--accent-2);
		background: var(--accent-wash);
	}
	.workspace-notice {
		position: absolute;
		top: 36px;
		right: 8px;
		z-index: 1;
		max-width: calc(100% - 16px);
		overflow-wrap: anywhere;
	}
	.panes {
		flex: 1;
		min-height: 0;
		position: relative;
		background: var(--ink);
	}
	.pane {
		position: absolute;
		inset: 4px 6px;
		visibility: hidden;
	}
	.pane.visible {
		visibility: visible;
	}
	.empty {
		height: 100%;
		display: grid;
		place-content: center;
		gap: 8px;
		color: var(--paper);
		text-align: center;
	}
	.empty .tab-new {
		color: var(--paper);
		border: 1px solid var(--paper-3);
	}
	.touch-keys {
		display: none;
		gap: 4px;
		padding: 4px 8px calc(4px + env(safe-area-inset-bottom));
		border-top: 1px solid var(--rule-soft);
		overflow-x: auto;
		flex-shrink: 0;
	}
	.touch-keys button {
		min-width: 40px;
		min-height: 36px;
		border: 1px solid var(--rule-soft);
		background: var(--paper);
		font-family: var(--font-mono);
		font-size: 13px;
		border-radius: var(--r-sm);
		touch-action: manipulation;
	}
	.touch-keys button.armed {
		background: var(--accent);
		color: var(--paper);
		border-color: var(--accent);
	}
	@media (pointer: coarse), (max-width: 720px) {
		.touch-keys {
			display: flex;
		}
	}
	@media (max-width: 720px) {
		.drawer.open {
			position: fixed;
			left: 0;
			right: 0;
			top: env(safe-area-inset-top);
			bottom: var(--kb-inset, 0px);
			height: auto;
			z-index: 50;
			padding-left: env(safe-area-inset-left);
			padding-right: env(safe-area-inset-right);
		}
	}
</style>
