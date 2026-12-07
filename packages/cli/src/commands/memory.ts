/**
 * `boundctl memory` (#469): operator memory curation over the running daemon's
 * `/api/memory` routes, through {@link BoundClient}. The web UI uses the same
 * routes, so both surfaces share one validated write path (pinned caps,
 * canonical relations, change-log outbox) and every edit replicates across the
 * cluster.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BoundApiError, BoundClient, BoundNotRunningError, type MemoryEntry } from "@bound/client";
import type { MemoryTier } from "@bound/shared";
import { STALE_DAEMON_HINT } from "./operator-actions.js";

const DEFAULT_URL = "http://localhost:3001";
const TIERS: readonly MemoryTier[] = ["pinned", "summary", "default", "detail"];

export interface MemoryCommandOptions {
	url?: string;
	/** Aux-agent namespace name; omitted = main agent. */
	agent?: string;
}

export interface MemoryListOptions extends MemoryCommandOptions {
	tier?: string;
	prefix?: string;
	search?: string;
	limit?: string;
}

type Out = (line: string) => void;

function clientFor(opts: MemoryCommandOptions): BoundClient {
	return new BoundClient(opts.url || DEFAULT_URL);
}

function parseTier(raw: string | undefined): MemoryTier | undefined {
	if (raw === undefined) return undefined;
	if (!(TIERS as readonly string[]).includes(raw)) {
		throw new Error(`--tier must be one of ${TIERS.join(", ")}`);
	}
	return raw as MemoryTier;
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
		if (
			error instanceof BoundApiError &&
			error.status === 404 &&
			/^HTTP 404$/.test(error.message)
		) {
			throw new Error(`HTTP 404. ${STALE_DAEMON_HINT}`, { cause: error });
		}
		throw error;
	}
}

function oneLine(value: string, width: number): string {
	const flat = value.replace(/\s+/g, " ").trim();
	return flat.length > width ? `${flat.slice(0, width - 1)}…` : flat;
}

function printEntries(out: Out, entries: MemoryEntry[], total: number, offset: number): void {
	if (entries.length === 0) {
		out("No memories found.");
		return;
	}
	out(`${"TIER".padEnd(8)} ${"MODIFIED".padEnd(10)} ${"KEY".padEnd(48)} VALUE`);
	out("-".repeat(110));
	for (const e of entries) {
		out(
			`${e.tier.padEnd(8)} ${e.modified_at.slice(0, 10).padEnd(10)} ${e.key.padEnd(48)} ${oneLine(e.value, 40)}`,
		);
	}
	const end = offset + entries.length;
	out(
		end < total
			? `Showing ${offset + 1}-${end} of ${total}. Narrow with --prefix/--tier/--search or raise --limit.`
			: `${total} entr${total === 1 ? "y" : "ies"}.`,
	);
}

export async function runMemoryList(opts: MemoryListOptions, out: Out): Promise<void> {
	const tier = parseTier(opts.tier);
	let limit: number | undefined;
	if (opts.limit !== undefined) {
		limit = Number.parseInt(opts.limit, 10);
		if (Number.isNaN(limit) || limit <= 0) throw new Error("--limit must be a positive integer");
	}
	const result = await call(opts.url, () =>
		clientFor(opts).listMemory({
			tier,
			prefix: opts.prefix,
			q: opts.search,
			agent: opts.agent,
			limit,
		}),
	);
	printEntries(out, result.entries, result.total, result.offset);
}

export async function runMemoryGet(
	key: string,
	opts: MemoryCommandOptions,
	out: Out,
): Promise<void> {
	const { entry, edges } = await call(opts.url, () =>
		clientFor(opts).getMemoryEntry(key, opts.agent),
	);
	out(`=== Memory: ${entry.key} ===`);
	out(`Namespace:     ${entry.agent ?? "(main)"}`);
	out(`Tier:          ${entry.tier}`);
	out(`Source:        ${entry.source ?? "(none)"}`);
	out(`Created:       ${entry.created_at}`);
	out(`Modified:      ${entry.modified_at}`);
	out(`Last accessed: ${entry.last_accessed_at ?? "never"}`);
	if (edges.length > 0) {
		out("");
		out("=== Edges ===");
		for (const e of edges) {
			const other = e.direction === "out" ? e.target_key : e.source_key;
			const arrow = e.direction === "out" ? "-->" : "<--";
			const ctx = e.context ? ` (${e.context})` : "";
			out(`  ${arrow} [${e.relation}, w=${e.weight}] ${other}${ctx}`);
		}
	}
	out("");
	out(entry.value);
}

export interface MemorySetOptions extends MemoryCommandOptions {
	tier?: string;
	file?: string;
}

/**
 * Create or edit an entry. The value comes from `--file` or stdin; `readStdin`
 * is injectable for tests.
 */
export async function runMemorySet(
	key: string,
	opts: MemorySetOptions,
	out: Out,
	readStdin: () => Promise<string> = () => Bun.stdin.text(),
): Promise<void> {
	const tier = parseTier(opts.tier);
	let value: string;
	if (opts.file) {
		const path = resolve(opts.file);
		try {
			value = readFileSync(path, "utf-8");
		} catch (error) {
			throw new Error(
				`Failed to read ${path}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	} else {
		value = await readStdin();
	}
	if (value.length === 0) {
		throw new Error(
			"Refusing to store an empty value. Pass a file with --file, or pipe content on stdin. Use `boundctl memory tier` to change only the tier.",
		);
	}
	const result = await call(opts.url, () =>
		clientFor(opts).setMemoryEntry({ key, value, tier, agent: opts.agent }),
	);
	out(
		`Memory ${result.created ? "created" : "updated"}: ${result.entry.key} [${result.entry.tier}]. It will propagate to all hosts on next sync.`,
	);
}

export async function runMemoryTier(
	key: string,
	tierRaw: string,
	opts: MemoryCommandOptions,
	out: Out,
): Promise<void> {
	const tier = parseTier(tierRaw) as MemoryTier;
	const result = await call(opts.url, () =>
		clientFor(opts).setMemoryEntry({ key, tier, agent: opts.agent }),
	);
	out(`Memory ${result.entry.key} is now ${result.entry.tier}.`);
}

export interface MemoryForgetOptions extends MemoryCommandOptions {
	prefix?: string;
}

export async function runMemoryForget(
	key: string | undefined,
	opts: MemoryForgetOptions,
	out: Out,
): Promise<void> {
	if (key && opts.prefix) throw new Error("Pass either a key or --prefix, not both.");
	if (!key && !opts.prefix) throw new Error("A key or --prefix is required.");
	const client = clientFor(opts);
	const result = await call(opts.url, () =>
		opts.prefix
			? client.forgetMemoryPrefix(opts.prefix, opts.agent)
			: client.forgetMemoryEntry(key as string, opts.agent),
	);
	const edges = result.edges_removed > 0 ? ` (${result.edges_removed} edge(s) also removed)` : "";
	if (opts.prefix) {
		out(
			result.deleted === 0
				? `No memories found with prefix: ${opts.prefix}`
				: `Deleted ${result.deleted} memories with prefix: ${opts.prefix}${edges}`,
		);
	} else {
		out(`Memory deleted: ${key}${edges}`);
	}
}
