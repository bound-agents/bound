/**
 * `boundctl credential` (#493, replicated credential store §4.4): operator
 * management over the running daemon's `/api/credentials` routes through
 * {@link BoundClient}. Every command is write-only with respect to secrets
 * (R-CS6): `list` prints metadata, `set` sends a payload and prints the
 * returned metadata. The CLI never reads or writes `<data_dir>/vault.key`;
 * rotation and pruning run inside the daemon (R-CS3).
 */

import {
	BoundApiError,
	BoundClient,
	BoundNotRunningError,
	type CredentialListResponse,
} from "@bound/client";
import {
	CREDENTIAL_KINDS,
	CREDENTIAL_SCOPE_TYPES,
	type CredentialKind,
	type CredentialMetadata,
	type CredentialPayload,
	type CredentialScopeType,
	credentialPayloadSchema,
} from "@bound/shared";
import { STALE_DAEMON_HINT } from "./operator-actions.js";

const DEFAULT_URL = "http://localhost:3001";

type Out = (line: string) => void;

export interface CredentialCommandOptions {
	url?: string;
}

function clientFor(opts: CredentialCommandOptions): BoundClient {
	return new BoundClient(opts.url || DEFAULT_URL);
}

/** Render an API error body's code (never a secret: the API returns codes only). */
function apiErrorText(error: BoundApiError): string {
	const details = error.details;
	const count =
		details && typeof details === "object" && "count" in details
			? ` (${String((details as { count: unknown }).count)} live)`
			: "";
	return `${error.message} (HTTP ${error.status})${count}`;
}

/** Map client errors to operator-readable messages. */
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
			throw new Error(apiErrorText(error), { cause: error });
		}
		throw error;
	}
}

function parseScopeType(raw: string): CredentialScopeType {
	if (!(CREDENTIAL_SCOPE_TYPES as readonly string[]).includes(raw)) {
		throw new Error(`scope type must be one of ${CREDENTIAL_SCOPE_TYPES.join(", ")}`);
	}
	return raw as CredentialScopeType;
}

function parseKind(raw: string | undefined): CredentialKind {
	if (!raw || !(CREDENTIAL_KINDS as readonly string[]).includes(raw)) {
		throw new Error(`--kind must be one of ${CREDENTIAL_KINDS.join(", ")}`);
	}
	return raw as CredentialKind;
}

/** `--scope <type>:<id>`; the id may itself contain colons. */
export function parseScope(raw: string | undefined): {
	scope_type: CredentialScopeType;
	scope_id: string;
} {
	const separator = raw?.indexOf(":") ?? -1;
	if (!raw || separator <= 0 || separator === raw.length - 1) {
		throw new Error("--scope must be <type>:<id>, e.g. mcp:sentry");
	}
	return {
		scope_type: parseScopeType(raw.slice(0, separator)),
		scope_id: raw.slice(separator + 1),
	};
}

const dash = (value: string | number | null | undefined): string =>
	value === null || value === undefined || value === "" ? "-" : String(value);

function printCredentials(out: Out, response: CredentialListResponse): void {
	out(
		`Vault: ${response.vault_ready ? "ready" : "not ready"}; active key ${dash(response.active_key_id)}`,
	);
	if (response.credentials.length === 0) {
		out("No credentials.");
		return;
	}
	out(
		`${"ID".padEnd(32)} ${"KIND".padEnd(12)} ${"SCOPE".padEnd(24)} ${"STATUS".padEnd(12)} ${"GEN".padEnd(4)} ${"KEY".padEnd(36)} ${"OWNER".padEnd(16)} EXPIRES`,
	);
	out("-".repeat(150));
	for (const c of response.credentials) {
		out(
			`${c.id.padEnd(32)} ${c.kind.padEnd(12)} ${`${c.scope_type}:${c.scope_id}`.padEnd(24)} ${c.status.padEnd(12)} ${String(c.generation).padEnd(4)} ${dash(c.key_id).padEnd(36)} ${dash(c.refresh_owner).padEnd(16)} ${dash(c.expires_at)}`,
		);
		if (c.last_error) out(`  last_error: ${c.last_error}`);
	}
}

function printMetadata(out: Out, verb: string, c: CredentialMetadata): void {
	out(
		`${verb} ${c.id} (${c.kind}, ${c.scope_type}:${c.scope_id}) generation ${c.generation}, key ${dash(c.key_id)}${c.refresh_owner ? `, owner ${c.refresh_owner}` : ""}`,
	);
}

export interface CredentialListOptions extends CredentialCommandOptions {
	scope?: string;
}

export async function credentialList(
	opts: CredentialListOptions,
	out: Out = console.log,
): Promise<void> {
	const scopeType = opts.scope ? parseScopeType(opts.scope) : undefined;
	const response = await call(opts.url, () =>
		clientFor(opts).listCredentials(scopeType ? { scopeType } : undefined),
	);
	printCredentials(out, response);
}

export interface CredentialSetOptions extends CredentialCommandOptions {
	kind?: string;
	scope?: string;
	/** Read the payload JSON object from stdin. */
	stdin?: boolean;
	/** Explicit `refresh_owner` site id for a new `oauth_bundle` (R-CS15). */
	refreshOwner?: string;
}

export interface CredentialSetIo {
	/** All of stdin (for `--stdin`). */
	readStdin?: () => Promise<string>;
	/** Hidden single-line prompt (for `secret` without `--stdin`). */
	promptSecret?: (prompt: string) => Promise<string>;
}

/** Hidden TTY prompt: echo off, one line, Ctrl-C aborts. */
async function promptHidden(prompt: string): Promise<string> {
	const stdin = process.stdin;
	if (!stdin.isTTY) {
		throw new Error("no TTY to prompt on; pipe the payload with --stdin");
	}
	process.stdout.write(prompt);
	return new Promise((resolve, reject) => {
		let value = "";
		stdin.setRawMode(true);
		stdin.resume();
		stdin.setEncoding("utf8");
		const finish = (error?: Error) => {
			stdin.setRawMode(false);
			stdin.pause();
			stdin.off("data", onData);
			process.stdout.write("\n");
			if (error) reject(error);
			else resolve(value);
		};
		const onData = (chunk: string) => {
			for (const ch of chunk) {
				if (ch === "\r" || ch === "\n") return finish();
				if (ch === "\u0003") return finish(new Error("aborted"));
				if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
				else value += ch;
			}
		};
		stdin.on("data", onData);
	});
}

/**
 * Build the payload. `--stdin` reads a JSON object (its `kind` defaults to
 * `--kind`); without it, only `secret` is supported, via a hidden prompt.
 * Validation errors name fields only, never values.
 */
export async function readCredentialPayload(
	kind: CredentialKind,
	stdin: boolean,
	io: CredentialSetIo = {},
): Promise<CredentialPayload> {
	let candidate: unknown;
	if (stdin) {
		const text = await (io.readStdin ?? (() => Bun.stdin.text()))();
		try {
			candidate = JSON.parse(text);
		} catch {
			throw new Error("stdin is not a JSON object");
		}
		if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
			throw new Error("stdin is not a JSON object");
		}
		candidate = { kind, ...(candidate as Record<string, unknown>) };
	} else {
		if (kind !== "secret") {
			throw new Error(`--kind ${kind} needs --stdin with a JSON payload`);
		}
		const value = await (io.promptSecret ?? promptHidden)("Secret value: ");
		if (value.length === 0) throw new Error("empty secret value");
		candidate = { kind: "secret", value };
	}
	const parsed = credentialPayloadSchema.safeParse(candidate);
	if (!parsed.success) {
		const fields = [...new Set(parsed.error.issues.map((i) => i.path.join(".") || "(root)"))];
		throw new Error(`invalid ${kind} payload: check ${fields.join(", ")}`);
	}
	if (parsed.data.kind !== kind) {
		throw new Error(`payload kind ${parsed.data.kind} does not match --kind ${kind}`);
	}
	return parsed.data;
}

export async function credentialSet(
	id: string,
	opts: CredentialSetOptions,
	io: CredentialSetIo = {},
	out: Out = console.log,
): Promise<void> {
	const kind = parseKind(opts.kind);
	const scope = parseScope(opts.scope);
	const payload = await readCredentialPayload(kind, opts.stdin ?? false, io);
	const metadata = await call(opts.url, () =>
		clientFor(opts).putCredential(id, {
			kind,
			...scope,
			payload,
			...(opts.refreshOwner && { refresh_owner: opts.refreshOwner }),
		}),
	);
	printMetadata(out, "Stored", metadata);
}

export async function credentialDelete(
	id: string,
	opts: CredentialCommandOptions,
	out: Out = console.log,
): Promise<void> {
	const result = await call(opts.url, () => clientFor(opts).deleteCredential(id));
	out(`Deleted ${id} (tombstone generation ${result.credential.generation})`);
}

/**
 * Reassign `refresh_owner`. `target` is a host name or a site id; host names
 * resolve against the `hosts` rows the daemon reports on its network view.
 */
export async function credentialSetOwner(
	id: string,
	target: string,
	opts: CredentialCommandOptions & {
		resolveHost?: (nameOrSiteId: string) => Promise<string>;
	},
	out: Out = console.log,
): Promise<void> {
	const client = clientFor(opts);
	const resolve = opts.resolveHost ?? ((name: string) => resolveHostSiteId(client, name));
	const siteId = await call(opts.url, () => resolve(target));
	const metadata = await call(opts.url, () => client.setCredentialOwner(id, siteId));
	printMetadata(out, "Reassigned", metadata);
}

/** Host name → site id via the daemon's network view; an unknown name passes through as a site id. */
async function resolveHostSiteId(client: BoundClient, nameOrSiteId: string): Promise<string> {
	const hosts = (await client.getNetwork()).hosts ?? [];
	if (hosts.some((h) => h.site_id === nameOrSiteId)) return nameOrSiteId;
	const matches = hosts.filter((h) => h.host_name === nameOrSiteId);
	if (matches.length > 1) {
		throw new Error(`host name ${nameOrSiteId} is ambiguous; pass the site id`);
	}
	return matches[0]?.site_id ?? nameOrSiteId;
}

export async function credentialRotateKey(
	opts: CredentialCommandOptions,
	out: Out = console.log,
): Promise<void> {
	const result = await call(opts.url, () => clientFor(opts).rotateCredentialKey());
	out(`Rotated vault key: active key is now ${result.key_id}`);
	out(`Re-sealed ${result.re_sealed.length} credential(s).`);
	for (const failure of result.failed) out(`  failed: ${failure.id} (${failure.error})`);
	if (result.failed.length > 0) {
		throw new Error(`${result.failed.length} credential(s) were not re-sealed; retry rotate-key`);
	}
}

export async function credentialPruneKeys(
	opts: CredentialCommandOptions & { keyId?: string },
	out: Out = console.log,
): Promise<void> {
	const result = await call(opts.url, () => clientFor(opts).pruneCredentialKeys(opts.keyId));
	if (result.pruned_key_ids.length === 0) {
		out("No retired vault keys to prune.");
		return;
	}
	for (const keyId of result.pruned_key_ids) out(`Pruned ${keyId}`);
}
