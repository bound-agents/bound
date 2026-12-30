/**
 * Guest root layer manifests (#817).
 *
 * A manifest describes the overlay upper layer of a distro guest's root: what
 * the guest changed relative to its read-only image, whatever program made
 * the change. Files are named by the SHA-256 of their bytes, which live in
 * the host's object store (`./store`), never in the manifest. The canonical
 * serialization (entries sorted by path, fixed key order) makes equal layers
 * hash equally, and the manifest's own hash is what the replicated row names.
 */

import { posix } from "node:path";

export const GUEST_LAYER_FORMAT_VERSION = 1;

interface EntryBase {
	/** Path relative to `/`, e.g. `usr/local/bin/bun`. */
	path: string;
}

export interface LayerFileEntry extends EntryBase {
	type: "file";
	mode: number;
	uid: number;
	gid: number;
	mtime: number;
	size: number;
	hash: string;
}

interface LayerDirEntry extends EntryBase {
	type: "dir";
	mode: number;
	uid: number;
	gid: number;
	mtime: number;
	/**
	 * Everything the guest shows beneath this directory is in the layer: on apply,
	 * children the layer lacks are removed. Never set above a listed directory
	 * that lacks it (see {@link normalizeManifest}).
	 */
	opaque?: boolean;
}

interface LayerSymlinkEntry extends EntryBase {
	type: "symlink";
	uid: number;
	gid: number;
	mtime: number;
	target: string;
}

/** The guest deleted the image's copy of this path. */
interface LayerWhiteoutEntry extends EntryBase {
	type: "whiteout";
}

export type LayerEntry = LayerFileEntry | LayerDirEntry | LayerSymlinkEntry | LayerWhiteoutEntry;

/**
 * Which publishes a layer took in (#924): per host its latest publish stamp,
 * and `<manifest sha256>: generation` for a layer whose manifest has no `seen`.
 */
export type LayerSeen = Readonly<Record<string, number>>;

export interface LayerManifest {
	v: typeof GUEST_LAYER_FORMAT_VERSION;
	/** `/usr/lib/kw-distro` of the image (e.g. `alpine`). */
	distro: string;
	/** `uname -m` in the guest. */
	arch: string;
	/** `/usr/lib/kw-image` of the image the layer was captured over. */
	image: string;
	entries: LayerEntry[];
	/**
	 * Absent in captures and in layers published by v0.0.350 or earlier, whose
	 * parser ignores it. The replicated row cannot carry it: its schema is strict.
	 */
	seen?: LayerSeen;
}

/**
 * Paths never captured or applied: guest secrets, volatile state, and mount
 * points the sandbox fills itself (the synced `/home/user` and `/tmp`, the
 * data disk, MCP resources). `*` matches any run of characters, `/` included.
 */
export const GUEST_LAYER_EXCLUDES: readonly string[] = [
	// Mount points and volatile state.
	"data",
	"dev",
	"home",
	"lost+found",
	"mcp",
	"media",
	"mnt",
	"proc",
	"run",
	"sys",
	"tmp",
	"var/cache",
	"var/lock",
	"var/log",
	"var/run",
	"var/tmp",
	"etc/hostname",
	"etc/hosts",
	"etc/mtab",
	"etc/resolv.conf",
	// Credentials and host keys.
	"etc/shadow",
	"etc/shadow-",
	"etc/gshadow",
	"etc/gshadow-",
	"etc/ssh/ssh_host_*",
	"root/.aws",
	"root/.azure",
	"root/.config/gcloud",
	"root/.config/gh",
	"root/.docker",
	"root/.git-credentials",
	"root/.gnupg",
	"root/.kube",
	"root/.netrc",
	"root/.npmrc",
	"root/.pypirc",
	"root/.ssh",
	"root/.cargo/credentials*",
	"root/.terraform.d/credentials.tfrc.json",
	"root/.vault-token",
	"root/.pgpass",
	"root/.my.cnf",
	"root/.yarnrc.yml",
	"root/.bunfig.toml",
	"root/.config/rclone",
	"root/.s3cfg",
	"root/.boto",
	"root/.m2/settings.xml",
	"root/.gem/credentials",
	"root/.huggingface",
	// Credentials of the shimmed coding tools (agent CLIs installed in the guest).
	"root/.claude",
	"root/.claude.json",
	"root/.claude.json.backup",
	"root/.codex",
	"root/.gemini",
	"root/.config/opencode",
	"root/.local/share/opencode",
	"root/.config/github-copilot",
	"root/.copilot",
	// Histories and caches.
	"root/.*_history",
	"root/.lesshst",
	"root/.viminfo",
	"root/.wget-hsts",
	"root/.cache",
	"root/.npm",
	"root/.bun/install/cache",
];

function globToRegExp(pattern: string): RegExp {
	const body = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
	return new RegExp(`^${body}(?:/.*)?$`);
}

const EXCLUDE_PATTERNS = GUEST_LAYER_EXCLUDES.map(globToRegExp);

/** Whether `path` (relative, no leading `/`) falls under {@link GUEST_LAYER_EXCLUDES}. */
export function isExcludedLayerPath(path: string): boolean {
	return EXCLUDE_PATTERNS.some((re) => re.test(path));
}

/**
 * Whether `path` is excluded or is a directory some excluded path could lie
 * beneath, at any depth. A pattern's literal part before its first `*` decides:
 * `path/` is a prefix of that literal, or (since `*` spans `/`) starts with it.
 * So `root/.*_history` makes every `root/.<name>` directory a holder, as
 * `root/.local/share/fish/fish_history` is excluded.
 */
export function holdsExcludedPath(path: string): boolean {
	if (isExcludedLayerPath(path)) return true;
	const dir = `${path}/`;
	return GUEST_LAYER_EXCLUDES.some((x) => {
		const star = x.indexOf("*");
		const literal = star < 0 ? x : x.slice(0, star);
		return literal.startsWith(dir) || (star >= 0 && dir.startsWith(literal));
	});
}

/**
 * Whether `path` is a relative path the layer can carry: non-empty, no `.`,
 * `..` or empty components, no NUL or newline (guest scripts read path lists
 * a line at a time).
 */
export function isValidLayerPath(path: string): boolean {
	if (path === "" || path.startsWith("/") || /[\0\n\r]/.test(path)) return false;
	return path.split("/").every((c) => c !== "" && c !== "." && c !== "..");
}

const HASH = /^[0-9a-f]{64}$/;

export function isObjectHash(value: unknown): value is string {
	return typeof value === "string" && HASH.test(value);
}

function canonicalEntry(e: LayerEntry): Record<string, unknown> {
	switch (e.type) {
		case "file":
			return {
				path: e.path,
				type: e.type,
				mode: e.mode,
				uid: e.uid,
				gid: e.gid,
				mtime: e.mtime,
				size: e.size,
				hash: e.hash,
			};
		case "dir":
			return {
				path: e.path,
				type: e.type,
				mode: e.mode,
				uid: e.uid,
				gid: e.gid,
				mtime: e.mtime,
				...(e.opaque ? { opaque: true } : {}),
			};
		case "symlink":
			return {
				path: e.path,
				type: e.type,
				uid: e.uid,
				gid: e.gid,
				mtime: e.mtime,
				target: e.target,
			};
		default:
			return { path: e.path, type: e.type };
	}
}

function byPath(a: { path: string }, b: { path: string }): number {
	return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/** Canonical JSON of `manifest` (entries sorted by path). */
export function serializeManifest(manifest: LayerManifest): string {
	const entries = [...manifest.entries].sort(byPath).map(canonicalEntry);
	return JSON.stringify({
		v: manifest.v,
		distro: manifest.distro,
		arch: manifest.arch,
		image: manifest.image,
		entries,
		...(manifest.seen ? { seen: sortedSeen(manifest.seen) } : {}),
	});
}

function sortedSeen(seen: LayerSeen): LayerSeen {
	return Object.fromEntries(Object.entries(seen).sort(([a], [b]) => (a < b ? -1 : 1)));
}

const MAX_SEEN_KEYS = 1024;
/** Highest stamp; far above any clock in milliseconds. */
export const MAX_SEEN_VALUE = 2 ** 52;

/**
 * A valid {@link LayerSeen}, or undefined: a malformed one counts as absent. A
 * larger stamp is lowered to the limit, so one host's cannot void all others.
 */
export function parseSeen(value: unknown): LayerSeen | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const entries = Object.entries(value);
	if (entries.length > MAX_SEEN_KEYS) return undefined;
	for (const [key, n] of entries) {
		if (key === "" || key.length > 128 || !isInt(n)) return undefined;
	}
	return Object.fromEntries(entries.map(([key, n]) => [key, Math.min(n, MAX_SEEN_VALUE)]));
}

/**
 * A manifest with entries sorted, duplicate paths dropped (last wins), and
 * `opaque` cleared on every directory above a listed one that is not opaque:
 * that descendant still shows image files, so the ancestor does not hide the
 * image. v0.0.342 to v0.0.346 checked direct children only and published such
 * flags, and their apply removes the descendant's image files (#901). A
 * directory really deleted and recreated has only opaque directories beneath it.
 */
export function normalizeManifest(manifest: LayerManifest): LayerManifest {
	const byKey = new Map<string, LayerEntry>();
	for (const e of manifest.entries) byKey.set(e.path, e);
	for (const e of [...byKey.values()]) {
		if (e.type !== "dir" || e.opaque) continue;
		for (const path of ancestorsOf(e.path)) {
			const parent = byKey.get(path);
			if (parent?.type !== "dir" || !parent.opaque) continue;
			const { opaque: _, ...rest } = parent;
			byKey.set(path, rest);
		}
	}
	return { ...manifest, entries: [...byKey.values()].sort(byPath) };
}

/**
 * Directories of a stored manifest, as written, that an apply by v0.0.342 to
 * v0.0.346 emptied of image files: not opaque, beneath one flagged opaque. Maps
 * each to the layer's paths, so later deletions can be told apart.
 */
export function wronglyPrunedDirs(text: string): { dirs: string[]; paths: Set<string> } {
	const raw = JSON.parse(text) as { entries?: { path: string; type: string; opaque?: boolean }[] };
	const entries = Array.isArray(raw?.entries) ? raw.entries : [];
	const opaque = new Set(entries.filter((e) => e.type === "dir" && e.opaque).map((e) => e.path));
	return {
		dirs: entries
			.filter(
				(e) => e.type === "dir" && !e.opaque && ancestorsOf(e.path).some((p) => opaque.has(p)),
			)
			.map((e) => e.path),
		paths: new Set(entries.map((e) => e.path)),
	};
}

function isInt(value: unknown, min = 0): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= min;
}

/**
 * Parse and validate a manifest received from a peer. Throws on anything a
 * well-behaved capture never produces, including excluded or unsafe paths.
 */
export function parseManifest(text: string): LayerManifest {
	const raw = JSON.parse(text) as Record<string, unknown>;
	if (raw?.v !== GUEST_LAYER_FORMAT_VERSION) throw new Error("unsupported layer manifest version");
	const distro = raw.distro;
	if (typeof distro !== "string" || !/^[a-z0-9]+$/.test(distro)) {
		throw new Error("layer manifest has no valid distro");
	}
	if (typeof raw.arch !== "string" || typeof raw.image !== "string") {
		throw new Error("layer manifest has no arch or image");
	}
	if (!Array.isArray(raw.entries)) throw new Error("layer manifest has no entries");
	const entries: LayerEntry[] = [];
	for (const item of raw.entries as Record<string, unknown>[]) {
		const path = item?.path;
		if (typeof path !== "string" || !isValidLayerPath(path) || isExcludedLayerPath(path)) {
			throw new Error(`layer manifest entry has an invalid path ${JSON.stringify(path)}`);
		}
		const owned =
			isInt(item.uid) && isInt(item.gid) && isInt(item.mtime)
				? (item as unknown as LayerEntry)
				: null;
		switch (item.type) {
			case "file":
				if (!owned || !isInt(item.mode) || !isInt(item.size) || !isObjectHash(item.hash)) break;
				entries.push({
					path,
					type: "file",
					mode: (item.mode as number) & 0o7777,
					uid: item.uid as number,
					gid: item.gid as number,
					mtime: item.mtime as number,
					size: item.size as number,
					hash: item.hash as string,
				});
				continue;
			case "dir":
				if (!owned || !isInt(item.mode)) break;
				entries.push({
					path,
					type: "dir",
					mode: (item.mode as number) & 0o7777,
					uid: item.uid as number,
					gid: item.gid as number,
					mtime: item.mtime as number,
					...(item.opaque === true ? { opaque: true } : {}),
				});
				continue;
			case "symlink":
				if (!owned || typeof item.target !== "string" || /[\0\n]/.test(item.target)) break;
				entries.push({
					path,
					type: "symlink",
					uid: item.uid as number,
					gid: item.gid as number,
					mtime: item.mtime as number,
					target: item.target,
				});
				continue;
			case "whiteout":
				entries.push({ path, type: "whiteout" });
				continue;
		}
		throw new Error(`layer manifest entry ${path} is malformed`);
	}
	const seen = parseSeen(raw.seen);
	const manifest = normalizeManifest({
		v: GUEST_LAYER_FORMAT_VERSION,
		distro,
		arch: raw.arch,
		image: raw.image,
		entries,
		...(seen ? { seen } : {}),
	});
	const unsafe = manifestStructureError(manifest);
	if (unsafe) throw new Error(`refusing layer manifest: ${unsafe}`);
	return manifest;
}

export function ancestorsOf(path: string): string[] {
	const out: string[] = [];
	for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
		out.push(path.slice(0, i));
	}
	return out;
}

const MAX_LINK_HOPS = 40;
/** Path components one chain may walk before it counts as not resolving. */
const MAX_LINK_STEPS = 1024;

/**
 * Where symlink `path -> target` leads, as a root-relative path ("" is the
 * root), resolved as the guest kernel does: one component at a time from the
 * link's directory, following a link as soon as it is reached, so a later
 * `..` applies to where the link led (#918). `..` at the root stays there.
 * Null when the chain takes more than {@link MAX_LINK_HOPS} links or
 * {@link MAX_LINK_STEPS} components. `visit` sees every path the walk passes
 * through; `visitLink` every link it follows. `longest` is the length of the
 * longest key in `links`.
 */
function resolveLinkChain(
	path: string,
	target: string,
	links: ReadonlyMap<string, string>,
	longest: number,
	visit: (resolved: string) => void,
	visitLink?: (path: string) => void,
): string | null {
	// Components still to walk, the next one last.
	const pending: string[] = [];
	const queue = (text: string) => {
		const parts = text.split("/");
		for (let i = parts.length - 1; i >= 0; i--) pending.push(parts[i] as string);
	};
	queue(target);
	if (!target.startsWith("/")) queue(posix.dirname(path));
	// resolved[i] is the path of the first i + 1 components walked so far.
	const resolved: string[] = [];
	let hops = 0;
	for (let steps = 0; pending.length > 0; steps++) {
		if (steps >= MAX_LINK_STEPS) return null;
		const name = pending.pop() as string;
		if (name === "" || name === ".") continue;
		if (name === "..") {
			resolved.pop();
			continue;
		}
		const at = resolved.length === 0 ? name : `${resolved[resolved.length - 1]}/${name}`;
		visit(at);
		const next = at.length <= longest ? links.get(at) : undefined;
		if (next === undefined) {
			resolved.push(at);
			continue;
		}
		visitLink?.(at);
		if (++hops > MAX_LINK_HOPS) return null;
		queue(next);
		if (next.startsWith("/")) resolved.length = 0;
	}
	return resolved[resolved.length - 1] ?? "";
}

/** Unsafe symlinks of one set of entries. */
interface UnsafeLinks {
	/** Why the first one (in entry order) is unsafe, and the links its chain passes through. */
	reason: string;
	chain: ReadonlySet<string>;
	/** Links any unsafe chain passes through, sorted. */
	all: string[];
}

/**
 * Symlinks of `entries` whose chain (through `extraLinks` too) reaches an
 * excluded path or loops, or null. One pass, at most {@link MAX_LINK_HOPS}
 * hops per link.
 */
function unsafeLayerLinks(
	entries: readonly LayerEntry[],
	extraLinks: ReadonlyMap<string, string> = new Map(),
): UnsafeLinks | null {
	const links = new Map(extraLinks);
	for (const e of entries) {
		if (e.type === "symlink") links.set(e.path, e.target);
		else links.delete(e.path);
	}
	let longest = 0;
	for (const p of links.keys()) longest = Math.max(longest, p.length);
	let first: { reason: string; chain: Set<string> } | null = null;
	const all = new Set<string>();
	for (const e of entries) {
		if (e.type !== "symlink") continue;
		let excluded = "";
		const chain = new Set([e.path]);
		const end = resolveLinkChain(
			e.path,
			e.target,
			links,
			longest,
			(p) => {
				if (!excluded && p !== "" && isExcludedLayerPath(p)) excluded = p;
			},
			(p) => chain.add(p),
		);
		if (end !== null && !excluded) continue;
		for (const path of chain) all.add(path);
		first ??= {
			reason: `symlink ${printable(e.path)} -> ${printable(e.target)} ${end === null ? "does not resolve" : `leads to excluded /${printable(excluded)}`}`,
			chain,
		};
	}
	return first && { ...first, all: [...all].sort() };
}

const MAX_LISTED_PATHS = 10;
const MAX_PATH_CHARS = 200;

function printable(path: string): string {
	const text = path.replace(/\p{Cc}/gu, "?");
	return text.length > MAX_PATH_CHARS ? `${text.slice(0, MAX_PATH_CHARS)}...` : text;
}

/** `paths` for a warning: absolute, at most {@link MAX_LISTED_PATHS}, long names cut. */
export function describePaths(paths: readonly string[]): string {
	const shown = paths.slice(0, MAX_LISTED_PATHS).map((p) => `/${printable(p)}`);
	const more = paths.length - shown.length;
	return shown.join(", ") + (more > 0 ? ` and ${more} more` : "");
}

/**
 * Symlinks that are safe on each host form a loop or reach an excluded path
 * once combined. Nothing is applied or published until one of them changes.
 */
export class GuestLayerLinkConflictError extends Error {
	constructor(
		readonly reason: string,
		/** Every link an unsafe chain passes through. */
		readonly links: readonly string[],
		/** Those the shared layer does not hold: this guest can change them. */
		readonly localLinks: readonly string[] = [],
	) {
		super(
			`symlinks cannot be shared safely: ${reason}. Nothing was applied or published. ${
				localLinks.length > 0
					? `In this guest, point these symlinks somewhere safe, or delete them if they did not replace a distro file: ${describePaths(localLinks)}`
					: `Symlinks involved: ${describePaths(links)}`
			}`,
		);
		this.name = "GuestLayerLinkConflictError";
	}
}

/**
 * Throw {@link GuestLayerLinkConflictError} when `manifest`, made of what this
 * guest holds and `shared`, has an unsafe symlink. `shared` is safe by itself,
 * so every unsafe chain has a link it lacks, and the error names those.
 */
export function refuseUnsafeLinks(manifest: LayerManifest, shared: LayerManifest | null): void {
	const unsafe = unsafeLayerLinks(manifest.entries);
	if (!unsafe) return;
	const target = (m: LayerManifest | null) =>
		new Map(
			(m?.entries ?? []).flatMap((e): [string, string][] =>
				e.type === "symlink" ? [[e.path, e.target]] : [],
			),
		);
	const ours = target(manifest);
	const theirs = target(shared);
	throw new GuestLayerLinkConflictError(
		unsafe.reason,
		unsafe.all,
		unsafe.all.filter((p) => ours.get(p) !== theirs.get(p)),
	);
}

/**
 * Why `manifest` cannot be applied without writing through a link or
 * wedging halfway, or null. Refuses an entry with a non-directory ancestor in
 * the manifest (or a symlink ancestor in `from`, the layer the target holds
 * now), and symlinks that lead, directly or through a chain of links, to an
 * excluded path.
 */
export function manifestStructureError(
	manifest: LayerManifest,
	from?: LayerManifest | null,
): string | null {
	const byPath = new Map(manifest.entries.map((e) => [e.path, e]));
	// Every link the target holds counts, unless the new layer puts the identical
	// link there: a link the new layer turns into a directory is removed first
	// (planApply), anything else beneath one is refused here.
	const held = new Map<string, string>();
	for (const e of from?.entries ?? []) {
		if (e.type !== "symlink") continue;
		const next = byPath.get(e.path);
		if (next?.type === "symlink" && next.target === e.target) continue;
		held.set(e.path, e.target);
	}
	// A path whose type changes is removed before extraction; one that holds an
	// excluded path cannot be removed, so the layer is refused instead.
	for (const e of from?.entries ?? []) {
		const next = byPath.get(e.path);
		if (!next || e.type === "whiteout" || next.type === "whiteout" || next.type === e.type)
			continue;
		if (holdsExcludedPath(e.path)) {
			return `${e.path} changes from a ${e.type} to a ${next.type} but holds excluded paths, so it cannot be removed first`;
		}
	}
	for (const e of manifest.entries) {
		for (const parent of ancestorsOf(e.path)) {
			const p = byPath.get(parent);
			if (p && p.type !== "dir") return `${e.path} lies beneath ${parent}, which is a ${p.type}`;
			if (!p && held.has(parent)) return `${e.path} lies beneath symlink ${parent} on the target`;
		}
	}
	// Omitted links that planApply can safely remove no longer participate in
	// surviving links' chains. Keep the stricter ancestor checks above: an
	// unlisted symlink parent is still refused (#904). Protected holders are
	// never removed, so their links must continue to count here.
	const remainingLinks = new Map(
		[...held].filter(([path]) => byPath.has(path) || holdsExcludedPath(path)),
	);
	const unsafe = unsafeLayerLinks(manifest.entries, remainingLinks);
	if (!unsafe) return null;
	// A protected link only the target holds: the layer cannot remove it.
	const stuck = [...unsafe.chain].filter((path) => !byPath.has(path)).sort();
	if (stuck.length === 0) return unsafe.reason;
	return `${unsafe.reason}; the shared layer no longer has ${describePaths(stuck)} but cannot delete it, so delete ${describePaths(stuck)} in this guest`;
}

/** Entries of `entries` with a non-directory ancestor among them. */
function entriesUnderNonDirs(entries: readonly LayerEntry[]): Set<string> {
	const byPath = new Map(entries.map((e) => [e.path, e]));
	const out = new Set<string>();
	for (const e of entries) {
		for (const parent of ancestorsOf(e.path)) {
			const p = byPath.get(parent);
			if (p && p.type !== "dir") {
				out.add(e.path);
				break;
			}
		}
	}
	return out;
}

/**
 * Whether two entries put the same thing at a path. Modification times are
 * ignored: two hosts that install the same bytes at different times agree.
 */
export function sameEntry(a: LayerEntry | undefined, b: LayerEntry | undefined): boolean {
	if (!a || !b) return a === b;
	if (a.type !== b.type || a.path !== b.path) return false;
	switch (a.type) {
		case "file": {
			const o = b as LayerFileEntry;
			return a.hash === o.hash && a.mode === o.mode && a.uid === o.uid && a.gid === o.gid;
		}
		case "dir": {
			const o = b as LayerDirEntry;
			return a.mode === o.mode && a.uid === o.uid && a.gid === o.gid && !!a.opaque === !!o.opaque;
		}
		case "symlink": {
			const o = b as LayerSymlinkEntry;
			return a.target === o.target && a.uid === o.uid && a.gid === o.gid;
		}
		default:
			return true;
	}
}

/** Entries without the whiteouts beneath an opaque directory, which hides the image by itself. */
function effectiveEntries(manifest: LayerManifest): LayerEntry[] {
	const opaque = new Set(
		manifest.entries.filter((e) => e.type === "dir" && e.opaque).map((e) => e.path),
	);
	return manifest.entries.filter(
		(e) => e.type !== "whiteout" || !ancestorsOf(e.path).some((p) => opaque.has(p)),
	);
}

/**
 * Whether two manifests describe the same layer. Modification times are left
 * out, and so are whiteouts beneath an opaque directory: applying one leaves
 * them on the target but not on the host that recreated the directory, and
 * counting them made the two hosts publish in turn without end (#904).
 */
export function sameLayer(a: LayerManifest, b: LayerManifest): boolean {
	const left = effectiveEntries(a);
	const right = effectiveEntries(b);
	if (left.length !== right.length) return false;
	const other = new Map(right.map((e) => [e.path, e]));
	return left.every((e) => sameEntry(e, other.get(e.path)));
}

export interface MergeResult {
	manifest: LayerManifest;
	/** Content conflicts, restored directory ancestors, and dropped descendants. */
	conflicts: string[];
}

function entryTime(e: LayerEntry | undefined): number {
	return e && e.type !== "whiteout" ? e.mtime : 0;
}

/** A total order, including times even when content agrees: never depend on which host is local. */
function preferEntry(a: LayerEntry | undefined, b: LayerEntry | undefined): LayerEntry | undefined {
	if (entryTime(a) !== entryTime(b)) return entryTime(a) > entryTime(b) ? a : b;
	const ak = a ? JSON.stringify(canonicalEntry(a)) : "";
	const bk = b ? JSON.stringify(canonicalEntry(b)) : "";
	return ak > bk ? a : b;
}

/** Whether one of two entries deletes the image directory the other only changes something in. */
function deletionOfImageDir(a: LayerEntry | undefined, b: LayerEntry | undefined) {
	const whiteout = a?.type === "whiteout" ? a : b?.type === "whiteout" ? b : undefined;
	const dir = whiteout === a ? b : a;
	return dir?.type === "dir" && !dir.opaque ? whiteout : undefined;
}

/**
 * Three-way merge: one-sided changes win, content conflicts use mtime then
 * canonical entry order. A file, link or new directory one side added or
 * changed outlives the other side's deletion of a directory above it, whether
 * that deletion is a missing entry or a whiteout; the directory is restored.
 * With nothing such beneath it, the deletion wins. A winning file or link
 * drops what lies beneath it. Missing ancestors absent from all inputs are
 * directories in the base image.
 *
 * Links are never dropped. When the combined links loop or reach an excluded
 * path, the merge throws {@link GuestLayerLinkConflictError} and each host
 * keeps what it has. Dropping one instead would make apply delete the path,
 * which hides an image file there and spreads as a deletion.
 *
 * Swapping `local` and `remote` gives the same result. With three or more
 * hosts, the order in which pairs merge can change it.
 */
export function mergeManifests(
	base: LayerManifest | null,
	local: LayerManifest,
	remote: LayerManifest,
): MergeResult {
	const b = new Map((base?.entries ?? []).map((e) => [e.path, e]));
	const l = new Map(local.entries.map((e) => [e.path, e]));
	const r = new Map(remote.entries.map((e) => [e.path, e]));
	const paths = new Set([...b.keys(), ...l.keys(), ...r.keys()]);
	const out = new Map<string, LayerEntry>();
	const conflicts = new Set<string>();
	for (const path of paths) {
		const be = b.get(path);
		const le = l.get(path);
		const re = r.get(path);
		let pick: LayerEntry | undefined;
		if (sameEntry(le, re)) pick = preferEntry(le, re);
		else if (sameEntry(be, le)) pick = re;
		else if (sameEntry(be, re)) pick = le;
		else {
			pick = deletionOfImageDir(le, re) ?? preferEntry(le, re);
			conflicts.add(path);
		}
		if (pick) out.set(path, pick);
	}
	// A deleted image directory gives way to what was added beneath it (and is
	// restored below). A directory that is not opaque shows image files, so it is
	// the image's own and adds nothing by itself.
	for (const e of [...out.values()]) {
		if (e.type === "whiteout" || (e.type === "dir" && !e.opaque)) continue;
		for (const path of ancestorsOf(e.path)) {
			if (out.get(path)?.type !== "whiteout") continue;
			out.delete(path);
			conflicts.add(path);
		}
	}
	// Drop blocked descendants first, so they cannot resurrect directories above
	// a winning non-directory. Whiteouts alone never resurrect a deleted subtree.
	const orphans = entriesUnderNonDirs([...out.values()]);
	for (const path of orphans) {
		out.delete(path);
		conflicts.add(path);
	}
	for (const e of [...out.values()]) {
		if (e.type === "whiteout") continue;
		for (const path of ancestorsOf(e.path)) {
			if (out.has(path)) continue;
			const candidates = [l.get(path), r.get(path)].filter(
				(d): d is LayerDirEntry => d?.type === "dir",
			);
			const be = b.get(path);
			const restored = candidates.length
				? candidates.reduce<LayerEntry | undefined>(preferEntry, undefined)
				: be?.type === "dir"
					? be
					: undefined;
			if (restored) {
				out.set(path, restored);
				conflicts.add(path);
			}
		}
	}
	for (const e of [...out.values()]) {
		if (e.type !== "whiteout") continue;
		if (ancestorsOf(e.path).some((p) => !out.has(p) && b.has(p))) {
			out.delete(e.path);
			conflicts.add(e.path);
		}
	}
	// Image is descriptive, not a version ordering. Choose a stable header too.
	const header = local.image > remote.image ? local : remote;
	// The caller records what a published merge has seen.
	const { seen: _, ...layer } = header;
	const merged = normalizeManifest({ ...layer, entries: [...out.values()] });
	const whiteouts = exposedWhiteouts(merged, l, r);
	for (const e of whiteouts) conflicts.delete(e.path);
	const safe = normalizeManifest({ ...merged, entries: [...merged.entries, ...whiteouts] });
	const unsafe = unsafeLayerLinks(safe.entries);
	if (unsafe) throw new GuestLayerLinkConflictError(unsafe.reason, unsafe.all);
	return {
		// The peer parser is the publication contract, not just the structural
		// subset used above. Never return a layer no receiving host can load.
		manifest: parseManifest(serializeManifest(safe)),
		conflicts: [...conflicts].sort(),
	};
}

/**
 * Image deletions one side recorded and the other side only hid, by deleting
 * or recreating a directory above them, where `merged` shows that directory
 * again: restored, or no longer opaque at any level above a restored one. The
 * other side's missing whiteout is then no wish to show the image's file. One
 * that would lie above or beneath a surviving entry it cannot coexist with is
 * left out.
 */
function exposedWhiteouts(
	merged: LayerManifest,
	l: ReadonlyMap<string, LayerEntry>,
	r: ReadonlyMap<string, LayerEntry>,
): LayerEntry[] {
	const out = new Map(merged.entries.map((e) => [e.path, e]));
	const holders = new Set(merged.entries.flatMap((e) => ancestorsOf(e.path)));
	const found: LayerEntry[] = [];
	for (const [source, other] of [
		[l, r],
		[r, l],
	] as const) {
		for (const e of source.values()) {
			if (e.type !== "whiteout" || out.has(e.path) || holders.has(e.path)) continue;
			const exposed = ancestorsOf(e.path).some((p) => {
				const shown = out.get(p);
				if (shown?.type !== "dir") return false;
				const theirs = other.get(p);
				if (theirs?.type === "dir") return !!theirs.opaque && !shown.opaque;
				return !!theirs || source.get(p)?.type === "dir";
			});
			if (exposed) found.push(e);
		}
	}
	// Parents first, so of two nested deletions the upper one is kept.
	const kept: LayerEntry[] = [];
	for (const e of found.sort(byPath)) {
		if (ancestorsOf(e.path).some((p) => (out.get(p)?.type ?? "dir") !== "dir")) continue;
		if (out.has(e.path)) continue;
		out.set(e.path, e);
		kept.push(e);
	}
	return kept;
}

/** Entries and implicit image-directory ancestors that an apply must not remove. */
export function layerKeepPaths(manifest: LayerManifest): Set<string> {
	const keep = new Set<string>();
	for (const e of manifest.entries) {
		if (e.type === "whiteout") continue;
		keep.add(e.path);
		for (const p of ancestorsOf(e.path)) keep.add(p);
	}
	return keep;
}

/** Steps that turn a guest whose layer is `from` into one whose layer is `to`. */
export interface ApplyPlan {
	/** Paths to delete through the merged root, deepest first. */
	removals: string[];
	/** Entries to write, parents first. */
	writes: Exclude<LayerEntry, LayerWhiteoutEntry>[];
	/** Directories whose children outside `to` are removed. */
	opaqueDirs: string[];
	/**
	 * Paths `from` listed that `to` does not. They are deleted (unless they
	 * hold an excluded path), since the merged root cannot restore an image file.
	 */
	unrestorable: string[];
}

export function planApply(from: LayerManifest | null, to: LayerManifest): ApplyPlan {
	const have = new Map((from?.entries ?? []).map((e) => [e.path, e]));
	const want = new Map(to.entries.map((e) => [e.path, e]));
	const keep = layerKeepPaths(to);
	const removals: string[] = [];
	const writes: ApplyPlan["writes"] = [];
	const opaqueDirs: string[] = [];
	const unrestorable: string[] = [];
	for (const e of to.entries) {
		const prev = have.get(e.path);
		if (e.type === "whiteout") {
			if (prev?.type !== "whiteout") removals.push(e.path);
			continue;
		}
		// A path whose entry type changes is removed before extraction, so tar
		// never writes through (or into) what the target holds there now.
		if (prev && prev.type !== "whiteout" && prev.type !== e.type) removals.push(e.path);
		if (e.type === "dir" && e.opaque && !sameEntry(prev, e)) opaqueDirs.push(e.path);
		if (!sameEntry(prev, e)) writes.push(e);
	}
	for (const [path, prev] of have) {
		if (want.has(path) || prev.type === "whiteout" || (prev.type === "dir" && keep.has(path)))
			continue;
		removals.push(path);
		unrestorable.push(path);
	}
	// Excluded paths (and paths holding one) are never the layer's to delete.
	const safeRemovals = removals.filter((p) => !holdsExcludedPath(p));
	safeRemovals.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
	// Links last, so nothing the plan writes can pass through one it just made.
	const ordered = [
		...writes.filter((e) => e.type !== "symlink"),
		...writes.filter((e) => e.type === "symlink"),
	];
	return {
		removals: safeRemovals,
		writes: ordered,
		opaqueDirs,
		unrestorable: unrestorable.filter((p) => !isExcludedLayerPath(p)).sort(),
	};
}

/** Every object hash `manifest` names. */
export function manifestObjects(manifest: LayerManifest): Map<string, number> {
	const out = new Map<string, number>();
	for (const e of manifest.entries) if (e.type === "file") out.set(e.hash, e.size);
	return out;
}

/** Totals for the replicated row and limit checks. */
export function manifestTotals(manifest: LayerManifest): { files: number; bytes: number } {
	let files = 0;
	let bytes = 0;
	for (const e of manifest.entries) {
		if (e.type !== "file") continue;
		files++;
		bytes += e.size;
	}
	return { files, bytes };
}
