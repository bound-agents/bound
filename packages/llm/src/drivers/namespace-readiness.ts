import type { Logger } from "@bound/shared";
import type { DiscoveredModel } from "../catalog/discovery";
import type {
	BackendCapabilities,
	BackendConfig,
	BackendReadiness,
	LLMBackend,
	ModelDescriptor,
	ModelRegistrar,
} from "../types";

/** Retry/backoff caps for the background namespace lineup fetch. */
const LINEUP_RETRY_BASE_MS = 1000;
const LINEUP_RETRY_MAX_MS = 60_000;
/**
 * Longest a pending first fetch keeps the inventory "still loading" (#667).
 * Past it, a hung fetch no longer defers unknown-model verdicts.
 */
export const LINEUP_SETTLE_GRACE_MS = 30_000;

/** Per-model override entry (camelCase, from `toRouterConfig`). */
export type NamespaceModelOverride = NonNullable<BackendConfig["modelOverrides"]>[string];

/** One routable model a namespace lineup fetch produced. */
export interface NamespaceLineupEntry {
	/** Raw provider model id; expanded backend ids are `${namespaceId}-${id}`. */
	id: string;
	/** Discovery row for this model, preserved on the expanded descriptor. */
	discovered: DiscoveredModel;
}

export interface NamespaceLineupReadinessDeps<E extends NamespaceLineupEntry> {
	/** Provider tag used in log lines (`${providerName} lineup ready`). */
	providerName: string;
	/** Namespace config id; expanded ids are `${namespaceId}-${providerModelId}`. */
	namespaceId: string;
	/** Fetch the lineup, or throw. An empty (post-`include`) result retries. */
	loadLineup: (signal: AbortSignal) => Promise<E[]>;
	/** Keep only routable entries; the rest are dropped before the empty check. */
	include?: (entry: E) => boolean;
	/** Registrar provider key. Defaults to `namespaceId`. */
	registrationKey?: string;
	/** Replaces {@link buildNamespaceDescriptor} for providers with their own capability rules. */
	buildDescriptor?: (entry: E) => ModelDescriptor;
	/** Build the concrete per-model backend; `contextWindow` is 0 when unresolved. */
	buildPerModelBackend: (entry: E, contextWindow: number) => LLMBackend;
	/** Per-model overrides keyed by provider model id. */
	modelOverrides?: Record<string, NamespaceModelOverride>;
	/** `prompt_caching` when no override sets it. Defaults to false. */
	defaultPromptCaching?: boolean;
	logger?: Logger;
	/** First retry delay; doubles per attempt up to `retryMaxMs`. */
	retryBaseMs?: number;
	retryMaxMs?: number;
	/** Startup grace before an unfinished first fetch counts as settled. */
	settleGraceMs?: number;
}

/**
 * Build the registrar descriptor for one expanded namespace model. Context
 * window and prompt caching honor the per-model override first; vision,
 * reasoning, and max context come from the discovery row.
 */
export function buildNamespaceDescriptor(params: {
	namespaceId: string;
	entry: NamespaceLineupEntry;
	override?: NamespaceModelOverride;
	defaultPromptCaching?: boolean;
}): ModelDescriptor {
	const { namespaceId, entry, override } = params;
	const discovered = entry.discovered;
	const caps = discovered.capabilities;
	const maxContext = override?.contextWindow ?? caps?.max_context;
	const decision = caps?.modality === "decision";
	const capabilities: BackendCapabilities = {
		streaming: !decision,
		tool_use: decision ? false : (caps?.tool_use ?? true),
		system_prompt: !decision,
		prompt_caching: decision
			? false
			: (override?.promptCaching ?? params.defaultPromptCaching ?? false),
		vision: caps?.vision ?? false,
		extended_thinking: decision ? false : (caps?.reasoning?.supported ?? false),
		...(maxContext !== undefined && { max_context: maxContext }),
		...(decision && { modality: "decision" as const }),
	};
	const maxOutputTokens = override?.maxOutputTokens ?? discovered.maxOutputTokens;
	return {
		id: `${namespaceId}-${entry.id}`,
		providerModelId: entry.id,
		discovered,
		capabilities,
		...(override?.logicalModel !== undefined && { logicalModel: override.logicalModel }),
		...(maxOutputTokens !== undefined && { maxOutputTokens }),
	};
}

/**
 * Readiness handle for a self-configuring namespace (catalog §2.1). Fetches the
 * provider lineup and registers one concrete backend per model. A failed or
 * empty fetch retries with capped exponential backoff; `dispose()` aborts the
 * in-flight fetch and turns any later result into a no-op. Discovery counts as
 * settled after the first fetch attempt finishes or the startup grace window
 * elapses, whichever comes first, so a provider that never succeeds cannot
 * keep the inventory "still loading" forever (#667).
 */
export class NamespaceLineupReadiness<E extends NamespaceLineupEntry> implements BackendReadiness {
	private ready = false;
	private settled = false;
	private disposed = false;
	private pendingRetry?: ReturnType<typeof setTimeout>;
	private settleTimer?: ReturnType<typeof setTimeout>;
	private readonly controller = new AbortController();
	private readonly retryBaseMs: number;
	private readonly retryMaxMs: number;
	private readonly settleGraceMs: number;

	constructor(private readonly deps: NamespaceLineupReadinessDeps<E>) {
		this.retryBaseMs = deps.retryBaseMs ?? LINEUP_RETRY_BASE_MS;
		this.retryMaxMs = deps.retryMaxMs ?? LINEUP_RETRY_MAX_MS;
		this.settleGraceMs = deps.settleGraceMs ?? LINEUP_SETTLE_GRACE_MS;
	}

	isReady(): boolean {
		return this.ready;
	}

	isSettled(): boolean {
		return this.ready || this.settled;
	}

	dispose(): void {
		this.disposed = true;
		if (this.pendingRetry !== undefined) clearTimeout(this.pendingRetry);
		this.pendingRetry = undefined;
		this.clearSettleTimer();
		this.controller.abort();
	}

	start(registrar: ModelRegistrar): void {
		if (!this.settled && this.settleTimer === undefined) {
			this.settleTimer = setTimeout(() => this.markSettled(), this.settleGraceMs);
			(this.settleTimer as { unref?: () => void }).unref?.();
		}
		void this.runFetchLoop(registrar);
	}

	private markSettled(): void {
		this.settled = true;
		this.clearSettleTimer();
	}

	private clearSettleTimer(): void {
		if (this.settleTimer !== undefined) clearTimeout(this.settleTimer);
		this.settleTimer = undefined;
	}

	private async runFetchLoop(registrar: ModelRegistrar): Promise<void> {
		const name = this.deps.providerName;
		let attempt = 0;
		while (!this.disposed) {
			let entries: E[] = [];
			try {
				entries = await this.deps.loadLineup(this.controller.signal);
				const include = this.deps.include;
				if (include) entries = entries.filter((entry) => include(entry));
			} catch (error) {
				if (this.disposed) return;
				this.deps.logger?.warn?.(`${name} lineup fetch failed; retrying`, {
					error: error instanceof Error ? error.message : String(error),
				});
				entries = [];
			}
			if (this.disposed) return;

			if (entries.length > 0) {
				const models = this.buildEntries(entries);
				if (this.disposed) return; // re-check just before the live-router write
				this.ready = true;
				this.markSettled();
				registrar.register(this.deps.registrationKey ?? this.deps.namespaceId, models);
				this.deps.logger?.info?.(`${name} lineup ready`, { models: models.length });
				return;
			}

			// The first attempt finished without a lineup: discovery has settled, so a
			// model still missing is unknown for real while retries continue.
			this.markSettled();
			attempt++;
			const delay = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** (attempt - 1));
			this.deps.logger?.warn?.(`${name} lineup empty; retrying`, { attempt, delayMs: delay });
			await new Promise<void>((resolve) => {
				this.pendingRetry = setTimeout(resolve, delay);
			});
			this.pendingRetry = undefined;
		}
	}

	private buildEntries(entries: E[]): Array<{ descriptor: ModelDescriptor; backend: LLMBackend }> {
		return entries.map((entry) => {
			const descriptor =
				this.deps.buildDescriptor?.(entry) ??
				buildNamespaceDescriptor({
					namespaceId: this.deps.namespaceId,
					entry,
					override: this.deps.modelOverrides?.[entry.id],
					...(this.deps.defaultPromptCaching !== undefined && {
						defaultPromptCaching: this.deps.defaultPromptCaching,
					}),
				});
			return {
				descriptor,
				backend: this.deps.buildPerModelBackend(entry, descriptor.capabilities.max_context ?? 0),
			};
		});
	}
}

/** Wrap a discovery list as lineup entries keyed by provider model id. */
export function lineupFromDiscovered(models: DiscoveredModel[]): NamespaceLineupEntry[] {
	return models
		.filter((m) => m.providerModelId.length > 0)
		.map((m) => ({ id: m.providerModelId, discovered: m }));
}
