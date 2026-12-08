<script lang="ts">
	import { LockKeyhole } from "lucide-svelte";
	import { client } from "../lib/bound";
	import Btn from "./Btn.svelte";

	// The web-chat consent card for pending MCP OAuth challenges (R-MO27c).
	//
	// A pending challenge is an unmet authorization demand for an http MCP server.
	// This card enumerates the pending challenges (GET /api/mcp-challenges) and,
	// under a LOOPBACK web bind, offers a live "Authorize" affordance that claims
	// the challenge through the resolver bridge and opens the minted authorize URL
	// in a new tab. Under a NON-loopback bind (the documented hub setting) a
	// loopback redirect_uri is unreachable from a remote browser, so the card
	// carries NO authorize button and instead shows the CLI instruction
	// (`bound login --challenge <id>`).

	interface PendingChallenge {
		challengeId: string;
		serverName: string;
		scopeDemand: string;
		failureReason: string | null;
	}

	let challenges = $state<PendingChallenge[]>([]);
	let loopback = $state(false);
	let canResolve = $state(false);
	let loaded = $state(false);
	let error = $state<string | null>(null);
	// Per-challenge inline error/status while a claim is in flight.
	let claimState = $state<Record<string, "claiming" | { error: string }>>({});

	async function load(): Promise<void> {
		try {
			const data = await client.listMcpChallenges();
			challenges = data.challenges;
			loopback = data.loopback;
			canResolve = data.canResolve;
			error = null;
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		} finally {
			loaded = true;
		}
	}

	async function authorize(id: string): Promise<void> {
		claimState = { ...claimState, [id]: "claiming" };
		try {
			const body = await client.claimMcpChallenge(id);
			if (!body.authorizeUrl) throw new Error("claim returned no authorize URL");
			// Open the minted authorize URL — its loopback redirect_uri names this
			// same daemon's canonical callback, and the browser is on that machine.
			window.open(body.authorizeUrl, "_blank", "noopener");
			const { [id]: _dropped, ...rest } = claimState;
			claimState = rest;
		} catch (e) {
			claimState = { ...claimState, [id]: { error: e instanceof Error ? e.message : String(e) } };
		}
	}

	$effect(() => {
		void load();
		const onUpdated = () => {
			void load();
		};
		client.on("mcp_challenges:updated", onUpdated);
		return () => {
			client.off("mcp_challenges:updated", onUpdated);
		};
	});
</script>

{#if loaded && challenges.length > 0}
	<section class="challenge-list" aria-label="Pending MCP authorizations">
		{#each challenges as ch (ch.challengeId)}
			<article class="challenge">
				<header>
					<span class="lock" aria-hidden="true"><LockKeyhole size={14} /></span>
					<span class="title">Authorization required</span>
					<span class="server">{ch.serverName}</span>
				</header>
				<p class="scope">
					{#if ch.scopeDemand}
						Scopes: <code>{ch.scopeDemand}</code>
					{:else}
						The server requires authorization.
					{/if}
				</p>
				{#if ch.failureReason}
					<p class="failure">Previous attempt failed: {ch.failureReason}</p>
				{/if}
				<div class="actions">
					{#if loopback && canResolve}
						<Btn
							size="sm"
							variant="accent"
							onclick={() => authorize(ch.challengeId)}
							disabled={claimState[ch.challengeId] === "claiming"}
						>
							{#snippet children()}
								{claimState[ch.challengeId] === "claiming" ? "Opening…" : "Authorize"}
							{/snippet}
						</Btn>
					{:else}
						<div class="cli-instruction">
							Resolve from a local session:
							<code>bound login --challenge {ch.challengeId}</code>
						</div>
					{/if}
				</div>
				{#if claimState[ch.challengeId] && typeof claimState[ch.challengeId] === "object"}
					<p class="claim-error">
						{(claimState[ch.challengeId] as { error: string }).error}
					</p>
				{/if}
				<footer class="challenge-id">challenge {ch.challengeId}</footer>
			</article>
		{/each}
	</section>
{:else if error}
	<p class="challenge-error">Could not load pending authorizations: {error}</p>
{/if}

<style>
	.challenge-list {
		display: flex;
		flex-direction: column;
		gap: 8px;
		margin-top: 12px;
	}
	.challenge {
		border: 1px solid var(--rule-soft);
		border-left: 3px solid var(--accent);
		border-radius: var(--r-sm);
		padding: 10px 12px;
		background: var(--paper-2);
		color: var(--ink);
		font-family: var(--font-body);
	}
	header {
		display: flex;
		align-items: center;
		gap: 8px;
		font-family: var(--font-display);
		font-size: var(--text-sm);
		font-weight: 600;
		color: var(--ink);
	}
	.lock {
		display: inline-flex;
		align-items: center;
		color: var(--accent);
	}
	.server {
		font-family: var(--font-mono);
		font-size: var(--text-xs);
		font-weight: 500;
		color: var(--ink-2);
		background: var(--paper-3);
		border: 1px solid var(--rule-soft);
		border-radius: var(--r-sm);
		padding: 1px 6px;
	}
	.scope {
		margin: 6px 0 0;
		font-size: var(--text-sm);
		color: var(--ink-2);
	}
	.failure,
	.claim-error {
		margin: 6px 0 0;
		font-size: var(--text-xs);
		color: var(--err);
	}
	.actions {
		margin-top: 8px;
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.cli-instruction {
		font-size: var(--text-xs);
		color: var(--ink-3);
	}
	code {
		font-family: var(--font-mono);
		font-size: var(--text-xs);
		background: var(--paper-3);
		color: var(--ink);
		padding: 1px 5px;
		border-radius: var(--r-sm);
	}
	.challenge-id {
		margin-top: 8px;
		font-size: 11px;
		color: var(--ink-4);
		font-family: var(--font-mono);
	}
	.challenge-error {
		margin: 8px 0 0;
		padding: 6px 10px;
		border-left: 3px solid var(--err);
		border-radius: var(--r-sm);
		background: var(--accent-wash);
		color: var(--err);
		font-size: var(--text-xs);
	}
</style>
