/**
 * Thinking-signature binding recovery for Anthropic Messages routes (#650).
 *
 * Anthropic binds each signed `thinking` block to the exact prefix that
 * produced it. Bound legitimately rewrites earlier context between turns
 * (telescoping folds, volatile-context refreshes, offload pointers), so the
 * prefix before a replayed block routinely differs from the one it was minted
 * against. Without a binding control the provider rejects the whole request:
 * "Invalid `signature` in `thinking` block. The block is bound to a different
 * conversation."
 *
 * Two layers handle it:
 *   1. Every request to a Claude route asks the provider to drop a mismatched
 *      block instead of failing (`thinking.block_binding.prefix_mismatch_behavior:
 *      "drop_block"` plus the `thinking-binding-controls-2026-08-01` beta). A
 *      route that rejects the beta or the field is remembered per route and
 *      stops receiving it.
 *   2. When the signature rejection still arrives (a route without binding
 *      controls), the attempt is reissued ONCE with every replayed thinking
 *      block removed. The rejection never reaches route-health.
 *
 * State is local and in-memory; a fresh process re-learns.
 */

import { walkErrorChain } from "./cache-field-recovery";

/** The `anthropic-beta` value that enables `thinking.block_binding`. */
export const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";

/** Wire value for `thinking.block_binding` on every Claude request. */
export const THINKING_BLOCK_BINDING_WIRE = { prefix_mismatch_behavior: "drop_block" } as const;

function collect(err: unknown): { statusCode?: number; text: string } {
	let statusCode: number | undefined;
	const texts: string[] = [];
	for (const node of walkErrorChain(err)) {
		const e = node as {
			statusCode?: number;
			status?: number;
			$metadata?: { httpStatusCode?: number };
			message?: unknown;
			responseBody?: unknown;
		};
		statusCode = statusCode ?? e.statusCode ?? e.status ?? e.$metadata?.httpStatusCode;
		if (typeof e.message === "string") texts.push(e.message);
		if (typeof e.responseBody === "string") texts.push(e.responseBody);
	}
	return { statusCode, text: texts.join(" ") };
}

const SIGNATURE_BINDING_RE =
	/invalid\s+`?signature`?\s+in\s+`?thinking`?\s+block|bound to a different conversation/i;

/**
 * True when the provider rejected a replayed thinking block whose signature no
 * longer matches its prefix. A 400 only (an unknown status is accepted when the
 * text matches, since some SDK wrappers drop it); 5xx/429 are transport failures.
 */
export function isThinkingSignatureBindingRejection(err: unknown): boolean {
	const { statusCode, text } = collect(err);
	if (statusCode !== undefined && statusCode !== 400) return false;
	return SIGNATURE_BINDING_RE.test(text);
}

/**
 * True when the provider rejected the binding control itself (unknown beta or
 * unknown `block_binding` field). The signature rejection names both the beta
 * and the field in its remedy text, so it is excluded first.
 */
export function isThinkingBindingControlRejection(err: unknown): boolean {
	const { statusCode, text } = collect(err);
	if (statusCode !== 400) return false;
	if (SIGNATURE_BINDING_RE.test(text)) return false;
	const lower = text.toLowerCase();
	return lower.includes(THINKING_BINDING_BETA) || lower.includes("block_binding");
}

/** Per-route memory of routes that rejected the binding control. */
export class ThinkingBindingState {
	private readonly rejected = new Set<string>();

	controlsSupported(routeId: string): boolean {
		return !this.rejected.has(routeId);
	}

	markControlsRejected(routeId: string): void {
		this.rejected.add(routeId);
	}
}

/** Shape of one attempt under {@link withThinkingBindingRecovery}. */
export interface ThinkingBindingAttempt {
	/** Send `thinking.block_binding` + the binding beta on this attempt. */
	controls: boolean;
	/** Remove every replayed thinking block from the request history. */
	stripThinking: boolean;
}

export interface WithThinkingBindingRecoveryOptions<T> {
	routeId: string;
	state: ThinkingBindingState;
	/** False when the target cannot carry binding controls at all (non-Claude). */
	controlsApplicable: boolean;
	/** Chunks that do not count as delivered content (a retry stays legal after them). */
	isNonContent?: (chunk: T) => boolean;
	onRecover?: (reason: "controls-rejected" | "signature-rejected") => void;
	run: (attempt: ThinkingBindingAttempt) => AsyncIterable<T>;
}

/**
 * Run a streaming attempt with binding controls, recovering from a rejected
 * control (resend without it, remembered per route) and from a signature
 * rejection (resend once with replayed thinking stripped). No retry happens
 * after content has been yielded, and each recovery fires at most once.
 */
export async function* withThinkingBindingRecovery<T>(
	opts: WithThinkingBindingRecoveryOptions<T>,
): AsyncIterable<T> {
	let attempt: ThinkingBindingAttempt = {
		controls: opts.controlsApplicable && opts.state.controlsSupported(opts.routeId),
		stripThinking: false,
	};
	for (;;) {
		let delivered = false;
		try {
			for await (const chunk of opts.run(attempt)) {
				if (!opts.isNonContent?.(chunk)) delivered = true;
				yield chunk;
			}
			return;
		} catch (err) {
			if (delivered) throw err;
			if (attempt.controls && isThinkingBindingControlRejection(err)) {
				opts.state.markControlsRejected(opts.routeId);
				opts.onRecover?.("controls-rejected");
				attempt = { ...attempt, controls: false };
				continue;
			}
			if (!attempt.stripThinking && isThinkingSignatureBindingRejection(err)) {
				opts.onRecover?.("signature-rejected");
				attempt = { ...attempt, stripThinking: true };
				continue;
			}
			throw err;
		}
	}
}
