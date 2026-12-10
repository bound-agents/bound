/**
 * `boundctl mcp` (#492): manage cluster-registered remote MCP servers over the
 * running daemon's `/api/mcp/remote` routes through {@link BoundClient}.
 * Secrets are write-only: `--headers-stdin` and `--client-secret-stdin` read
 * plaintext from stdin, the daemon seals it into the replicated credential
 * store, and every listing prints booleans, never values.
 *
 * `boundctl mcp enable|disable` (#556) flips the cluster-wide per-server
 * toggle (#167) through `/api/mcp/servers/:server/enabled`, the same route the
 * web UI's System Map switch uses. It applies to every server source.
 */

import { BoundApiError, BoundClient, BoundNotRunningError } from "@bound/client";
import type { ClusterRemoteMcpServerInput, ClusterRemoteMcpServerMetadata } from "@bound/shared";
import { STALE_DAEMON_HINT } from "./operator-actions.js";

const DEFAULT_URL = "http://localhost:3001";

type Out = (line: string) => void;

export interface McpCommandOptions {
	url?: string;
}

export interface McpWriteOptions extends McpCommandOptions {
	url?: string;
	serverUrl?: string;
	allowTools?: string;
	confirm?: string;
	headersStdin?: boolean;
	oauth?: boolean;
	scopes?: string;
	clientId?: string;
	clientSecretStdin?: boolean;
}

export interface McpIo {
	/** All of stdin. */
	readStdin?: () => Promise<string>;
}

function clientFor(opts: McpCommandOptions): BoundClient {
	return new BoundClient(opts.url || DEFAULT_URL);
}

async function call<T>(url: string | undefined, body: () => Promise<T>): Promise<T> {
	try {
		return await body();
	} catch (error) {
		if (error instanceof BoundNotRunningError) {
			throw new Error(`Cannot reach bound at ${url || DEFAULT_URL}. Is it running?`, {
				cause: error,
			});
		}
		if (error instanceof BoundApiError) {
			if (error.status === 404 && /^HTTP 404$/.test(error.message)) {
				throw new Error(`HTTP 404. ${STALE_DAEMON_HINT}`, { cause: error });
			}
			throw new Error(`${error.message} (HTTP ${error.status})`, { cause: error });
		}
		throw error;
	}
}

/** Comma- or whitespace-separated list flag. */
function parseList(raw: string | undefined): string[] | undefined {
	if (raw === undefined) return undefined;
	return raw
		.split(/[\s,]+/)
		.map((item) => item.trim())
		.filter((item) => item.length > 0);
}

/** Parse a stdin JSON object of string header values; errors name fields only, never values. */
export function parseHeadersJson(text: string): Record<string, string> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error("--headers-stdin expects a JSON object of header names to string values");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("--headers-stdin expects a JSON object of header names to string values");
	}
	const headers: Record<string, string> = {};
	for (const [key, value] of Object.entries(parsed)) {
		if (typeof value !== "string") throw new Error(`header ${key} must be a string`);
		headers[key] = value;
	}
	return headers;
}

/** Build the PUT body from flags (reading stdin for secrets). */
export async function buildMcpInput(
	opts: McpWriteOptions,
	io: McpIo = {},
	existing?: ClusterRemoteMcpServerMetadata,
): Promise<ClusterRemoteMcpServerInput> {
	const url = opts.serverUrl ?? existing?.url;
	if (!url) throw new Error("--url is required");
	if (opts.headersStdin && opts.clientSecretStdin) {
		throw new Error("--headers-stdin and --client-secret-stdin cannot both read stdin");
	}
	const readStdin = io.readStdin ?? (() => Bun.stdin.text());
	const input: ClusterRemoteMcpServerInput = { transport: "http", url };
	const allowTools = parseList(opts.allowTools) ?? existing?.allow_tools;
	if (allowTools) input.allow_tools = allowTools;
	const confirm = parseList(opts.confirm) ?? existing?.confirm;
	if (confirm) input.confirm = confirm;
	if (opts.headersStdin) input.headers = parseHeadersJson(await readStdin());

	const wantsOAuth =
		opts.oauth ||
		opts.scopes !== undefined ||
		opts.clientId !== undefined ||
		opts.clientSecretStdin ||
		existing?.auth !== undefined;
	if (wantsOAuth) {
		const scopes = parseList(opts.scopes) ?? existing?.auth?.scopes;
		const clientId = opts.clientId ?? existing?.auth?.client_id;
		const auth: NonNullable<ClusterRemoteMcpServerInput["auth"]> = { type: "oauth" };
		if (scopes) auth.scopes = scopes;
		if (clientId) auth.client_id = clientId;
		if (opts.clientSecretStdin) {
			const secret = (await readStdin()).trim();
			if (secret.length === 0) throw new Error("empty client secret on stdin");
			if (!clientId) throw new Error("--client-secret-stdin requires --client-id");
			auth.client_secret = secret;
		}
		input.auth = auth;
	}
	return input;
}

function describeAuth(server: ClusterRemoteMcpServerMetadata): string {
	if (server.auth) {
		return `oauth${server.has_client_secret ? " (client secret set)" : ""}`;
	}
	return server.has_headers ? "headers" : "none";
}

function printServer(out: Out, verb: string, server: ClusterRemoteMcpServerMetadata): void {
	out(`${verb} ${server.name} → ${server.url} (auth: ${describeAuth(server)})`);
}

export async function mcpList(opts: McpCommandOptions, out: Out = console.log): Promise<void> {
	const { servers } = await call(opts.url, () => clientFor(opts).listRemoteMcpServers());
	if (servers.length === 0) {
		out("No cluster-registered MCP servers.");
		return;
	}
	out(`${"NAME".padEnd(24)} ${"AUTH".padEnd(28)} URL`);
	out("-".repeat(90));
	for (const server of servers) {
		out(`${server.name.padEnd(24)} ${describeAuth(server).padEnd(28)} ${server.url}`);
		if (server.allow_tools) out(`  allow_tools: ${server.allow_tools.join(", ")}`);
		if (server.confirm) out(`  confirm: ${server.confirm.join(", ")}`);
		if (server.auth?.scopes) out(`  scopes: ${server.auth.scopes.join(" ")}`);
	}
}

export async function mcpAdd(
	name: string,
	opts: McpWriteOptions,
	io: McpIo = {},
	out: Out = console.log,
): Promise<void> {
	const client = clientFor(opts);
	const { servers } = await call(opts.url, () => client.listRemoteMcpServers());
	if (servers.some((s) => s.name === name)) {
		throw new Error(`MCP server ${name} is already registered; use boundctl mcp update`);
	}
	const input = await buildMcpInput(opts, io);
	const { server } = await call(opts.url, () => client.putRemoteMcpServer(name, input));
	printServer(out, "Registered", server);
}

export async function mcpUpdate(
	name: string,
	opts: McpWriteOptions,
	io: McpIo = {},
	out: Out = console.log,
): Promise<void> {
	const client = clientFor(opts);
	const { servers } = await call(opts.url, () => client.listRemoteMcpServers());
	const existing = servers.find((s) => s.name === name);
	if (!existing) throw new Error(`MCP server ${name} is not registered; use boundctl mcp add`);
	const input = await buildMcpInput(opts, io, existing);
	const { server } = await call(opts.url, () => client.putRemoteMcpServer(name, input));
	printServer(out, "Updated", server);
}

export async function mcpRemove(
	name: string,
	opts: McpCommandOptions,
	out: Out = console.log,
): Promise<void> {
	await call(opts.url, () => clientFor(opts).deleteRemoteMcpServer(name));
	out(`Removed ${name}`);
}

/** Switch one MCP server on (`enabled: true`) or off cluster-wide. */
export async function mcpSetEnabled(
	name: string,
	enabled: boolean,
	opts: McpCommandOptions,
	out: Out = console.log,
): Promise<void> {
	const result = await call(opts.url, () => clientFor(opts).setMcpServerEnabled(name, enabled));
	const state = enabled ? "enabled" : "disabled";
	out(
		result.changed
			? `${state[0]?.toUpperCase()}${state.slice(1)} ${name}`
			: `${name} is already ${state}`,
	);
}
