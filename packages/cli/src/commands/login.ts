// `bound login --chatgpt` — the "Sign in with ChatGPT" browser flow.
//
// Runs the OAuth 2.0 Authorization Code + PKCE dance against auth.openai.com,
// captures the loopback redirect on port 1455, exchanges the code for tokens,
// and persists a bound-owned token store. The auth core (packages/llm) owns the
// pure crypto/HTTP; this command owns the impure edges — binding the local
// callback server, opening the browser, and file placement.
//
// The store is bound-owned (config/chatgpt-auth.json, or `--token-store-path`). It is deliberately NOT
// seeded from ~/.codex/auth.json: OpenAI rotates the refresh token on each
// refresh and invalidates the prior one, so two tools sharing a single refresh
// lineage would take turns logging each other out. bound gets its own lineage
// via the browser flow.

import { spawn } from "node:child_process";
import {
	type AuthCoreDeps,
	buildAuthorizeUrl,
	CHATGPT_OAUTH_REDIRECT_URI,
	type CopilotTokens,
	exchangeCodeForTokens,
	extractIdClaims,
	FileCopilotTokenStore,
	FileTokenStore,
	fetchAccountInfo,
	generatePkce,
	generateState,
	pollDeviceToken,
	resolveTokenStorePath,
	startDeviceFlow,
} from "@bound/llm";

export interface LoginArgs {
	chatgpt?: boolean;
	copilot?: boolean;
	/** `bound login --challenge <id>`: claim a previously-raised MCP OAuth challenge (R-MO27e). */
	challenge?: string;
	/** `bound login --mcp <server>`: raise-and-resolve an MCP server's challenge for warm-up (R-MO27e). */
	mcp?: string;
	/**
	 * `bound login --backend <id> [--host <host>]` (#448): sign in a declared
	 * OAuth backend THROUGH the running local daemon, on this host or on the
	 * cluster peer that declares it. The owner keeps its tokens.
	 */
	backend?: string;
	/** `--host`: name or site id of the host that declares `--backend`. */
	host?: string;
	configDir?: string;
	/**
	 * `bound login --token-store-path <path>`: write the tokens to this file
	 * instead of the provider default, so a second account can live beside the
	 * first. Relative paths resolve against `configDir`, the same way the
	 * backend's `token_store_path` does at `bound start`.
	 */
	tokenStorePath?: string;
	/** Injectable for tests — defaults to opening the OS browser. */
	openBrowser?: (url: string) => void;
	/** Injectable for tests — the daemon base URL (defaults to the local web router). */
	daemonUrl?: string;
	/** Injectable for tests — fetch against the daemon (and the token endpoint). */
	fetchImpl?: typeof fetch;
	/**
	 * Injectable for tests — the loopback callback port. Production binds the
	 * fixed {@link CALLBACK_PORT} the registered redirect_uri names; tests pass
	 * `0` to let the OS assign a free ephemeral port and avoid collisions.
	 */
	callbackPort?: number;
	/**
	 * Injectable for tests — resolves once the callback server is listening, with
	 * the actually-bound port. Lets a test drive the redirect without racing the
	 * server's bind. Production leaves this unset.
	 */
	onCallbackListening?: (port: number) => void;
	/** Injectable for tests — reads one pasted line (the redirect URL) from the terminal. */
	readLine?: (prompt: string) => Promise<string>;
	/** Injectable for tests — delay between `--backend` status polls (default 2s). */
	pollIntervalMs?: number;
}

/** The loopback callback binds this host:port; must match the registered redirect_uri. */
const CALLBACK_PORT = 1455;
const CALLBACK_PATH = "/auth/callback";

/** Default bound-owned ChatGPT token store location, a sibling of the other config files. */
export function defaultTokenStorePath(configDir: string): string {
	return resolveTokenStorePath(configDir, "chatgpt-oauth");
}

/**
 * Closing hint after a successful login. A custom store path has to be named on
 * the backend, or `bound start` reads the provider default instead.
 */
function backendHint(
	provider: "chatgpt-oauth" | "github-copilot",
	args: LoginArgs,
	storePath: string,
): string {
	if (args.tokenStorePath) {
		return `Add \`token_store_path: "${storePath}"\` to the backend with \`provider: "${provider}"\` in config/model_backends.js.`;
	}
	return `Add a backend with \`provider: "${provider}"\` to config/model_backends.js to use it.`;
}

/**
 * Open a URL in the default browser, best-effort per platform. Skipped when
 * `BOUND_NO_BROWSER=1` (set by the test preload so the default-opener path can
 * be exercised without launching a real browser); the URL is printed either way.
 */
export function openInBrowser(url: string, spawnImpl: typeof spawn = spawn): void {
	if (process.env.BOUND_NO_BROWSER === "1") return;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return;
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return;
	const platform = process.platform;
	const cmd = platform === "darwin" ? "open" : platform === "win32" ? "rundll32.exe" : "xdg-open";
	const args = platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
	try {
		const child = spawnImpl(cmd, args, { stdio: "ignore", detached: true });
		child.on("error", () => {
			/* fall through to the printed URL */
		});
		child.unref();
	} catch {
		/* the URL is always printed as a fallback */
	}
}

/**
 * Wait for the OAuth redirect on the loopback callback, verifying `state`.
 * Resolves with the authorization code. Uses Bun.serve on the fixed port the
 * redirect_uri names; rejects if that port is already bound (a stale server or
 * another login already running).
 */
function awaitCallback(
	expectedState: string,
	port: number,
	onListening?: (boundPort: number) => void,
): Promise<string> {
	return new Promise((resolvePromise, reject) => {
		let server: ReturnType<typeof Bun.serve> | undefined;
		const timeout = setTimeout(
			() => {
				server?.stop(true);
				reject(new Error("timed out waiting for the browser redirect (5 min)"));
			},
			5 * 60 * 1000,
		);
		try {
			server = Bun.serve({
				port,
				hostname: "localhost",
				fetch(req) {
					const url = new URL(req.url);
					if (url.pathname !== CALLBACK_PATH) {
						return new Response("not found", { status: 404 });
					}
					const code = url.searchParams.get("code");
					const state = url.searchParams.get("state");
					const errorParam = url.searchParams.get("error");
					if (errorParam) {
						clearTimeout(timeout);
						queueMicrotask(() => server?.stop(true));
						reject(new Error(`authorization failed: ${errorParam}`));
						return new Response(`Login failed: ${errorParam}. You can close this tab.`, {
							status: 400,
						});
					}
					if (!code || state !== expectedState) {
						clearTimeout(timeout);
						queueMicrotask(() => server?.stop(true));
						reject(new Error("callback missing code or state mismatch (possible CSRF)"));
						return new Response("Invalid callback. You can close this tab.", { status: 400 });
					}
					clearTimeout(timeout);
					queueMicrotask(() => server?.stop(true));
					resolvePromise(code);
					return new Response(
						"Signed in to ChatGPT for bound. You can close this tab and return to the terminal.",
						{ headers: { "content-type": "text/plain" } },
					);
				},
			});
			if (onListening && server.port != null) onListening(server.port);
		} catch (e) {
			clearTimeout(timeout);
			reject(
				new Error(
					`could not bind the loopback callback on localhost:${CALLBACK_PORT} — is a Codex login or another bound login already running? (${e instanceof Error ? e.message : String(e)})`,
				),
			);
		}
	});
}

export async function runLogin(args: LoginArgs): Promise<void> {
	// MCP OAuth challenge resolution (R-MO27e/R-MO28): `bound login --challenge <id>`
	// or `bound login --mcp <server>`. Both act THROUGH a running local daemon —
	// the daemon reads the synced challenge, its web router serves the canonical
	// callback (R-MO27), and its sync process writes and transfers the durable_work
	// handoff. A bare CLI on a daemon-less machine cannot resolve a challenge.
	if (args.challenge || args.mcp) {
		await runMcpLogin(args);
		return;
	}
	if (args.backend) {
		await runBackendLogin(args);
		return;
	}
	if (args.copilot) {
		await runCopilotLogin(args);
		return;
	}
	if (!args.chatgpt) {
		console.error(
			"Usage:\n" +
				"  bound login --chatgpt [--token-store-path <path>] [--config-dir <dir>]\n" +
				"  bound login --copilot [--token-store-path <path>] [--config-dir <dir>]\n" +
				"  bound login --challenge <id> [--url <daemon>]\n" +
				"  bound login --mcp <server> [--url <daemon>]\n" +
				"  bound login --backend <id> [--host <host>] [--url <daemon>]",
		);
		process.exit(1);
	}
	const configDir = args.configDir || "config";
	const storePath = resolveTokenStorePath(configDir, "chatgpt-oauth", args.tokenStorePath);
	const store = new FileTokenStore(storePath);

	// Full browser flow.
	const pkce = generatePkce();
	const state = generateState();
	const authorizeUrl = buildAuthorizeUrl({ pkce, state });

	const callbackPromise = awaitCallback(
		state,
		args.callbackPort ?? CALLBACK_PORT,
		args.onCallbackListening,
	);

	console.log("Opening your browser to sign in with ChatGPT…");
	console.log(`If it doesn't open, visit this URL:\n\n  ${authorizeUrl}\n`);
	console.log(`Waiting for the redirect to ${CHATGPT_OAUTH_REDIRECT_URI} …`);
	(args.openBrowser ?? openInBrowser)(authorizeUrl);

	const code = await callbackPromise;
	const tokens = await exchangeCodeForTokens(
		{ fetch: args.fetchImpl ?? globalThis.fetch },
		{
			code,
			codeVerifier: pkce.verifier,
		},
	);
	await store.save(tokens);
	console.log(`\nSigned in. Tokens saved to ${storePath}`);
	console.log(`Account: ${extractIdClaims(tokens.idToken).email ?? tokens.accountId}`);
	console.log(backendHint("chatgpt-oauth", args, storePath));
}

/**
 * Default daemon web-router base (WEB_PORT, loopback). The CLI acts through the
 * daemon: it serves the canonical callback and transfers the handoff (R-MO27e).
 */
const DEFAULT_DAEMON_URL = "http://localhost:3001";

/**
 * `bound login --challenge <id>` / `--mcp <server>` (R-MO27e/R-MO28). REQUIRES a
 * running local daemon: the CLI verifies the daemon is reachable, then hands the
 * resolution to it. The daemon reads the synced challenge, its in-process
 * resolver mints the per-attempt authorize URL, its web router catches the
 * loopback callback (R-MO27), and its sync process writes and transfers the
 * durable_work handoff to the owning host. A bare CLI on a daemon-less machine
 * cannot resolve a challenge — it errors actionably.
 *
 * PKCE/state primitives are reused from the generalized `@bound/llm` auth-core
 * (generatePkce/generateState), NOT the hardcoded port-1455 chatgpt listener
 * (R-MO28): the resolver, not the CLI, binds the callback.
 */
export async function runMcpLogin(args: LoginArgs): Promise<void> {
	const daemonUrl = args.daemonUrl ?? DEFAULT_DAEMON_URL;
	const fetchImpl = args.fetchImpl ?? globalThis.fetch;

	// A running local daemon is a hard prerequisite (R-MO27e). Probe the web
	// router's status endpoint; a connection failure is the actionable error.
	try {
		const probe = await fetchImpl(`${daemonUrl}/api/status`, { method: "GET" });
		if (!probe.ok && probe.status >= 500) {
			throw new Error(`daemon returned ${probe.status}`);
		}
	} catch (e) {
		throw new Error(
			`bound login --${args.challenge ? "challenge" : "mcp"} requires a running local daemon at ${daemonUrl}, but it is unreachable (${e instanceof Error ? e.message : String(e)}). Start it with \`bound start\` and retry — the daemon serves the OAuth callback and transfers the handoff.`,
		);
	}

	const target = args.challenge
		? { kind: "challenge" as const, value: args.challenge }
		: { kind: "mcp" as const, value: args.mcp ?? "" };

	// The daemon owns the claim + authorize-URL mint (its in-process resolver
	// holds the per-attempt state and binds the callback). Instruct it to begin
	// resolution and surface the authorize URL for the operator's browser.
	const body =
		target.kind === "challenge" ? { challenge_id: target.value } : { server_name: target.value };
	const res = await fetchImpl(`${daemonUrl}/oauth/mcp/claim`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	if (!res.ok) {
		const what =
			target.kind === "challenge" ? `challenge ${target.value}` : `server ${target.value}`;
		// The daemon returns a JSON `{ error }` body for a handled claim failure
		// (no such server, not oauth-configured, multi-site ambiguity). A bare
		// status text ("Not Found") means the route itself did not match — a
		// daemon too old to serve the claim endpoint. Distinguish the two so the
		// operator knows whether to fix config or update the binary, and never
		// double-print the status (the old `${status} ${text}` rendered "404 404
		// Not Found").
		const raw = await res.text().catch(() => "");
		let detail = raw.trim();
		try {
			const parsed = JSON.parse(raw) as { error?: string };
			if (parsed?.error) detail = parsed.error;
		} catch {
			/* non-JSON body (route-level status text) — use the trimmed text */
		}
		if (res.status === 404) {
			throw new Error(
				`daemon at ${daemonUrl} has no MCP OAuth claim endpoint (404) — it is older than the \`bound login --${target.kind === "challenge" ? "challenge" : "mcp"}\` support. Rebuild and reinstall the daemon (\`just install\`), restart it, and retry.`,
			);
		}
		if (res.status === 503) {
			throw new Error(
				`daemon at ${daemonUrl} runs no MCP OAuth resolver, so it cannot claim the ${what}${detail ? ` (${detail})` : ""}. Run \`bound login\` on the host that configures this server.`,
			);
		}
		throw new Error(`daemon could not claim the ${what}: ${detail || `HTTP ${res.status}`}`);
	}
	const claim = (await res.json()) as { authorize_url?: string; challenge_id?: string };
	if (!claim.authorize_url) {
		throw new Error("daemon did not return an authorize URL for the claim");
	}

	console.log(
		`Resolving MCP authorization${claim.challenge_id ? ` (challenge ${claim.challenge_id})` : ""}…`,
	);
	console.log(`If your browser doesn't open, visit this URL:\n\n  ${claim.authorize_url}\n`);
	console.log(
		"After you consent, the daemon catches the callback and hands the code to the owning host. Watch the thread that raised the challenge — it is woken on resolution.",
	);
	(args.openBrowser ?? openInBrowser)(claim.authorize_url);
}

/** The slice of `GET /api/oauth/providers` the `--backend` login reads. */
interface DaemonOAuthProvider {
	id: string;
	provider: "github-copilot" | "chatgpt-oauth";
	host?: { siteId: string; hostName: string; remote: boolean };
}

interface DaemonOAuthSession {
	sessionId: string;
	status: "pending" | "completed" | "error" | "cancelled";
	error?: string;
	warning?: string;
	accountLabel?: string;
}

type DaemonOAuthStart =
	| { flow: "device_code"; sessionId: string; verificationUri: string; userCode: string }
	| {
			flow: "pkce";
			sessionId: string;
			authorizeUrl: string;
			callbackListening: boolean;
			callbackError?: string;
	  };

/** Read one line from stdin after printing `prompt`. */
async function readStdinLine(prompt: string): Promise<string> {
	const { createInterface } = await import("node:readline/promises");
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		return await rl.question(prompt);
	} finally {
		rl.close();
	}
}

/**
 * Pick the provider row `--backend` / `--host` name. Without `--host`, the
 * serving host's backend wins; a backend id declared only on peers must be
 * unique across them.
 */
export function selectOAuthBackend(
	providers: DaemonOAuthProvider[],
	backend: string,
	host?: string,
): DaemonOAuthProvider {
	const matches = providers.filter((p) => p.id === backend);
	if (host) {
		const onHost = matches.find(
			(p) => p.host?.siteId === host || p.host?.hostName === host || (!p.host && host === "local"),
		);
		if (!onHost) {
			throw new Error(
				`no OAuth backend "${backend}" is declared on host "${host}" (or the host is offline)`,
			);
		}
		return onHost;
	}
	const local = matches.find((p) => !p.host?.remote);
	if (local) return local;
	if (matches.length === 1) return matches[0] as DaemonOAuthProvider;
	if (matches.length === 0) {
		throw new Error(`no OAuth backend "${backend}" is declared on this host or any online peer`);
	}
	throw new Error(
		`OAuth backend "${backend}" is declared on several hosts (${matches
			.map((p) => p.host?.hostName ?? "?")
			.join(", ")}); pass --host`,
	);
}

/** A daemon JSON response, or its `{ error }` message as a thrown Error. */
async function daemonJson<T>(res: Response, what: string): Promise<T> {
	const raw = await res.text().catch(() => "");
	let body: unknown = null;
	try {
		body = JSON.parse(raw);
	} catch {
		/* non-JSON body: fall through to the status */
	}
	if (!res.ok) {
		const detail =
			(body as { error?: string } | null)?.error ?? (raw.trim() || `HTTP ${res.status}`);
		throw new Error(`${what}: ${detail}`);
	}
	return body as T;
}

/**
 * `bound login --backend <id> [--host <host>]` (#448). Drives the running local
 * daemon's `/api/oauth/providers` routes, which run the login on the host that
 * declares the backend — this one, or a peer over the `oauth_provider_request`
 * relay. A ChatGPT callback is caught on this machine (where the browser runs)
 * and relayed to the owner; when no listener binds, the redirect URL is pasted.
 */
export async function runBackendLogin(args: LoginArgs): Promise<void> {
	const daemonUrl = args.daemonUrl ?? DEFAULT_DAEMON_URL;
	const fetchImpl = args.fetchImpl ?? globalThis.fetch;
	const backend = args.backend ?? "";
	const pollMs = args.pollIntervalMs ?? 2_000;

	let list: { available?: boolean; providers?: DaemonOAuthProvider[] };
	try {
		list = await daemonJson(
			await fetchImpl(`${daemonUrl}/api/oauth/providers`, { method: "GET" }),
			"daemon could not list OAuth backends",
		);
	} catch (e) {
		throw new Error(
			`bound login --backend requires a running local daemon at ${daemonUrl} (${e instanceof Error ? e.message : String(e)}). Start it with \`bound start\` and retry.`,
		);
	}
	if (list.available === false) {
		throw new Error(`daemon at ${daemonUrl} runs no OAuth provider login support`);
	}
	const target = selectOAuthBackend(list.providers ?? [], backend, args.host);
	const hostScope = target.host?.remote ? target.host.siteId : undefined;
	const where = target.host?.remote ? ` on ${target.host.hostName}` : "";
	const path = (action: string) => {
		const base = `${daemonUrl}/api/oauth/providers/${encodeURIComponent(target.id)}/${action}`;
		return hostScope ? `${base}?host=${encodeURIComponent(hostScope)}` : base;
	};
	const post = (action: string, body: unknown) =>
		fetchImpl(path(action), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});

	const start = await daemonJson<DaemonOAuthStart>(
		// The browser runs where this CLI runs, so catch a ChatGPT callback here.
		await post("start", target.provider === "chatgpt-oauth" ? { captureHost: "local" } : {}),
		`could not start the sign-in for ${target.id}${where}`,
	);

	let final: DaemonOAuthSession | null = null;
	if (start.flow === "device_code") {
		console.log(`To sign in ${target.id}${where} to GitHub Copilot:\n`);
		console.log(`  1. Open ${start.verificationUri}`);
		console.log(`  2. Enter the code: ${start.userCode}\n`);
		(args.openBrowser ?? openInBrowser)(start.verificationUri);
	} else {
		console.log(`Opening your browser to sign ${target.id}${where} in with ChatGPT…`);
		console.log(`If it doesn't open, visit this URL:\n\n  ${start.authorizeUrl}\n`);
		(args.openBrowser ?? openInBrowser)(start.authorizeUrl);
		if (!start.callbackListening) {
			console.log(
				`${start.callbackError ?? "No callback listener is running"}. After signing in, copy the full localhost:1455 URL from the browser address bar.`,
			);
			const pasted = (await (args.readLine ?? readStdinLine)("Redirect URL: ")).trim();
			final = await daemonJson<DaemonOAuthSession>(
				await post("complete", { sessionId: start.sessionId, redirectUrl: pasted }),
				"sign-in failed",
			);
		}
	}
	if (!final) {
		console.log("Waiting for authorization…");
		const statusUrl = `${path("status")}${hostScope ? "&" : "?"}sessionId=${encodeURIComponent(start.sessionId)}`;
		for (;;) {
			const view = await daemonJson<DaemonOAuthSession>(
				await fetchImpl(statusUrl, { method: "GET" }),
				"could not read the sign-in status",
			);
			if (view.status !== "pending") {
				final = view;
				break;
			}
			await new Promise((r) => setTimeout(r, pollMs));
		}
	}
	if (final.status !== "completed") {
		throw new Error(
			final.status === "cancelled"
				? "the sign-in was cancelled"
				: (final.error ?? "sign-in failed"),
		);
	}
	console.log(
		`\nSigned in ${target.id}${where}${final.accountLabel ? ` as ${final.accountLabel}` : ""}.`,
	);
	if (final.warning) console.log(final.warning);
}

/**
 * `bound login --copilot` — the GitHub Copilot device-authorization flow.
 *
 * Runs the OAuth 2.0 Device Grant against github.com using bound's own public
 * GitHub App client id, prints the verification URL + user code, polls for
 * authorization (honoring authorization_pending / slow_down), looks up the
 * account/plan to validate the Copilot API endpoint, and persists a bound-owned
 * token store at <configDir>/copilot-auth.json (or `--token-store-path`).
 *
 * The store is bound-owned and NOT shared with any other tool: GitHub rotates
 * the refresh token on each refresh and invalidates the prior one, so two tools
 * sharing a lineage would take turns logging each other out.
 */
async function runCopilotLogin(args: LoginArgs): Promise<void> {
	const configDir = args.configDir || "config";
	const storePath = resolveTokenStorePath(configDir, "github-copilot", args.tokenStorePath);
	const store = new FileCopilotTokenStore(storePath);
	const deps: AuthCoreDeps = { fetch: args.fetchImpl ?? globalThis.fetch };

	const grant = await startDeviceFlow(deps);
	console.log("To sign in to GitHub Copilot for bound:\n");
	console.log(`  1. Open ${grant.verificationUri}`);
	console.log(`  2. Enter the code: ${grant.userCode}\n`);
	(args.openBrowser ?? openInBrowser)(grant.verificationUri);
	console.log("Waiting for authorization…");

	// Poll until complete, expiry, or a terminal error. The interval starts at
	// the server-requested value and bumps on slow_down.
	let intervalSeconds = grant.intervalSeconds;
	let tokens: CopilotTokens | undefined;
	for (;;) {
		if (Date.now() >= grant.expiresAt) {
			throw new Error(
				"device code expired before authorization — run `bound login --copilot` again",
			);
		}
		await new Promise((r) => setTimeout(r, intervalSeconds * 1000));
		const result = await pollDeviceToken(deps, {
			deviceCode: grant.deviceCode,
			currentIntervalSeconds: intervalSeconds,
		});
		if (result.status === "complete") {
			tokens = result.tokens;
			break;
		}
		if (result.status === "slow_down") {
			intervalSeconds = result.intervalSeconds;
		}
		// pending — keep polling.
	}

	store.save(tokens);
	// Validate the account/plan + endpoint up front so a bad plan surfaces now,
	// not on the first inference turn.
	const account = await fetchAccountInfo(deps, tokens.accessToken);
	console.log(`\nSigned in. Tokens saved to ${storePath}`);
	console.log(`Plan: ${account.copilotPlan ?? "unknown"} — API endpoint ${account.apiEndpoint}`);
	console.log(backendHint("github-copilot", args, storePath));
}
