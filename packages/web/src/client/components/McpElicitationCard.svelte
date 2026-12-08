<script lang="ts">
	import type {
		ElicitationAction,
		ElicitationFieldSchema,
		ElicitationFieldValue,
		PendingMcpElicitation,
	} from "@bound/shared";
	import { elicitationEnumOptions, validateElicitationContent } from "@bound/shared";
	import { MessageCircleQuestionMark } from "lucide-svelte";
	import { client } from "../lib/bound";
	import Btn from "./Btn.svelte";

	// Pending MCP elicitations (#525): an MCP server asked the operator a
	// question mid tool call. Form mode renders the requested schema's
	// primitive fields; URL mode shows the page to open. Accept / Decline /
	// Cancel settle the request through POST /api/mcp/elicitations/:id/respond.

	let elicitations = $state<PendingMcpElicitation[]>([]);
	let loaded = $state(false);
	let error = $state<string | null>(null);
	// Per-elicitation form values and inline submit errors.
	let values = $state<Record<string, Record<string, ElicitationFieldValue | undefined>>>({});
	let rowError = $state<Record<string, string>>({});
	let busy = $state<Record<string, boolean>>({});

	function initialValues(
		e: PendingMcpElicitation,
	): Record<string, ElicitationFieldValue | undefined> {
		const out: Record<string, ElicitationFieldValue | undefined> = {};
		for (const [name, field] of Object.entries(e.requestedSchema?.properties ?? {})) {
			if (field.default !== undefined) out[name] = field.default;
			else if (field.type === "boolean") out[name] = false;
			else if (field.type === "array") out[name] = [];
		}
		return out;
	}

	async function load(): Promise<void> {
		try {
			const data = await client.listMcpElicitations();
			elicitations = data.elicitations;
			const next = { ...values };
			for (const e of data.elicitations) next[e.id] ??= initialValues(e);
			values = next;
			error = null;
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		} finally {
			loaded = true;
		}
	}

	function fieldLabel(name: string, field: ElicitationFieldSchema): string {
		return field.title ?? name;
	}

	function setValue(id: string, name: string, value: ElicitationFieldValue | undefined): void {
		values = { ...values, [id]: { ...values[id], [name]: value } };
	}

	function toggleOption(id: string, name: string, option: string, checked: boolean): void {
		const current = (values[id]?.[name] as string[] | undefined) ?? [];
		setValue(id, name, checked ? [...current, option] : current.filter((v) => v !== option));
	}

	async function respond(e: PendingMcpElicitation, action: ElicitationAction): Promise<void> {
		let content: Record<string, ElicitationFieldValue> | undefined;
		if (action === "accept" && e.mode === "form" && e.requestedSchema) {
			const raw = Object.fromEntries(
				Object.entries(values[e.id] ?? {}).filter(([, v]) => v !== undefined && v !== ""),
			);
			const checked = validateElicitationContent(e.requestedSchema, raw);
			if (!checked.ok) {
				rowError = { ...rowError, [e.id]: checked.error };
				return;
			}
			content = checked.value;
		}
		busy = { ...busy, [e.id]: true };
		try {
			await client.respondToMcpElicitation(e.id, { action, ...(content && { content }) });
			elicitations = elicitations.filter((x) => x.id !== e.id);
			const { [e.id]: _dropped, ...rest } = rowError;
			rowError = rest;
		} catch (err) {
			rowError = { ...rowError, [e.id]: err instanceof Error ? err.message : String(err) };
		} finally {
			busy = { ...busy, [e.id]: false };
		}
	}

	$effect(() => {
		void load();
		const onUpdated = () => {
			void load();
		};
		client.on("mcp_elicitations:updated", onUpdated);
		return () => {
			client.off("mcp_elicitations:updated", onUpdated);
		};
	});
</script>

{#if loaded && elicitations.length > 0}
	<section class="elicitation-list" aria-label="Pending MCP requests for input">
		{#each elicitations as e (e.id)}
			<article class="elicitation">
				<header>
					<span class="icon" aria-hidden="true"><MessageCircleQuestionMark size={14} /></span>
					<span class="title">{e.mode === "url" ? "Action requested" : "Input requested"}</span>
					<span class="server">{e.serverName}</span>
				</header>
				<p class="message">{e.message}</p>
				{#if e.mode === "url" && e.url}
					<p class="url">
						<a href={e.url} target="_blank" rel="noopener noreferrer">{e.url}</a>
					</p>
				{:else if e.requestedSchema}
					<form
						class="fields"
						onsubmit={(ev) => {
							ev.preventDefault();
							void respond(e, "accept");
						}}
					>
						{#each Object.entries(e.requestedSchema.properties) as [name, field] (name)}
							{@const options = elicitationEnumOptions(field)}
							{@const required = e.requestedSchema.required?.includes(name) ?? false}
							<div class="field">
								{#if field.type === "boolean"}
									<label class="inline">
										<input
											type="checkbox"
											{name}
											checked={values[e.id]?.[name] === true}
											onchange={(ev) =>
												setValue(e.id, name, (ev.currentTarget as HTMLInputElement).checked)}
										/>
										{fieldLabel(name, field)}
									</label>
								{:else if field.type === "array"}
									<span class="label">{fieldLabel(name, field)}{required ? " *" : ""}</span>
									{#each options as opt (opt.value)}
										<label class="inline">
											<input
												type="checkbox"
												name={`${name}:${opt.value}`}
												checked={((values[e.id]?.[name] as string[] | undefined) ?? []).includes(
													opt.value,
												)}
												onchange={(ev) =>
													toggleOption(
														e.id,
														name,
														opt.value,
														(ev.currentTarget as HTMLInputElement).checked,
													)}
											/>
											{opt.label}
										</label>
									{/each}
								{:else if options.length > 0}
									<label>
										<span class="label">{fieldLabel(name, field)}{required ? " *" : ""}</span>
										<select
											{name}
											value={(values[e.id]?.[name] as string | undefined) ?? ""}
											onchange={(ev) =>
												setValue(
													e.id,
													name,
													(ev.currentTarget as HTMLSelectElement).value || undefined,
												)}
										>
											<option value="">—</option>
											{#each options as opt (opt.value)}
												<option value={opt.value}>{opt.label}</option>
											{/each}
										</select>
									</label>
								{:else if field.type === "number" || field.type === "integer"}
									<label>
										<span class="label">{fieldLabel(name, field)}{required ? " *" : ""}</span>
										<input
											type="number"
											{name}
											step={field.type === "integer" ? "1" : "any"}
											value={values[e.id]?.[name] ?? ""}
											oninput={(ev) => {
												const raw = (ev.currentTarget as HTMLInputElement).value;
												setValue(e.id, name, raw === "" ? undefined : Number(raw));
											}}
										/>
									</label>
								{:else}
									<label>
										<span class="label">{fieldLabel(name, field)}{required ? " *" : ""}</span>
										<input
											type={field.format === "email"
												? "email"
												: field.format === "uri"
													? "url"
													: "text"}
											{name}
											value={(values[e.id]?.[name] as string | undefined) ?? ""}
											oninput={(ev) =>
												setValue(e.id, name, (ev.currentTarget as HTMLInputElement).value)}
										/>
									</label>
								{/if}
								{#if field.description}
									<span class="hint">{field.description}</span>
								{/if}
							</div>
						{/each}
					</form>
				{/if}
				<div class="actions">
					<Btn
						size="sm"
						variant="accent"
						onclick={() => respond(e, "accept")}
						disabled={busy[e.id]}
					>
						{#snippet children()}{e.mode === "url" ? "Done" : "Submit"}{/snippet}
					</Btn>
					<Btn size="sm" onclick={() => respond(e, "decline")} disabled={busy[e.id]}>
						{#snippet children()}Decline{/snippet}
					</Btn>
					<Btn size="sm" variant="ghost" onclick={() => respond(e, "cancel")} disabled={busy[e.id]}>
						{#snippet children()}Cancel{/snippet}
					</Btn>
				</div>
				{#if rowError[e.id]}
					<p class="row-error">{rowError[e.id]}</p>
				{/if}
			</article>
		{/each}
	</section>
{:else if error}
	<p class="elicitation-error">Could not load pending MCP requests: {error}</p>
{/if}

<style>
	.elicitation-list {
		display: flex;
		flex-direction: column;
		gap: 8px;
		margin-top: 12px;
	}
	.elicitation {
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
	}
	.icon {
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
	.message,
	.url {
		margin: 6px 0 0;
		font-size: var(--text-sm);
		color: var(--ink-2);
		overflow-wrap: anywhere;
	}
	.url a {
		font-family: var(--font-mono);
		font-size: var(--text-xs);
		color: var(--accent);
	}
	.fields {
		margin-top: 8px;
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.field {
		display: flex;
		flex-direction: column;
		gap: 2px;
		font-size: var(--text-sm);
	}
	.field label:not(.inline) {
		display: flex;
		flex-direction: column;
		gap: 2px;
	}
	.inline {
		display: inline-flex;
		align-items: center;
		gap: 6px;
	}
	.label {
		font-size: var(--text-xs);
		color: var(--ink-2);
	}
	.hint {
		font-size: var(--text-xs);
		color: var(--ink-3);
	}
	input:not([type="checkbox"]),
	select {
		font-family: var(--font-body);
		font-size: var(--text-sm);
		color: var(--ink);
		background: var(--paper);
		border: 1px solid var(--rule-soft);
		border-radius: var(--r-sm);
		padding: 3px 6px;
	}
	.actions {
		margin-top: 8px;
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.row-error {
		margin: 6px 0 0;
		font-size: var(--text-xs);
		color: var(--err);
	}
	.elicitation-error {
		margin: 8px 0 0;
		padding: 6px 10px;
		border-left: 3px solid var(--err);
		border-radius: var(--r-sm);
		background: var(--accent-wash);
		color: var(--err);
		font-size: var(--text-xs);
	}
</style>
