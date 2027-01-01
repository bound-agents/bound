/**
 * Cluster vault key ring (`<data_dir>/vault.key`) — replicated credential store
 * RFC docs/design/specs/2026-12-07-replicated-credential-store.md, R-CS3, R-CS8,
 * R-CS10, R-CS13, R-CS13b, R-CS31.
 *
 * The ring is a prune-tombstone semilattice keyed by random `key_id`s. Every
 * host seals under the `active` entry with the greatest `(created_at, key_id)`.
 * The file never enters SQLite and only the daemon writes it.
 */
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
	activeVaultKeyEntrySchema,
	FIXED_WIDTH_ISO_REGEX,
	isBase64OfLength,
	prunedVaultKeyEntrySchema,
	VAULT_KEY_BYTES,
	VAULT_KEY_ID_REGEX,
	type VaultKeyEntry,
	type VaultKeyRing,
	vaultKeyEntrySchema,
	vaultKeyRingSchema,
} from "@bound/shared";
import { enforceOwnerOnlyAcl, type OwnerOnlyAclDeps } from "./owner-only-acl";

/** File name of the vault key ring inside the data directory. */
export const VAULT_KEY_FILE_NAME = "vault.key";

export function vaultKeyPath(dataDir: string): string {
	return join(dataDir, VAULT_KEY_FILE_NAME);
}

/** Typed fail-closed error for an unreadable, malformed, or missing ring (R-CS8, R-CS31). */
export class VaultKeyRingError extends Error {
	constructor(
		readonly code:
			"malformed" | "unreadable" | "missing_with_live_credentials" | "invalid_operation",
		message: string,
	) {
		super(message);
		this.name = "VaultKeyRingError";
	}
}

export function emptyVaultKeyRing(): VaultKeyRing {
	return { keys: {} };
}

function cloneEntry(entry: VaultKeyEntry): VaultKeyEntry {
	return { ...entry };
}

export function cloneVaultKeyRing(ring: VaultKeyRing): VaultKeyRing {
	const keys: Record<string, VaultKeyEntry> = {};
	for (const [keyId, entry] of Object.entries(ring.keys)) keys[keyId] = cloneEntry(entry);
	return { keys };
}

/**
 * Strictly validate an untrusted ring value. Fails closed on any bad `key_id`,
 * non-32-byte base64 key, non-fixed-width timestamp, or unknown field.
 */
export function validateVaultKeyRing(value: unknown): VaultKeyRing {
	const parsed = vaultKeyRingSchema.safeParse(value);
	if (!parsed.success) {
		throw new VaultKeyRingError(
			"malformed",
			`vault key ring failed validation: ${parsed.error.issues[0]?.message ?? "invalid"}`,
		);
	}
	return parsed.data;
}

/** Parse ring JSON text, failing closed on malformed input (R-CS31). */
export function parseVaultKeyRing(text: string): VaultKeyRing {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		throw new VaultKeyRingError("malformed", "vault key ring is not valid JSON");
	}
	return validateVaultKeyRing(raw);
}

export function serializeVaultKeyRing(ring: VaultKeyRing): string {
	const keys: Record<string, VaultKeyEntry> = {};
	for (const keyId of Object.keys(ring.keys).sort()) keys[keyId] = ring.keys[keyId];
	return `${JSON.stringify({ keys }, null, 2)}\n`;
}

/** Read the ring file. Returns null when absent; throws on unreadable or malformed. */
export function loadVaultKeyRingFile(path: string): VaultKeyRing | null {
	if (!existsSync(path)) return null;
	let text: string;
	try {
		text = readFileSync(path, "utf-8");
	} catch (error) {
		throw new VaultKeyRingError(
			"unreadable",
			`vault key ring is unreadable: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return parseVaultKeyRing(text);
}

/**
 * Atomically persist the ring via write-to-temp + rename with mode 0600 and,
 * on Windows, a DACL limited to the writer, Administrators, and the Bound service
 * installed for this directory or, when the service writes, its operator
 * (R-CS3). The ACL is applied to the temp file before the rename, so the key
 * bytes never sit at `path` under inherited ACEs.
 */
export function writeVaultKeyRingFile(
	path: string,
	ring: VaultKeyRing,
	aclDeps?: OwnerOnlyAclDeps,
): void {
	const validated = validateVaultKeyRing(ring);
	const tmp = join(dirname(path), `.${VAULT_KEY_FILE_NAME}.${randomBytes(6).toString("hex")}.tmp`);
	try {
		writeFileSync(tmp, serializeVaultKeyRing(validated), { mode: 0o600 });
		// writeFileSync's mode is masked by umask; force owner-only explicitly.
		chmodSync(tmp, 0o600);
		enforceOwnerOnlyAcl(tmp, aclDeps);
		renameSync(tmp, path);
	} catch (error) {
		try {
			unlinkSync(tmp);
		} catch {}
		throw error;
	}
}

// ── Pure ring algebra ───────────────────────────────────────────────────────

function minIso(a: string, b: string): string {
	return a <= b ? a : b;
}

function entriesEqual(a: VaultKeyEntry | undefined, b: VaultKeyEntry | undefined): boolean {
	if (a === undefined || b === undefined) return a === b;
	if (a.status !== b.status || a.created_at !== b.created_at) return false;
	if (a.status === "active" && b.status === "active") return a.key === b.key;
	if (a.status === "pruned" && b.status === "pruned") return a.pruned_at === b.pruned_at;
	return false;
}

function isValidIncomingEntry(keyId: string, entry: unknown): entry is VaultKeyEntry {
	return VAULT_KEY_ID_REGEX.test(keyId) && vaultKeyEntrySchema.safeParse(entry).success;
}

export interface VaultKeyRingMergeResult {
	merged: VaultKeyRing;
	/** The merge changed the local ring (persist + fan out). */
	mutated: boolean;
	/** The sender lacks entries, earlier timestamps, or tombstones (reply once). */
	needsReply: boolean;
	/** `key_id`s whose active key bytes differ; excluded from the join. */
	conflicts: string[];
	/** Incoming `key_id`s dropped for failing validation. */
	rejected: string[];
}

/**
 * The R-CS10 semilattice join of `incoming` into `local`.
 *
 * Unknown ids are adopted, prune beats active, `created_at`/`pruned_at` take
 * the minimum, and active entries with differing bytes are conflicts that keep
 * the local entry unchanged and never trigger a reply.
 */
export function mergeVaultKeyRings(
	local: VaultKeyRing,
	incoming: VaultKeyRing,
): VaultKeyRingMergeResult {
	const merged = cloneVaultKeyRing(local);
	const conflicts: string[] = [];
	const rejected: string[] = [];
	const validIncoming = new Map<string, VaultKeyEntry>();
	for (const [keyId, entry] of Object.entries(incoming.keys ?? {})) {
		if (isValidIncomingEntry(keyId, entry)) validIncoming.set(keyId, entry);
		else rejected.push(keyId);
	}

	for (const [keyId, inc] of validIncoming) {
		const loc = local.keys[keyId];
		if (!loc) {
			merged.keys[keyId] = cloneEntry(inc);
			continue;
		}
		if (loc.status === "pruned" && inc.status === "pruned") {
			merged.keys[keyId] = {
				status: "pruned",
				created_at: minIso(loc.created_at, inc.created_at),
				pruned_at: minIso(loc.pruned_at, inc.pruned_at),
			};
		} else if (loc.status === "pruned" || inc.status === "pruned") {
			const prunedSide = (loc.status === "pruned" ? loc : inc) as Extract<
				VaultKeyEntry,
				{ status: "pruned" }
			>;
			merged.keys[keyId] = {
				status: "pruned",
				created_at: minIso(loc.created_at, inc.created_at),
				pruned_at: prunedSide.pruned_at,
			};
		} else if (loc.key === inc.key) {
			merged.keys[keyId] = {
				status: "active",
				key: loc.key,
				created_at: minIso(loc.created_at, inc.created_at),
			};
		} else {
			conflicts.push(keyId);
		}
	}

	const conflictSet = new Set(conflicts);
	let mutated = false;
	let needsReply = false;
	for (const keyId of Object.keys(merged.keys)) {
		if (!entriesEqual(merged.keys[keyId], local.keys[keyId])) mutated = true;
		if (conflictSet.has(keyId)) continue;
		if (!entriesEqual(merged.keys[keyId], validIncoming.get(keyId))) needsReply = true;
	}
	return { merged, mutated, needsReply, conflicts: conflicts.sort(), rejected: rejected.sort() };
}

export interface ActiveSealingKey {
	keyId: string;
	key: Uint8Array;
	createdAt: string;
}

/** The active entry with the greatest `(created_at, key_id)` (R-CS3), or null. */
export function selectActiveSealingKey(ring: VaultKeyRing): ActiveSealingKey | null {
	let best: { keyId: string; entry: Extract<VaultKeyEntry, { status: "active" }> } | null = null;
	for (const [keyId, entry] of Object.entries(ring.keys)) {
		if (entry.status !== "active") continue;
		if (
			!best ||
			entry.created_at > best.entry.created_at ||
			(entry.created_at === best.entry.created_at && keyId > best.keyId)
		) {
			best = { keyId, entry };
		}
	}
	if (!best) return null;
	return {
		keyId: best.keyId,
		key: new Uint8Array(Buffer.from(best.entry.key, "base64")),
		createdAt: best.entry.created_at,
	};
}

/** Key bytes for an `active` entry, or null when absent or pruned (R-CS23). */
export function getActiveVaultKey(ring: VaultKeyRing, keyId: string): Uint8Array | null {
	const entry = ring.keys[keyId];
	if (entry?.status !== "active") return null;
	return new Uint8Array(Buffer.from(entry.key, "base64"));
}

export function generateVaultKeyId(): string {
	return `vk_${randomBytes(16).toString("hex")}`;
}

/**
 * Mint a fresh random key whose `created_at` is strictly greater than every
 * existing entry's (R-CS13), so it becomes the local active sealing key.
 */
export function mintVaultKey(
	ring: VaultKeyRing,
	nowIso: string = new Date().toISOString(),
): { ring: VaultKeyRing; keyId: string } {
	if (!FIXED_WIDTH_ISO_REGEX.test(nowIso)) {
		throw new VaultKeyRingError(
			"invalid_operation",
			`mint timestamp is not fixed-width ISO: ${nowIso}`,
		);
	}
	let createdMs = Date.parse(nowIso);
	for (const entry of Object.values(ring.keys)) {
		const existing = Date.parse(entry.created_at);
		if (existing >= createdMs) createdMs = existing + 1;
	}
	let keyId = generateVaultKeyId();
	while (ring.keys[keyId]) keyId = generateVaultKeyId();
	const next = cloneVaultKeyRing(ring);
	next.keys[keyId] = activeVaultKeyEntrySchema.parse({
		status: "active",
		key: randomBytes(VAULT_KEY_BYTES).toString("base64"),
		created_at: new Date(createdMs).toISOString(),
	});
	return { ring: next, keyId };
}

/**
 * Transition `targetKeyIds` to pruned tombstones (R-CS13b). Rejects the active
 * sealing key and unknown ids; already-pruned targets are left unchanged. The
 * caller verifies zero live rows reference each target before persisting.
 */
export function pruneVaultKeys(
	ring: VaultKeyRing,
	targetKeyIds: readonly string[],
	nowIso: string = new Date().toISOString(),
): VaultKeyRing {
	if (!FIXED_WIDTH_ISO_REGEX.test(nowIso)) {
		throw new VaultKeyRingError(
			"invalid_operation",
			`prune timestamp is not fixed-width ISO: ${nowIso}`,
		);
	}
	const sealing = selectActiveSealingKey(ring);
	const next = cloneVaultKeyRing(ring);
	for (const keyId of targetKeyIds) {
		const entry = next.keys[keyId];
		if (!entry) throw new VaultKeyRingError("invalid_operation", `unknown key_id: ${keyId}`);
		if (sealing && sealing.keyId === keyId) {
			throw new VaultKeyRingError("invalid_operation", "cannot prune the active sealing key");
		}
		if (entry.status === "pruned") continue;
		next.keys[keyId] = prunedVaultKeyEntrySchema.parse({
			status: "pruned",
			created_at: entry.created_at,
			pruned_at: nowIso,
		});
	}
	return next;
}

/** Active, non-sealing key ids — the default prune candidates (R-CS13b). */
export function listPruneCandidates(ring: VaultKeyRing): string[] {
	const sealing = selectActiveSealingKey(ring);
	return Object.entries(ring.keys)
		.filter(([keyId, entry]) => entry.status === "active" && keyId !== sealing?.keyId)
		.map(([keyId]) => keyId)
		.sort();
}

// ── Manager ─────────────────────────────────────────────────────────────────

export type VaultKeyRingRole = "hub" | "standalone" | "spoke";

export interface OpenVaultKeyRingOptions {
	/** Path to `<data_dir>/vault.key`. */
	path: string;
	role: VaultKeyRingRole;
	/** Live (`deleted = 0`) `credentials` rows on this replica (R-CS8). */
	liveCredentialCount: number;
	nowIso?: string;
}

/**
 * Owns the in-memory ring and its file. Every mutation persists atomically
 * before returning; a spoke without a file keeps an empty in-memory ring until
 * a `VAULT_KEY_SYNC` merge supplies a key (R-CS9).
 */
export class VaultKeyRingManager {
	private current: VaultKeyRing;

	constructor(
		readonly path: string,
		ring: VaultKeyRing,
	) {
		this.current = cloneVaultKeyRing(ring);
	}

	/**
	 * Startup policy (R-CS8, R-CS31): load and validate an existing file
	 * (fail closed on corruption); otherwise a hub/standalone host with zero live
	 * credentials mints and persists a first key, one with live credentials fails
	 * closed, and a spoke starts empty without minting.
	 */
	static open(options: OpenVaultKeyRingOptions): VaultKeyRingManager {
		const existing = loadVaultKeyRingFile(options.path);
		if (existing) return new VaultKeyRingManager(options.path, existing);
		if (options.role === "spoke") return new VaultKeyRingManager(options.path, emptyVaultKeyRing());
		if (options.liveCredentialCount > 0) {
			throw new VaultKeyRingError(
				"missing_with_live_credentials",
				`FATAL: ${options.path} is absent but ${options.liveCredentialCount} live credentials exist`,
			);
		}
		const { ring } = mintVaultKey(emptyVaultKeyRing(), options.nowIso);
		writeVaultKeyRingFile(options.path, ring);
		return new VaultKeyRingManager(options.path, ring);
	}

	/** A defensive copy of the current ring (safe to send on the wire). */
	get ring(): VaultKeyRing {
		return cloneVaultKeyRing(this.current);
	}

	activeSealingKey(): ActiveSealingKey | null {
		return selectActiveSealingKey(this.current);
	}

	getKey(keyId: string): Uint8Array | null {
		return getActiveVaultKey(this.current, keyId);
	}

	/** Merge an incoming ring; persists before returning when the ring mutated. */
	merge(incoming: VaultKeyRing): VaultKeyRingMergeResult {
		const result = mergeVaultKeyRings(this.current, incoming);
		if (result.mutated) this.replace(result.merged);
		return result;
	}

	/** Mint a new active sealing key and persist (R-CS13). */
	rotate(nowIso?: string): string {
		const { ring, keyId } = mintVaultKey(this.current, nowIso);
		this.replace(ring);
		return keyId;
	}

	/** Prune `targetKeyIds` (default: all non-sealing active keys) and persist (R-CS13b). */
	prune(targetKeyIds?: readonly string[], nowIso?: string): string[] {
		const targets = targetKeyIds ?? listPruneCandidates(this.current);
		if (targets.length === 0) return [];
		this.replace(pruneVaultKeys(this.current, targets, nowIso));
		return [...targets];
	}

	private replace(ring: VaultKeyRing): void {
		writeVaultKeyRingFile(this.path, ring);
		this.current = cloneVaultKeyRing(ring);
	}
}

/** True when `value` is a base64 string of exactly 32 bytes (vault key material). */
export function isVaultKeyMaterial(value: string): boolean {
	return isBase64OfLength(value, VAULT_KEY_BYTES);
}
