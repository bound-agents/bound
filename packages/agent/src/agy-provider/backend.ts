/**
 * The Antigravity route's backend for one-off calls
 * (2026-12-29-antigravity-external-turns.md §4.5, R-ET9–R-ET17, R-ET26, R-ET28).
 *
 * A one-off call uses the existing backend interface: one request, one
 * response stream. Each call runs in print mode in an ephemeral layer of its
 * own (`runAgyOneOff`), which takes an owner-only copy of the login among its
 * files. The route is `external` (R-ET1), so routing never sends it a loop's
 * tools, a caller's tools, or a decision call (R-ET20, R-ET21); an image or a
 * tool definition that still arrives is refused before anything starts
 * (R-ET14). Outcomes map to the errors Bound's route rules already classify
 * (R-ET17); a failure also asks for a quota reading (R-ET28).
 */
import {
	type BackendCapabilities,
	type BackendConfig,
	type ChatParams,
	type DriverFallbackSupport,
	type LLMBackend,
	LLMError,
	type StreamChunk,
} from "@bound/llm";
import type { AgyHarnessGuest } from "../agy-guest/guest";
import { type AgyLoginController, AgySignedOutError } from "../agy-login/login";
import { agyRedactionSecrets, redactAgySecrets } from "../agy-turn/redactor";
import type { AgyAvailability, AgyQuotaPoller } from "./availability";
import { agyOneOffError, planAgyOneOff, runAgyOneOff } from "./one-off";

export const AGY_ANTIGRAVITY_PROVIDER = "antigravity";
/** Longest a one-off call may take, harness start included. */
const AGY_ONE_OFF_TIMEOUT_MS = 10 * 60_000;

/** The router config of one Antigravity model's route; never read from user configuration. */
export function agyBackendConfig(id: string, model: string): BackendConfig {
	return { id, provider: AGY_ANTIGRAVITY_PROVIDER, model, turnMode: "external" };
}

export interface AgyOneOffBackendOptions {
	/** The harness's model ID (R-ET27). */
	model: string;
	guest: Pick<AgyHarnessGuest, "startHarness" | "endNamespace">;
	login: Pick<AgyLoginController, "oneOffLoginFiles">;
	quota: Pick<AgyQuotaPoller, "onFailure">;
	/** The digest check of the guest's binary, e.g. `() => verifyAgyBinary(exec)` (R-ET26). */
	verify: () => Promise<AgyAvailability>;
	contextWindow?: number;
	timeoutMs?: number;
}

export class AgyOneOffBackend implements LLMBackend {
	readonly turnMode = "external" as const;
	/** A settled check: a match, or a real mismatch. A transient failure is never kept. */
	private availability: AgyAvailability | null = null;
	private checking: Promise<AgyAvailability> | null = null;

	constructor(private readonly options: AgyOneOffBackendOptions) {}

	capabilities(): BackendCapabilities {
		return {
			streaming: true,
			tool_use: false,
			system_prompt: true,
			prompt_caching: false,
			vision: false,
			extended_thinking: false,
			...(this.options.contextWindow !== undefined && { max_context: this.options.contextWindow }),
			modality: "chat",
		};
	}

	fallbackSupport(): DriverFallbackSupport {
		// The harness has no refusal-fallback protocol; a refusal walks the loop host's router.
		return {
			server_side_auto: false,
			publishes_allowed_targets: false,
			supports_fallback_credit: false,
		};
	}

	/** The digest check, kept once it gave a real answer; a failed check runs again next call (R-ET26). */
	private async checkAvailability(): Promise<AgyAvailability> {
		if (this.availability) return this.availability;
		if (!this.checking) {
			const run = (async () => {
				let result: AgyAvailability;
				try {
					result = await this.options.verify();
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					result = {
						available: false,
						reason: `could not check the agy binary: ${message}`,
						transient: true,
					};
				}
				if (result.available || result.transient !== true) this.availability = result;
				return result;
			})();
			this.checking = run;
			void run.finally(() => {
				if (this.checking === run) this.checking = null;
			});
		}
		return this.checking;
	}

	async *chat(params: ChatParams): AsyncIterable<StreamChunk> {
		const request = {
			model: this.options.model,
			...(params.system !== undefined && { system: params.system }),
			messages: params.messages,
			...(params.tools !== undefined && { tools: params.tools }),
			...(params.outputSchema !== undefined && { outputSchema: params.outputSchema }),
		};
		// An image or tool definitions are refused before the login is read (R-ET14).
		planAgyOneOff(request);
		if (params.signal?.aborted) throw agyOneOffError({ kind: "cancelled" });

		const availability = await this.checkAvailability();
		if (!availability.available) {
			throw new LLMError(
				`Antigravity is unavailable: ${availability.reason}`,
				AGY_ANTIGRAVITY_PROVIDER,
				503,
			);
		}

		let login: ReturnType<AgyLoginController["oneOffLoginFiles"]>;
		try {
			login = this.options.login.oneOffLoginFiles();
		} catch (error) {
			if (error instanceof AgySignedOutError) {
				throw new LLMError(error.message, AGY_ANTIGRAVITY_PROVIDER, 401);
			}
			throw error;
		}
		// Login values never leave in the answer (R-ET170).
		const secrets = agyRedactionSecrets({
			bridgeToken: null,
			loginFiles: login.files.map((f) =>
				f.encoding === "base64" ? Buffer.from(f.content, "base64").toString("utf8") : f.content,
			),
		});

		let outcome: Awaited<ReturnType<typeof runAgyOneOff>>;
		try {
			outcome = await runAgyOneOff(
				this.options.guest,
				{
					...request,
					files: login.files,
					// A sign-out or leadership loss while the start waited sends no prompt.
					afterStart: login.verify,
					timeoutMs: this.options.timeoutMs ?? AGY_ONE_OFF_TIMEOUT_MS,
					...(params.signal !== undefined && { signal: params.signal }),
				},
				() => this.options.quota.onFailure(),
			);
		} catch (error) {
			if (error instanceof AgySignedOutError) {
				throw new LLMError(error.message, AGY_ANTIGRAVITY_PROVIDER, 401);
			}
			throw error;
		}
		if (outcome.kind !== "completed") throw agyOneOffError(outcome);

		const structured = outcome.structured !== null && outcome.structured !== undefined;
		const text =
			structured && (params.outputSchema !== undefined || outcome.text.trim() === "")
				? JSON.stringify(outcome.structured)
				: outcome.text;
		yield { type: "text", content: redactAgySecrets(text, secrets) };
		const usage = outcome.usage;
		yield {
			type: "done",
			usage: usage
				? {
						input_tokens: usage.input,
						output_tokens: usage.output,
						cache_read_tokens: usage.cacheRead,
						// The harness reports no cache writes.
						cache_write_tokens: null,
						estimated: false,
					}
				: {
						input_tokens: 0,
						output_tokens: 0,
						cache_read_tokens: null,
						cache_write_tokens: null,
						estimated: true,
					},
			finish_reason: outcome.finish,
		};
	}
}
