/**
 * Guest-side capture and apply of a distro guest's root layer (#817).
 *
 * The guest's own `find`, `stat` and `tar` (busybox on Alpine, GNU on
 * Debian) run over the overlay upper layer and exchange files with the host
 * through the staging mount, a host directory the guest can write. The host
 * decides what to ask for, hashes what arrives into the object store and
 * builds the manifest. It never takes content from the guest's listing:
 * bytes, modes, owners and link targets come from the tar headers the host
 * parses itself.
 *
 * No path is spliced into a script. The scripts are constants that take
 * their directories as positional arguments (`sh -c SCRIPT sh ARG...`) and
 * read path lists from files in the staging mount. Every listed path starts
 * with `./`, so a name beginning with `-` is never read as an option by
 * `find`, `stat`, `tar -T` or `rm`, and GNU tar is told not to unquote or
 * interpret its list. Names holding a newline cannot travel through a
 * line-based list; the listing prunes them, so they stay local.
 */

import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	rmSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import {
	GUEST_LAYER_EXCLUDES,
	GUEST_LAYER_FORMAT_VERSION,
	isExcludedLayerPath,
	isValidLayerPath,
	type LayerEntry,
	type LayerFileEntry,
	type LayerManifest,
	normalizeManifest,
	planApply,
	serializeManifest,
	wronglyPrunedDirs,
} from "./manifest";
import { readGuestLayerState } from "./state";
import {
	GUEST_LAYER_MANIFEST_MAX_BYTES,
	GuestLayerIntegrityError,
	type GuestLayerStore,
} from "./store";
import { openRegularFileNoFollow, readTar, TarWriter } from "./tar";
import {
	type CaptureResult,
	DEFAULT_GUEST_LAYER_LIMITS,
	GuestLayerLimitError,
	type GuestLayerLimits,
	GuestLayerMismatchError,
	symlinkEscapesRoot,
	validateForRestore,
} from "./tree";

/** Runs `argv` inside the guest and returns its exit status and output. */
export type GuestRunner = (
	argv: string[],
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

/** Where the layer lives, as the guest and the host each see it. */
export interface GuestLayerPaths {
	/** Overlay upper directory inside the guest, e.g. `/data/distros/alpine/upper`. */
	upper: string;
	/** The merged root the guest runs on (`/` in a real guest). */
	merged: string;
	/** Staging mount inside the guest, e.g. `/run/bound/layer`. */
	staging: string;
	/** The same staging directory on the host. */
	stagingHost: string;
}

/** Single-quote `value` for a POSIX shell. Only used for the constant exclude list. */
function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** `find` prune expression for {@link GUEST_LAYER_EXCLUDES} plus names holding a newline. */
const PRUNE = [
	...GUEST_LAYER_EXCLUDES.map((p) => `-path ${shellQuote(`./${p}`)}`),
	`-name "*$NL*"`,
].join(" -o ");

/** Line format of the listing; the name is last so spaces in it stay intact. */
const STAT_FORMAT = "%f %u %g %Y %s %t %T %n";

/**
 * Lists the upper layer and probes the guest. `$1` upper, `$2` staging,
 * `$3` merged root. Writes `probe` (distro, image, arch), `list` (one
 * `stat` line per path) and `opaque` (upper directories whose merged listing
 * is a subset of their upper listing). That check covers direct children only;
 * {@link normalizeManifest} clears it above a directory that fails it.
 */
export const GUEST_LIST_SCRIPT = `set -eu
U=$1 S=$2 M=\${3%/}
NL=$(printf '\\nx'); NL=\${NL%x}
rm -f -- "$S/probe" "$S/list" "$S/dirs" "$S/opaque"
{
	printf '%s\\n' "$(cat -- "$M/usr/lib/kw-distro")"
	printf '%s\\n' "$(cat -- "$M/usr/lib/kw-image" 2>/dev/null || true)"
	printf '%s\\n' "$(uname -m)"
} > "$S/probe"
cd -- "$U"
find . -mindepth 1 \\( ${PRUNE} \\) -prune -o -exec stat -c '${STAT_FORMAT}' {} + > "$S/list"
find . -mindepth 1 \\( ${PRUNE} \\) -prune -o -type d -print > "$S/dirs"
while IFS= read -r d; do
	o=1
	for n in "$M/\${d#./}"/* "$M/\${d#./}"/.[!.]* "$M/\${d#./}"/..?*; do
		[ -e "$n" ] || [ -L "$n" ] || continue
		b=\${n##*/}
		if ! [ -e "$d/$b" ] && ! [ -L "$d/$b" ]; then o=0; break; fi
	done
	if [ "$o" = 1 ]; then printf '%s\\n' "$d"; fi
done < "$S/dirs" > "$S/opaque"
rm -f -- "$S/dirs"
`;

/** Archives the paths in `$2/want` from upper `$1` into `$2/capture.tar`. */
export const GUEST_TAR_SCRIPT = `set -eu
U=$1 S=$2
rm -f -- "$S/capture.tar"
cd -- "$U"
if tar --version 2>/dev/null | grep -q GNU; then
	tar -c -f "$S/capture.tar" --numeric-owner --no-recursion --no-unquote --verbatim-files-from -T "$S/want"
else
	tar -c -f "$S/capture.tar" --no-recursion -T "$S/want"
fi
`;

/** A shell `case` pattern matching `glob` (`*` spans `/`, as in {@link isExcludedLayerPath}). */
function casePattern(glob: string): string {
	return glob
		.split("*")
		.map((piece) => (piece === "" ? "" : shellQuote(piece)))
		.join("*");
}

/** `case` alternatives for excluded paths and everything beneath them. */
const EXCLUDED_CASE = GUEST_LAYER_EXCLUDES.flatMap((p) => [
	casePattern(p),
	`${casePattern(p)}/*`,
]).join("|");

/**
 * `case` alternatives for directories an excluded path lies beneath, matched
 * against the path itself (`HOLDS_CASE`) and against the path with a trailing
 * `/` (`HOLDS_PREFIX_CASE`). Same rule as {@link holdsExcludedPath}: every
 * `/`-bounded prefix of a pattern's literal part before its first `*`, and,
 * since `*` spans `/`, any directory whose `path/` starts with that literal.
 */
function literalOf(p: string): string {
	const star = p.indexOf("*");
	return star < 0 ? p : p.slice(0, star);
}
const HOLDS_CASE = [
	...new Set(
		GUEST_LAYER_EXCLUDES.flatMap((p) => {
			const literal = literalOf(p);
			const out: string[] = [];
			for (let i = literal.indexOf("/"); i > 0; i = literal.indexOf("/", i + 1)) {
				out.push(literal.slice(0, i));
			}
			return out;
		}),
	),
]
	.map(shellQuote)
	.join("|");
const HOLDS_PREFIX_CASE = [
	...new Set(GUEST_LAYER_EXCLUDES.filter((p) => p.includes("*")).map(literalOf)),
]
	.map((literal) => `${shellQuote(literal)}*`)
	.join("|");

/**
 * Applies a layer through merged root `$2` from staging `$1`: deletes the
 * paths in `remove` (skipping one whose parent on the target is a link or not
 * a directory, so a removal never follows a link), extracts `apply.tar`, then
 * removes every child of a directory in `opaque` that `keep` does not list.
 * A directory `keep` lists is never entered from its parent: it is pruned only
 * when it is in `opaque` itself (#901). The prune never deletes an excluded
 * path, and descends into (never removes) an unlisted directory that holds one,
 * so an opaque `/root` or `/etc` keeps the target's secrets and volatile files
 * while dropping its other files.
 * Lists hold `./`-prefixed paths relative to the root. The archive names no
 * owners, so ids restore numerically on either tar.
 */
const GUEST_APPLY_SCRIPT = `set -eu
S=$1 M=\${2%/}
under_link() {
	q=$M r=$1
	while :; do
		case $r in */*) q=$q/\${r%%/*}; r=\${r#*/} ;; *) return 1 ;; esac
		if [ -L "$q" ] || ! [ -d "$q" ]; then return 0; fi
	done
}
excluded() { case $1 in ${EXCLUDED_CASE}) return 0 ;; esac; return 1; }
holds() {
	case $1 in ${HOLDS_CASE}) return 0 ;; esac
	case $1/ in ${HOLDS_PREFIX_CASE}) return 0 ;; esac
	return 1
}
while IFS= read -r p; do
	case $p in ./*) under_link "\${p#./}" || rm -rf -- "$M/\${p#./}" ;; esac
done < "$S/remove"
tar -x -p -f "$S/apply.tar" -C "\${M:-/}"
prune() (
	for n in "$1"/* "$1"/.[!.]* "$1"/..?*; do
		[ -e "$n" ] || [ -L "$n" ] || continue
		r=$2/\${n##*/}
		if excluded "\${r#./}"; then continue; fi
		if grep -Fxq -e "$r" -- "$S/keep"; then continue; fi
		if holds "\${r#./}" && [ -d "$n" ] && ! [ -L "$n" ]; then prune "$n" "$r"; else rm -rf -- "$n"; fi
	done
)
while IFS= read -r d; do
	case $d in ./*) if [ -d "$M/\${d#./}" ] && ! [ -L "$M/\${d#./}" ]; then prune "$M/\${d#./}" "$d"; fi ;; esac
done < "$S/opaque"
`;

async function runScript(runner: GuestRunner, what: string, script: string, args: string[]) {
	const result = await runner(["/bin/sh", "-c", script, "sh", ...args]);
	if (result.exitCode !== 0) {
		throw new Error(
			`guest layer ${what} failed with exit ${result.exitCode}: ${result.stderr.trim().slice(0, 2000)}`,
		);
	}
}

interface ListedPath {
	mode: number;
	uid: number;
	gid: number;
	mtime: number;
	size: number;
	rdev: [number, number];
}

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;
const S_IFCHR = 0o020000;
const LIST_LINE = /^([0-9a-f]+) (\d+) (\d+) (\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) \.\/(.+)$/;

/**
 * Parse the guest listing (`stat -c` lines). The listing only decides what
 * to request and spots whiteouts; content always comes from the tar, so a
 * forged line cannot plant anything.
 */
export function parseGuestListing(text: string): Map<string, ListedPath> {
	const out = new Map<string, ListedPath>();
	for (const line of text.split("\n")) {
		const m = LIST_LINE.exec(line);
		if (!m) continue;
		out.set(m[8] as string, {
			mode: Number.parseInt(m[1] as string, 16),
			uid: Number(m[2]),
			gid: Number(m[3]),
			mtime: Number(m[4]),
			size: Number(m[5]),
			rdev: [Number.parseInt(m[6] as string, 16), Number.parseInt(m[7] as string, 16)],
		});
	}
	return out;
}

/** Largest probe file the host reads back from staging. */
const STAGED_PROBE_MAX_BYTES = 4096;
/** Largest listing the host reads back from staging (200k entries of a few hundred bytes). */
export const STAGED_LIST_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Read a list the guest wrote into staging, refusing one over `max` bytes
 * before reading it: the guest's root can write anything there.
 */
function readStaged(dir: string, name: string, max: number): string {
	const path = join(dir, name);
	if (!existsSync(path)) return "";
	const fd = openRegularFileNoFollow(path);
	try {
		const size = fstatSync(fd).size;
		if (size > max) {
			throw new Error(
				`guest layer staging file ${name} holds ${size} bytes, over the ${max}-byte limit`,
			);
		}
		const buf = new Uint8Array(size);
		let got = 0;
		while (got < size) {
			const n = readSync(fd, buf, got, size - got, got);
			if (n === 0) break;
			got += n;
		}
		return new TextDecoder().decode(buf.subarray(0, got));
	} finally {
		closeSync(fd);
	}
}

/** Prefix of a per-run staging subdirectory. */
const STAGING_RUN_PREFIX = "run-";

/**
 * One capture or apply's own staging subdirectory, under an unpredictable
 * name created exclusively (a name the guest planted makes it fail, never
 * reuse). The staging mount caches entries by name: files re-created under
 * a name the guest already read were served with the first run's size and
 * content, so a capture followed by an apply, or two applies, in one VM saw
 * stale lists. A fresh name per run has no cached entry.
 */
interface StagingRun {
	host: string;
	guest: string;
	ino: number;
}

/** Refuse a run directory the guest replaced (by a link or another directory) since it was made. */
function checkStagingRun(run: StagingRun): void {
	const st = lstatSync(run.host);
	if (!st.isDirectory() || st.ino !== run.ino) {
		throw new Error(`guest layer staging run ${run.host} was replaced; refusing to open it`);
	}
}

function openStagingRun(paths: GuestLayerPaths): StagingRun {
	mkdirSync(paths.stagingHost, { recursive: true, mode: 0o700 });
	const st = lstatSync(paths.stagingHost);
	if (!st.isDirectory()) {
		throw new Error(`guest layer staging ${paths.stagingHost} is not a directory`);
	}
	const name = `${STAGING_RUN_PREFIX}${randomBytes(16).toString("hex")}`;
	const host = join(paths.stagingHost, name);
	mkdirSync(host, { mode: 0o700 });
	return {
		host,
		guest: `${paths.staging.replace(/\/+$/, "")}/${name}`,
		ino: lstatSync(host).ino,
	};
}

function closeStagingRun(run: StagingRun): void {
	rmSync(run.host, { recursive: true, force: true });
}

/**
 * Remove every entry of the staging directory (left by a run cut short by a
 * crash). Call at startup, before any VM mounts it. Never follows a link: a
 * planted link is removed, not its target.
 */
export function clearGuestLayerStaging(dir: string): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (!lstatSync(dir).isDirectory())
		throw new Error(`guest layer staging ${dir} is not a directory`);
	for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true, force: true });
}

/**
 * Write a list the guest will read into the staging mount. The guest's root
 * can write there, so whatever it planted at `name` is removed first and the
 * file is created exclusively without following a link; the staging directory
 * itself must be a real directory.
 */
export function writeStagedFile(dir: string, name: string, data: string): void {
	const st = lstatSync(dir);
	if (!st.isDirectory()) throw new Error(`guest layer staging ${dir} is not a directory`);
	const path = join(dir, name);
	rmSync(path, { recursive: true, force: true });
	const fd = openSync(
		path,
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
		0o600,
	);
	try {
		const bytes = new TextEncoder().encode(data);
		let done = 0;
		while (done < bytes.length) done += writeSync(fd, bytes, done, bytes.length - done);
	} finally {
		closeSync(fd);
	}
}

function byPath(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

export interface GuestCaptureOptions {
	runner: GuestRunner;
	store: GuestLayerStore;
	paths: GuestLayerPaths;
	/** Human name of the volume, used in limit errors. */
	volume: string;
	/** Last manifest of this layer: unchanged files are not archived again. */
	previous?: LayerManifest | null;
	limits?: Partial<GuestLayerLimits>;
}

export interface GuestCaptureResult extends CaptureResult {
	/** Paths the tar was asked for. */
	requested: number;
}

function isWhiteout(meta: ListedPath): boolean {
	return (meta.mode & S_IFMT) === S_IFCHR && meta.rdev[0] === 0 && meta.rdev[1] === 0;
}

/**
 * Refuse to capture a guest whose image files an apply by v0.0.342 to v0.0.346
 * removed (#901): its deletions are not the user's and must not be published.
 * The sign is a directory such an apply emptied (see {@link wronglyPrunedDirs},
 * over every manifest this host's state names) that shows no image file any
 * more and holds deletions the manifest does not. Deleting every image file of
 * such a directory by hand looks the same and is refused too.
 */
function refuseDamagedGuest(
	store: GuestLayerStore,
	distro: string,
	listed: ReadonlyMap<string, ListedPath>,
	opaque: ReadonlySet<string>,
): void {
	const deleted = new Map<string, string[]>();
	for (const [path, meta] of listed) {
		if (!isWhiteout(meta)) continue;
		const dir = path.slice(0, Math.max(0, path.lastIndexOf("/")));
		const inDir = deleted.get(dir);
		if (inDir) inDir.push(path);
		else deleted.set(dir, [path]);
	}
	if (deleted.size === 0) return;
	const state = readGuestLayerState(store, distro);
	for (const hash of new Set([state.base, state.published, ...state.pending])) {
		if (!hash || !store.has(hash) || store.size(hash) > GUEST_LAYER_MANIFEST_MAX_BYTES) continue;
		const { dirs, paths } = wronglyPrunedDirs(store.readText(hash));
		for (const dir of dirs) {
			const gone = (deleted.get(dir) ?? []).filter((p) => !paths.has(p));
			if (!opaque.has(dir) || gone.length === 0) continue;
			throw new Error(
				`an earlier version of Bound deleted image files from this guest while applying a replicated layer (every image file in /${dir}, such as /${gone[0]}). Reset the guest: see "Repair a guest that lost image files" in the multi-host guide`,
			);
		}
	}
}

/** Capture the guest's upper layer into the store and return its manifest. */
export async function captureFromGuest(options: GuestCaptureOptions): Promise<GuestCaptureResult> {
	const { runner, store, paths, volume } = options;
	const limits = { ...DEFAULT_GUEST_LAYER_LIMITS, ...options.limits };
	const run = openStagingRun(paths);
	const staging = run.host;
	try {
		await runScript(runner, "listing", GUEST_LIST_SCRIPT, [paths.upper, run.guest, paths.merged]);
		const [distro = "", image = "", arch = ""] = readStaged(
			staging,
			"probe",
			STAGED_PROBE_MAX_BYTES,
		)
			.split("\n")
			.map((s) => s.trim());
		if (!/^[a-z0-9]+$/.test(distro)) {
			throw new GuestLayerMismatchError(
				`guest reports no valid distro (${JSON.stringify(distro)}) in /usr/lib/kw-distro; if that file is gone, see "Repair a guest that lost image files" in the multi-host guide`,
			);
		}
		checkStagingRun(run);
		const listed = parseGuestListing(readStaged(staging, "list", STAGED_LIST_MAX_BYTES));
		const opaque = new Set(
			readStaged(staging, "opaque", STAGED_LIST_MAX_BYTES)
				.split("\n")
				.filter((l) => l.startsWith("./"))
				.map((l) => l.slice(2)),
		);
		refuseDamagedGuest(store, distro, listed, opaque);
		const previous = new Map((options.previous?.entries ?? []).map((e) => [e.path, e]));

		const entries: LayerEntry[] = [];
		const skipped: string[] = [];
		const want: string[] = [];
		let listedBytes = 0;
		for (const path of [...listed.keys()].sort(byPath)) {
			const meta = listed.get(path) as ListedPath;
			if (!isValidLayerPath(path)) {
				skipped.push(path);
				continue;
			}
			if (isExcludedLayerPath(path)) continue;
			const kind = meta.mode & S_IFMT;
			if (isWhiteout(meta)) {
				// Overlayfs whiteout: the guest deleted the image's copy.
				entries.push({ path, type: "whiteout" });
				continue;
			}
			if (kind !== S_IFREG && kind !== S_IFDIR && kind !== S_IFLNK) {
				skipped.push(path);
				continue;
			}
			if (kind === S_IFREG) {
				listedBytes += meta.size;
				const prev = previous.get(path);
				if (
					prev?.type === "file" &&
					prev.size === meta.size &&
					prev.mtime === meta.mtime &&
					prev.mode === (meta.mode & 0o7777) &&
					prev.uid === meta.uid &&
					prev.gid === meta.gid &&
					store.has(prev.hash)
				) {
					entries.push(prev);
					continue;
				}
			}
			want.push(path);
		}
		if (entries.length + want.length > limits.maxEntries) {
			throw new GuestLayerLimitError(
				volume,
				`entry limit of ${limits.maxEntries}`,
				`holds more than ${limits.maxEntries} entries`,
			);
		}
		if (listedBytes > limits.maxBytes) {
			throw new GuestLayerLimitError(
				volume,
				`layer limit of ${limits.maxBytes} bytes`,
				`holds at least ${listedBytes} bytes of files`,
			);
		}

		if (want.length > 0) {
			writeStagedFile(staging, "want", want.map((p) => `./${p}\n`).join(""));
			await runScript(runner, "archive", GUEST_TAR_SCRIPT, [paths.upper, run.guest]);
			checkStagingRun(run);
			ingestCapture(join(staging, "capture.tar"), {
				store,
				wanted: new Set(want),
				opaque,
				entries,
				skipped,
				limits,
				volume,
			});
		}
		const manifest = normalizeManifest({
			v: GUEST_LAYER_FORMAT_VERSION,
			distro,
			arch,
			image,
			entries,
		});
		let files = 0;
		let bytes = 0;
		for (const e of manifest.entries) {
			if (e.type !== "file") continue;
			files++;
			bytes += e.size;
		}
		const manifestHash = store.putBytes(serializeManifest(manifest));
		return {
			manifest,
			manifestHash,
			files,
			bytes,
			skipped: skipped.sort(),
			requested: want.length,
		};
	} finally {
		closeStagingRun(run);
	}
}

function ingestCapture(
	tarPath: string,
	ctx: {
		store: GuestLayerStore;
		wanted: Set<string>;
		opaque: Set<string>;
		entries: LayerEntry[];
		skipped: string[];
		limits: GuestLayerLimits;
		volume: string;
	},
): void {
	const { store, wanted, limits, volume } = ctx;
	const seen = new Map<string, LayerFileEntry>();
	let bytes = ctx.entries.reduce((n, e) => n + (e.type === "file" ? e.size : 0), 0);
	const overBytes = (path: string, size: number) => {
		if (size > limits.maxFileBytes) {
			throw new GuestLayerLimitError(
				volume,
				`per-file limit of ${limits.maxFileBytes} bytes`,
				`holds ${path} of ${size} bytes`,
			);
		}
		if (bytes + size > limits.maxBytes) {
			throw new GuestLayerLimitError(
				volume,
				`layer limit of ${limits.maxBytes} bytes`,
				`holds at least ${bytes + size} bytes of files`,
			);
		}
	};
	const fd = openRegularFileNoFollow(tarPath);
	try {
		readTar(fd, (h, data) => {
			const path = h.path;
			// Only what the host asked for, once each.
			if (!wanted.delete(path)) return;
			const owner = { uid: h.uid, gid: h.gid, mtime: h.mtime };
			if (h.type === "file") {
				overBytes(path, h.size);
				const object = store.putStream((write) => data(write));
				const entry: LayerFileEntry = { path, type: "file", mode: h.mode, ...owner, ...object };
				seen.set(path, entry);
				ctx.entries.push(entry);
				bytes += object.size;
			} else if (h.type === "hardlink") {
				// Hard links become separate files naming the same object.
				const first = seen.get(h.linkname.replace(/^(?:\.\/|\/)+/, ""));
				if (!first) {
					ctx.skipped.push(path);
					return;
				}
				overBytes(path, first.size);
				ctx.entries.push({ ...first, path, mode: h.mode, ...owner });
				bytes += first.size;
			} else if (h.type === "dir") {
				ctx.entries.push({
					path,
					type: "dir",
					mode: h.mode,
					...owner,
					...(ctx.opaque.has(path) ? { opaque: true } : {}),
				});
			} else if (h.type === "symlink") {
				if (/[\0\n]/.test(h.linkname) || symlinkEscapesRoot(path, h.linkname))
					ctx.skipped.push(path);
				else ctx.entries.push({ path, type: "symlink", ...owner, target: h.linkname });
			} else {
				ctx.skipped.push(path);
			}
		});
	} finally {
		closeSync(fd);
	}
	// Listed but gone by the time tar ran.
	for (const path of wanted) ctx.skipped.push(path);
}

export interface GuestApplyOptions {
	runner: GuestRunner;
	store: GuestLayerStore;
	paths: GuestLayerPaths;
	manifest: LayerManifest;
	/** Layer the guest holds now (null: none). Only the difference is sent. */
	from?: LayerManifest | null;
	expect: { distro: string; arch: string };
	/**
	 * Called after every check passed and the archive is staged, just before
	 * the guest script starts writing. Nothing is written in the guest before it.
	 */
	beforeScript?: () => Promise<void> | void;
}

export interface GuestApplyResult {
	written: number;
	removed: number;
	unrestorable: string[];
	imageChanged: boolean;
}

/** Write a layer into the guest through its merged root. */
export async function applyToGuest(options: GuestApplyOptions): Promise<GuestApplyResult> {
	const { runner, store, manifest, paths, expect } = options;
	if (manifest.distro !== expect.distro || manifest.arch !== expect.arch) {
		throw new GuestLayerMismatchError(
			`guest layer was captured on ${manifest.distro}/${manifest.arch}; this guest is ${expect.distro}/${expect.arch}, so it was not applied`,
		);
	}
	validateForRestore(store, manifest, options.from ?? null);
	const plan = planApply(options.from ?? null, manifest);
	const run = openStagingRun(paths);
	const staging = run.host;
	try {
		checkStagingRun(run);
		const fd = openSync(
			join(staging, "apply.tar"),
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
			0o600,
		);
		try {
			const tar = new TarWriter(fd);
			for (const e of plan.writes) {
				const base = { path: e.path, uid: e.uid, gid: e.gid, mtime: e.mtime };
				if (e.type === "file") {
					tar.add({ ...base, type: "file", mode: e.mode, size: e.size }, (write) => {
						const h = createHash("sha256");
						store.pipe(e.hash, (chunk) => {
							h.update(chunk);
							write(chunk);
						});
						const actual = h.digest("hex");
						if (actual !== e.hash) throw new GuestLayerIntegrityError(e.hash, actual);
					});
				} else if (e.type === "symlink") {
					tar.add({ ...base, type: "symlink", mode: 0o777, linkname: e.target });
				} else {
					tar.add({ ...base, type: "dir", mode: e.mode });
				}
			}
			tar.finish();
		} finally {
			closeSync(fd);
		}
		const keep = manifest.entries
			.filter(
				(e) => e.type !== "whiteout" && plan.opaqueDirs.some((d) => e.path.startsWith(`${d}/`)),
			)
			.map((e) => `./${e.path}\n`);
		writeStagedFile(staging, "remove", plan.removals.map((p) => `./${p}\n`).join(""));
		writeStagedFile(staging, "keep", keep.join(""));
		writeStagedFile(staging, "opaque", plan.opaqueDirs.map((p) => `./${p}\n`).join(""));
		await options.beforeScript?.();
		await runScript(runner, "apply", GUEST_APPLY_SCRIPT, [run.guest, paths.merged]);
		return {
			written: plan.writes.length,
			removed: plan.removals.length,
			unrestorable: plan.unrestorable,
			imageChanged: !!options.from && options.from.image !== manifest.image,
		};
	} finally {
		closeStagingRun(run);
	}
}
