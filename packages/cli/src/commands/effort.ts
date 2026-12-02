/**
 * `boundctl effort`: thin HTTP client over the running daemon's
 * `/api/routing/cluster-defaults` route for the runtime reasoning-effort rows
 * (`routing.default_effort`, `routing.model_efforts`). The rows are synced
 * `cluster_config`, so an edit on any host reaches every executing host's next
 * inference without a restart.
 */

import { isReasoningEffortLevel, REASONING_EFFORT_LEVELS } from "@bound/shared";
import { STALE_DAEMON_HINT } from "./operator-actions.js";

const DEFAULT_URL = "http://localhost:3001";
const ROUTE = "/api/routing/cluster-defaults";

export interface EffortArgs {
	url?: string;
	/** Logical model to target; omitted targets the cluster default. */
	model?: string;
}

interface Response {
	status: number;
	body: unknown;
	json: boolean;
}

async function request(baseUrl: string, init?: RequestInit): Promise<Response> {
	let response: globalThis.Response;
	try {
		response = await fetch(`${baseUrl}${ROUTE}`, init);
	} catch (cause) {
		throw new Error(`Cannot reach bound at ${baseUrl}. Is it running?`, { cause });
	}
	const text = await response.text().catch(() => "");
	try {
		return { status: response.status, body: JSON.parse(text), json: true };
	} catch {
		return { status: response.status, body: {}, json: false };
	}
}

function failure(prefix: string, result: Response): Error {
	const b = (result.body ?? {}) as { error?: string; details?: string };
	const detail = b.details ? `${b.error ?? "error"}: ${b.details}` : (b.error ?? "Unknown error");
	const base = `${prefix} (HTTP ${result.status}): ${detail}`;
	return new Error(result.status === 404 && !result.json ? `${base}. ${STALE_DAEMON_HINT}` : base);
}

async function put(baseUrl: string, payload: Record<string, unknown>, prefix: string) {
	const result = await request(baseUrl, {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(payload),
	});
	if (result.status !== 200) throw failure(prefix, result);
}

export async function runEffortShow(args: EffortArgs): Promise<void> {
	const baseUrl = args.url || DEFAULT_URL;
	const result = await request(baseUrl);
	if (result.status !== 200) throw failure("Reading effort controls failed", result);
	const body = result.body as {
		default_effort?: string | null;
		model_efforts?: Record<string, string>;
	};
	if (!("default_effort" in body)) {
		throw new Error(
			`The running bound daemon does not report effort controls. ${STALE_DAEMON_HINT}`,
		);
	}
	console.log(`Cluster default effort: ${body.default_effort ?? "(unset)"}`);
	const entries = Object.entries(body.model_efforts ?? {}).sort(([a], [b]) => a.localeCompare(b));
	if (entries.length === 0) {
		console.log("Per-model efforts: (none)");
	} else {
		console.log("Per-model efforts:");
		for (const [model, effort] of entries) console.log(`  ${model}: ${effort}`);
	}
	console.log(
		"Precedence: explicit invocation > per-model > cluster default > model_backends effort.",
	);
}

export async function runEffortSet(args: EffortArgs & { level: string }): Promise<void> {
	if (!isReasoningEffortLevel(args.level)) {
		throw new Error(
			`Invalid effort "${args.level}". Use one of: ${REASONING_EFFORT_LEVELS.join(", ")}`,
		);
	}
	const baseUrl = args.url || DEFAULT_URL;
	if (args.model !== undefined) {
		await put(baseUrl, { model_efforts: { [args.model]: args.level } }, "Setting effort failed");
		console.log(`Effort for ${args.model}: ${args.level}`);
	} else {
		await put(baseUrl, { default_effort: args.level }, "Setting effort failed");
		console.log(`Cluster default effort: ${args.level}`);
	}
}

export async function runEffortClear(args: EffortArgs): Promise<void> {
	const baseUrl = args.url || DEFAULT_URL;
	if (args.model !== undefined) {
		await put(baseUrl, { model_efforts: { [args.model]: null } }, "Clearing effort failed");
		console.log(`Effort for ${args.model}: cleared`);
	} else {
		await put(baseUrl, { default_effort: null }, "Clearing effort failed");
		console.log("Cluster default effort: cleared");
	}
}
