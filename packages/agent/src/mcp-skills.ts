/**
 * MCP Skills extension (SEP-2640, `io.modelcontextprotocol/skills`) on the
 * Bound server (#514).
 *
 * Each host publishes the skill catalogs of its connected MCP servers in
 * `hosts.mcp_capabilities[server].skills` (see `updateHostMCPInfo`). This
 * module turns those synced inventories into one cluster-wide catalog of
 * virtual skills, qualified by source as `<server>/<name>` so an upstream
 * skill can never shadow a local one, and fetches a skill's files on demand —
 * through the local `MCPClient` (verified by the SDK's `SkillsClient`) or, for
 * a server owned by a peer, over the `resource_read` relay with size and
 * digest checked here against the published entry.
 */
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
	getDisabledSkillKeys,
	listActiveSkillNameDescriptions,
	listHostMcpInfo,
} from "@bound/core";
import type { SkillFileEntry } from "@bound/shared";
import type { Skill as McpSkill } from "@modelcontextprotocol/client/ext/skills";
import type { MCPClient } from "./mcp-client";
import type { RemoteResourceReader } from "./mcp-resource-fs";

/** One skill as published in `hosts.mcp_capabilities[server].skills`. */
export interface PublishedSkill {
	/** The skill's `SKILL.md` URI. */
	uri: string;
	/** Frontmatter `name` as served upstream. */
	name: string;
	/** Frontmatter `description` (truncated). */
	description: string;
	/** `verified`: files listed with size + digest; `dynamic`: unlisted, unverified. */
	mode: "verified" | "dynamic";
	/** Listed files (verified mode only). */
	resources?: Array<{ uri: string; digest: string; size: number }>;
}

/** Cap on skills published per server, keeping the hosts row bounded. */
export const MAX_PUBLISHED_SKILLS = 200;
const MAX_PUBLISHED_DESCRIPTION_CHARS = 1024;

/** Project an SDK skill entry into its published (synced) shape. */
export function toPublishedSkill(skill: McpSkill): PublishedSkill {
	const description = String(skill.frontmatter.description ?? "");
	const published: PublishedSkill = {
		uri: skill.uri,
		name: String(skill.frontmatter.name ?? ""),
		description: description.slice(0, MAX_PUBLISHED_DESCRIPTION_CHARS),
		mode: skill.resources === "dynamic" ? "dynamic" : "verified",
	};
	if (Array.isArray(skill.resources)) {
		published.resources = skill.resources.map((r) => ({
			uri: r.uri,
			digest: r.digest,
			size: r.size,
		}));
	}
	return published;
}

/** A virtual MCP skill in the cluster catalog. */
export interface McpSkillRef {
	/** Source-qualified name the agent sees and operators toggle: `<server>/<name>`. */
	key: string;
	serverName: string;
	skill: PublishedSkill;
	/** Hosts publishing this skill, the local host first. */
	ownerSiteIds: string[];
}

/** Fold a server name into a safe path segment; `.` / `..` (and empty) become `mcp`. */
function sanitizeServerName(name: string): string {
	const safe = name.replace(/[^A-Za-z0-9._-]/g, "-");
	return safe === "" || safe === "." || safe === ".." ? "mcp" : safe;
}

/** Fold an upstream name into the local `SKILL_NAME_REGEX` shape; "" when nothing survives. */
function slugSkillName(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64)
		.replace(/-+$/g, "");
}

function isPublishedSkill(value: unknown): value is PublishedSkill {
	if (typeof value !== "object" || value === null) return false;
	const v = value as Record<string, unknown>;
	return (
		typeof v.uri === "string" &&
		typeof v.name === "string" &&
		typeof v.description === "string" &&
		(v.mode === "verified" || v.mode === "dynamic") &&
		(v.resources === undefined || Array.isArray(v.resources))
	);
}

function parsePublishedSkills(raw: string | null): Array<[string, PublishedSkill[]]> {
	if (!raw) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	if (typeof parsed !== "object" || parsed === null) return [];
	const out: Array<[string, PublishedSkill[]]> = [];
	for (const [server, capability] of Object.entries(parsed as Record<string, unknown>)) {
		const skills = (capability as { skills?: unknown } | null)?.skills;
		if (!Array.isArray(skills)) continue;
		out.push([server, skills.filter(isPublishedSkill)]);
	}
	return out;
}

/**
 * Every MCP skill published by any host, deduplicated by (server, URI) and
 * qualified as `<server>/<name>`. Two distinct URIs whose names collide get
 * `-2`, `-3`, … suffixes in URI order so keys stay stable.
 */
export function listMcpSkillCatalog(db: Database, siteId?: string): McpSkillRef[] {
	const byIdentity = new Map<
		string,
		{ serverName: string; skill: PublishedSkill; owners: string[] }
	>();
	for (const host of listHostMcpInfo(db)) {
		for (const [serverName, skills] of parsePublishedSkills(host.mcp_capabilities)) {
			for (const skill of skills) {
				const identity = `${serverName}\u0000${skill.uri}`;
				const existing = byIdentity.get(identity);
				if (existing) {
					existing.owners.push(host.site_id);
					if (host.site_id === siteId) existing.skill = skill;
				} else {
					byIdentity.set(identity, { serverName, skill, owners: [host.site_id] });
				}
			}
		}
	}
	const entries = [...byIdentity.values()].sort(
		(a, b) => a.serverName.localeCompare(b.serverName) || a.skill.uri.localeCompare(b.skill.uri),
	);
	const taken = new Set<string>();
	const refs: McpSkillRef[] = [];
	for (const entry of entries) {
		const slug = slugSkillName(entry.skill.name);
		if (!slug) continue;
		const base = `${sanitizeServerName(entry.serverName)}/${slug}`;
		let key = base;
		for (let n = 2; taken.has(key); n++) key = `${base}-${n}`;
		taken.add(key);
		const ownerSiteIds = [...new Set(entry.owners)].sort((a, b) =>
			a === siteId ? -1 : b === siteId ? 1 : a.localeCompare(b),
		);
		refs.push({ key, serverName: entry.serverName, skill: entry.skill, ownerSiteIds });
	}
	return refs;
}

/** The catalog entry for one qualified key, or null. */
export function findMcpSkill(db: Database, key: string, siteId?: string): McpSkillRef | null {
	return listMcpSkillCatalog(db, siteId).find((ref) => ref.key === key) ?? null;
}

/**
 * The agent's skill index: active local skills (including activated MCP
 * snapshots) followed by not-yet-activated catalog skills, minus every key the
 * operator disabled.
 */
export function listAgentSkillIndex(db: Database): Array<{ name: string; description: string }> {
	const disabled = getDisabledSkillKeys(db);
	const active = listActiveSkillNameDescriptions(db);
	const localNames = new Set(active.map((s) => s.name));
	const local = active.filter((s) => !disabled.has(s.name));
	const virtual = listMcpSkillCatalog(db)
		.filter((ref) => !localNames.has(ref.key) && !disabled.has(ref.key))
		.map((ref) => ({ name: ref.key, description: ref.skill.description }));
	return [...local, ...virtual];
}

/** Path of `fileUri` relative to the skill directory holding `skillMdUri`, or null when outside it. */
function relativeSkillPath(skillMdUri: string, fileUri: string): string | null {
	const root = skillMdUri.slice(0, skillMdUri.lastIndexOf("/") + 1);
	if (!root || !fileUri.startsWith(root)) return null;
	const segments = fileUri
		.slice(root.length)
		.split(/[?#]/)[0]
		.split("/")
		.map((segment) => {
			try {
				return decodeURIComponent(segment);
			} catch {
				return segment;
			}
		});
	if (
		segments.some(
			(s) => s === "" || s === "." || s === ".." || s.includes("\\") || s.includes("\0"),
		)
	) {
		return null;
	}
	return segments.join("/");
}

function toFileEntry(path: string, bytes: Uint8Array, text: string | undefined): SkillFileEntry {
	if (text !== undefined) return { path, content: text };
	return { path, content: Buffer.from(bytes).toString("base64"), isBinary: true };
}

function sha256Digest(bytes: Uint8Array): string {
	return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** What {@link fetchMcpSkill} needs to reach a skill's server. */
export interface McpSkillFetchDeps {
	siteId: string;
	/** Live local MCP clients; a connected one serving the server is preferred. */
	clients?: Map<string, MCPClient>;
	/** Relay reader for servers owned by a peer host. */
	remoteReader?: RemoteResourceReader;
}

export interface FetchedMcpSkill {
	/** `SKILL.md` first; the full tree when `scope` is `"all"` and the skill lists files. */
	files: SkillFileEntry[];
	/** False for `dynamic` skills, whose files carry no size/digest. */
	verified: boolean;
	/** Site that served the files. */
	servedBy: string;
}

/**
 * Fetch a catalog skill's `SKILL.md` (`scope: "manifest"`) or its whole listed
 * tree (`scope: "all"`). Dynamic skills only ever yield `SKILL.md`: they have
 * no file listing to walk.
 */
export async function fetchMcpSkill(
	deps: McpSkillFetchDeps,
	ref: McpSkillRef,
	scope: "manifest" | "all",
): Promise<FetchedMcpSkill> {
	const client = deps.clients?.get(ref.serverName);
	if (client?.isConnected() && client.supportsSkills()) {
		const entry = await client.getSkill(ref.skill.uri);
		const manifest = await client.readSkillFile(entry);
		const files: SkillFileEntry[] = [
			{ path: "SKILL.md", content: manifest.text ?? Buffer.from(manifest.bytes).toString("utf8") },
		];
		if (scope === "all" && Array.isArray(entry.resources)) {
			for (const resource of entry.resources) {
				const rel = relativeSkillPath(entry.uri, resource.uri);
				if (!rel || rel === "SKILL.md") continue;
				const file = await client.readSkillFile(entry, resource.uri);
				files.push(toFileEntry(rel, file.bytes, file.text));
			}
		}
		return { files, verified: manifest.verified, servedBy: deps.siteId };
	}

	const owner = ref.ownerSiteIds.find((id) => id !== deps.siteId);
	if (!owner || !deps.remoteReader) {
		throw new Error(`MCP server "${ref.serverName}" serving skill '${ref.key}' is not connected`);
	}
	const reader = deps.remoteReader;
	const verified = ref.skill.mode === "verified";
	const listed = new Map((ref.skill.resources ?? []).map((r) => [r.uri, r]));
	const readChecked = async (uri: string): Promise<{ bytes: Buffer; isBinary: boolean }> => {
		const content = await reader(ref.serverName, uri, owner);
		const isBinary = content.isBinary === true;
		const bytes = Buffer.from(content.content, isBinary ? "base64" : "utf8");
		if (verified) {
			const expected = listed.get(uri);
			if (!expected) throw new Error(`skill file ${uri} is not listed in '${ref.key}'`);
			if (expected.size !== bytes.byteLength || expected.digest !== sha256Digest(bytes)) {
				throw new Error(`skill file ${uri} failed size/digest verification`);
			}
		}
		return { bytes, isBinary };
	};

	const manifest = await readChecked(ref.skill.uri);
	const files: SkillFileEntry[] = [{ path: "SKILL.md", content: manifest.bytes.toString("utf8") }];
	if (scope === "all" && verified) {
		for (const uri of listed.keys()) {
			const rel = relativeSkillPath(ref.skill.uri, uri);
			if (!rel || rel === "SKILL.md") continue;
			const file = await readChecked(uri);
			files.push(
				file.isBinary
					? { path: rel, content: file.bytes.toString("base64"), isBinary: true }
					: { path: rel, content: file.bytes.toString("utf8") },
			);
		}
	}
	return { files, verified, servedBy: owner };
}
