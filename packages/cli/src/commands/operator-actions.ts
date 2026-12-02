/**
 * `boundctl sync-reconnect` (#377) and `boundctl catalog-refresh` (#372): thin
 * HTTP clients for the operator actions on the local web API. Both POST to the
 * running daemon's `/api/status/*` routes, so the daemon keeps serving boundless
 * and web sessions while the hub socket cycles or the catalog re-resolves.
 */

const DEFAULT_URL = "http://localhost:3001";

export interface OperatorActionArgs {
	url?: string;
}

interface PostResult {
	status: number;
	body: unknown;
	/** Whether the response body parsed as JSON. */
	json: boolean;
}

async function post(baseUrl: string, path: string): Promise<PostResult> {
	let response: Response;
	try {
		response = await fetch(`${baseUrl}${path}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{}",
		});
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

function errorDetail(body: unknown): string {
	const b = (body ?? {}) as { error?: string; details?: string };
	return b.details ? `${b.error ?? "error"}: ${b.details}` : (b.error ?? "Unknown error");
}

/**
 * A non-JSON 404 means the route itself is missing: the API answers every
 * known route with JSON, so the running daemon predates the endpoint.
 */
export const STALE_DAEMON_HINT =
	"The running bound daemon may predate this endpoint; restart it once from the upgraded build.";

function failureMessage(prefix: string, result: PostResult): string {
	const base = `${prefix} (HTTP ${result.status}): ${errorDetail(result.body)}`;
	return result.status === 404 && !result.json ? `${base}. ${STALE_DAEMON_HINT}` : base;
}

const RECONNECT_MESSAGES: Record<string, string> = {
	cycling:
		"Hub connection closing; reconnecting now. The new session re-drains the changelog and runs a backfill.",
	dialing: "No hub socket was open; reconnect backoff cancelled and a dial started now.",
	in_progress: "A reconnect is already in progress; no new connection was started.",
};

export async function runSyncReconnect(args: OperatorActionArgs): Promise<void> {
	const baseUrl = args.url || DEFAULT_URL;
	const outcome = await post(baseUrl, "/api/status/sync-reconnect");
	const { status, body } = outcome;
	if (status !== 202) {
		throw new Error(failureMessage("Sync reconnect failed", outcome));
	}
	const result = (body as { result?: string }).result ?? "unknown";
	console.log(RECONNECT_MESSAGES[result] ?? `Sync reconnect: ${result}`);
	console.log("Run `boundctl sync-status` to confirm last_received advances.");
}

export async function runCatalogRefresh(args: OperatorActionArgs): Promise<void> {
	const baseUrl = args.url || DEFAULT_URL;
	const outcome = await post(baseUrl, "/api/status/catalog-refresh");
	const { status, body } = outcome;
	if (status !== 200) {
		throw new Error(failureMessage("models.dev refresh failed", outcome));
	}
	const result = body as { status: string; fetched_at: string | null; not_ready: string[] };
	console.log(`models.dev refresh: ${result.status}`);
	console.log(`Snapshot fetched at: ${result.fetched_at ?? "never"}`);
	if (result.not_ready.length === 0) {
		console.log("All backends ready.");
	} else {
		console.log(`Still unready (${result.not_ready.length}):`);
		for (const id of result.not_ready) console.log(`  ${id}`);
	}
	if (result.status === "error" || result.status === "stopped") {
		throw new Error(
			result.status === "error"
				? "models.dev fetch failed; the readiness gate re-ran against the cached snapshot"
				: "bound is shutting down; no refresh ran",
		);
	}
}
