/**
 * Deterministic, collision-safe mapping between MCP resource URIs and the
 * read-only `/mcp/<server>/...` sandbox VFS paths that expose them (#229).
 *
 * Layout: `/mcp/<server>/<scheme>/<authority-or-_>/<path...>`.
 *
 * - Every segment is percent-encoded down to a POSIX- and shell-safe alphabet,
 *   so a URI can never inject `/`, `..`, NUL, or a backslash (which the VFS
 *   write guard treats as a host-shaped path).
 * - Opaque URIs (`memo:notes`) have no authority and use `_` in its slot.
 * - An empty final path segment (`https://h/`, `https://h/docs/`) maps to a
 *   leaf named `_`.
 * - Query strings and fragments are encoded into the leaf (`%3F…` / `%23…`)
 *   BEFORE the extension, so `img.png?size=2` still ends in `.png` and the
 *   read/search tools see the real file type.
 *
 * Two URIs can still land on the same base path (`file:///a` is a file while
 * `file:///a/b` makes `a` a directory; or two encodings that decode alike).
 * {@link buildResourcePathIndex} resolves those deterministically by sorting
 * URIs and suffixing `~N` before the extension, and keeps both directions
 * (path → URI, URI → path) in its index, so the mapping is index-backed and
 * reversible for every listed resource.
 */

/** VFS mount point for the MCP resource filesystem. */
export const MCP_RESOURCE_MOUNT = "/mcp";

/** Characters that pass through a segment unencoded. */
const SAFE_SEGMENT_CHAR = /[A-Za-z0-9._~!$&'()+,;=@-]/;

/** A file extension worth preserving at the leaf (`.png`, `.md`, `.json`, `.tar.gz` keeps `.gz`). */
const EXTENSION_RE = /\.[A-Za-z0-9]{1,10}$/;

/** URI scheme per RFC 3986 §3.1. */
const SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/s;

function percentEncodeChar(ch: string): string {
	return Array.from(Buffer.from(ch, "utf8"))
		.map((b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`)
		.join("");
}

/**
 * Encode one raw (already URI-decoded) segment into the safe alphabet. `.` and
 * `..` are encoded whole so they never act as relative-path components; the
 * empty segment becomes `_`.
 */
export function encodeResourcePathSegment(raw: string, encodeDots = false): string {
	if (raw === "") return "_";
	if (raw === "." || raw === "..") return raw.replace(/\./g, "%2E");
	let out = "";
	for (const ch of raw) {
		if (ch === "." && encodeDots) out += "%2E";
		else out += SAFE_SEGMENT_CHAR.test(ch) ? ch : percentEncodeChar(ch);
	}
	return out;
}

function safeDecode(segment: string): string {
	try {
		return decodeURIComponent(segment);
	} catch {
		return segment;
	}
}

/** Split a leaf into `[stem, extension]`; extension is "" when absent. */
function splitExtension(leaf: string): [string, string] {
	const match = EXTENSION_RE.exec(leaf);
	if (!match || match.index === 0) return [leaf, ""];
	return [leaf.slice(0, match.index), match[0]];
}

/**
 * Map a resource URI to its path segments below the server directory:
 * `[scheme, authority-or-_, ...path]`. Pure; never returns an empty list.
 */
export function resourceUriToSegments(uri: string): string[] {
	const schemeMatch = SCHEME_RE.exec(uri);
	const scheme = schemeMatch ? (schemeMatch[1] ?? "").toLowerCase() : "_";
	let rest = schemeMatch ? (schemeMatch[2] ?? "") : uri;

	let fragment: string | undefined;
	const hashAt = rest.indexOf("#");
	if (hashAt >= 0) {
		fragment = rest.slice(hashAt + 1);
		rest = rest.slice(0, hashAt);
	}
	let query: string | undefined;
	const queryAt = rest.indexOf("?");
	if (queryAt >= 0) {
		query = rest.slice(queryAt + 1);
		rest = rest.slice(0, queryAt);
	}

	let authority = "";
	let path = rest;
	if (rest.startsWith("//")) {
		const slashAt = rest.indexOf("/", 2);
		authority = slashAt >= 0 ? rest.slice(2, slashAt) : rest.slice(2);
		path = slashAt >= 0 ? rest.slice(slashAt) : "";
	}

	const rawPathSegments = path.replace(/^\/+/, "").split("/");
	// `https://host` (no path) and `https://host/dir/` (trailing slash) both
	// end in an empty leaf, rendered `_`.
	const pathSegments = rawPathSegments.map((s) => encodeResourcePathSegment(safeDecode(s)));

	const suffix =
		(query !== undefined ? `%3F${encodeResourcePathSegment(safeDecode(query), true)}` : "") +
		(fragment !== undefined ? `%23${encodeResourcePathSegment(safeDecode(fragment), true)}` : "");
	if (suffix) {
		const last = pathSegments.length - 1;
		const [stem, ext] = splitExtension(pathSegments[last] ?? "_");
		pathSegments[last] = `${stem}${suffix}${ext}`;
	}

	return [
		encodeResourcePathSegment(scheme),
		encodeResourcePathSegment(safeDecode(authority)),
		...pathSegments,
	];
}

/**
 * Base mount-relative path (`/<server>/<scheme>/...`) for one resource, before
 * collision resolution. Use {@link buildResourcePathIndex} when the full
 * inventory is known; this is the path a resource gets whenever it does not
 * collide.
 */
export function resourceUriToRelativePath(serverName: string, uri: string): string {
	return `/${[encodeResourcePathSegment(serverName), ...resourceUriToSegments(uri)].join("/")}`;
}

/** Absolute VFS path (`/mcp/<server>/...`) for one resource, before collision resolution. */
export function mcpResourcePath(serverName: string, uri: string): string {
	return `${MCP_RESOURCE_MOUNT}${resourceUriToRelativePath(serverName, uri)}`;
}

export interface ResourcePathEntry {
	serverName: string;
	uri: string;
}

export interface ResourcePathIndex {
	/** Mount-relative file path → resource. */
	byPath: Map<string, ResourcePathEntry>;
	/** `${serverName}\0${uri}` → mount-relative file path. */
	byUri: Map<string, string>;
	/** Mount-relative directory path (incl. "/") → sorted child names. */
	dirs: Map<string, string[]>;
}

/** Key for {@link ResourcePathIndex.byUri}. */
export function resourceIndexKey(serverName: string, uri: string): string {
	return `${serverName}\0${uri}`;
}

function parentDirs(path: string): string[] {
	const parts = path.split("/").filter(Boolean);
	const dirs: string[] = [];
	for (let i = 0; i < parts.length - 1; i++) dirs.push(`/${parts.slice(0, i + 1).join("/")}`);
	return dirs;
}

function withCollisionSuffix(path: string, n: number): string {
	const slashAt = path.lastIndexOf("/");
	const dir = path.slice(0, slashAt);
	const [stem, ext] = splitExtension(path.slice(slashAt + 1));
	return `${dir}/${stem}~${n}${ext}`;
}

/**
 * Build the collision-free, bidirectional path index for a set of resources.
 * `servers` lists server directories that exist even with zero resources.
 *
 * Deterministic: entries are sorted by (server, uri) and duplicates dropped,
 * so the same inventory always yields the same paths. A base path that is
 * also a directory prefix of another resource, or that an earlier entry has
 * already claimed, takes the first free `~N` suffix that is neither claimed,
 * a directory, nor another entry's base path.
 */
export function buildResourcePathIndex(
	entries: Iterable<ResourcePathEntry>,
	servers: Iterable<string> = [],
): ResourcePathIndex {
	const seen = new Set<string>();
	const sorted: ResourcePathEntry[] = [];
	for (const entry of entries) {
		const key = resourceIndexKey(entry.serverName, entry.uri);
		if (seen.has(key)) continue;
		seen.add(key);
		sorted.push(entry);
	}
	sorted.sort((a, b) =>
		a.serverName === b.serverName
			? a.uri < b.uri
				? -1
				: a.uri > b.uri
					? 1
					: 0
			: a.serverName < b.serverName
				? -1
				: 1,
	);

	const basePaths = sorted.map((e) => resourceUriToRelativePath(e.serverName, e.uri));
	const baseSet = new Set(basePaths);
	const dirPrefixes = new Set<string>();
	for (const p of basePaths) for (const d of parentDirs(p)) dirPrefixes.add(d);

	const byPath = new Map<string, ResourcePathEntry>();
	const byUri = new Map<string, string>();
	sorted.forEach((entry, i) => {
		const base = basePaths[i] as string;
		let candidate = base;
		let n = 0;
		while (
			byPath.has(candidate) ||
			dirPrefixes.has(candidate) ||
			(candidate !== base && baseSet.has(candidate))
		) {
			n++;
			candidate = withCollisionSuffix(base, n);
		}
		byPath.set(candidate, entry);
		byUri.set(resourceIndexKey(entry.serverName, entry.uri), candidate);
	});

	const children = new Map<string, Set<string>>([["/", new Set()]]);
	const addChild = (dir: string, name: string): void => {
		let set = children.get(dir);
		if (!set) {
			set = new Set();
			children.set(dir, set);
		}
		set.add(name);
	};
	for (const server of servers) addChild("/", encodeResourcePathSegment(server));
	for (const path of byPath.keys()) {
		const parts = path.split("/").filter(Boolean);
		for (let i = 0; i < parts.length; i++) {
			const dir = i === 0 ? "/" : `/${parts.slice(0, i).join("/")}`;
			addChild(dir, parts[i] as string);
		}
	}
	for (const server of servers) {
		const dir = `/${encodeResourcePathSegment(server)}`;
		if (!children.has(dir)) children.set(dir, new Set());
	}

	const dirs = new Map<string, string[]>();
	for (const [dir, names] of children) dirs.set(dir, [...names].sort());
	return { byPath, byUri, dirs };
}
