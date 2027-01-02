/**
 * A thread's namespace in the harness guest
 * (2026-12-29-antigravity-external-turns.md R-ET44, R-ET45, R-ET46, R-ET115, R-ET139, §4.4).
 *
 * The guest permits no user namespaces ({@link agyHardenGuestScript}), so the
 * holder is `unshare --mount --pid --ipc --uts --fork --kill-child` in the
 * initial user namespace. In its private mount namespace it overlays the
 * guest's system directories with the thread's writable layer, makes the rest
 * of the root filesystem read-only, mounts a fresh `/proc` with `/proc/sys`
 * and `/proc/sysrq-trigger` read-only, a read-only `/sys`, and a private `/dev`
 * that holds no block device. It replaces `/run` with a tmpfs holding only the
 * guest tools, the thread's `AGENTS.md` directory, and Bound's harness
 * configuration (all read-only), then remounts that `/run` read-only, so no
 * command renames or replaces anything under it (R-ET121). It
 * replaces `/home` with a tmpfs holding only `/home/user`, and covers `/mnt`,
 * tmpfs. `/home/user` and `/tmp` stay shared. The guest's own `/opt/agy` is
 * bound read-only over the layer, so no thread can replace the harness binary
 * in its layer (R-ET22, R-ET26). It then keeps only
 * {@link AGY_KEPT_CAPS} and sleeps as the namespace's init. Harnesses and
 * their commands join with `nsenter` and keep the same capabilities. Killing
 * the holder ends every process in the namespace.
 */
import { UNKERNEL_DATA_DISK_MOUNT } from "@bound/sandbox";

/** Where layers live: the persistent data disk, so thread layers survive an idle stop (R-ET107). */
export const AGY_PERSISTENT_LAYER_ROOT = `${UNKERNEL_DATA_DISK_MOUNT}/agy-layers`;
/** Parent of each run's working directory (§4.4). */
const AGY_EXTERNAL_DIR = "/run/bound/external";
/** The guest baseline tools, bound read-only into each namespace's `/run`. */
const AGY_GUEST_TOOLS_DIR = "/run/bound/bin";
/**
 * Guest system directories each layer covers when they are real directories.
 * On Debian `/bin`, `/lib`, and `/sbin` are links into `/usr`, so `/usr` covers them.
 */
const AGY_LAYERED_DIRS: readonly string[] = [
	"/etc",
	"/usr",
	"/var",
	"/opt",
	"/root",
	"/srv",
	"/bin",
	"/sbin",
	"/lib",
	"/lib64",
];
/**
 * The only capabilities the holder, the harness, and every command keep
 * (R-ET45): enough to install packages and write the workspace as root, none
 * to mount, make namespaces, trace, load modules, or reach raw devices.
 */
export const AGY_KEPT_CAPS: readonly string[] = [
	"chown",
	"dac_override",
	"fowner",
	"fsetid",
	"setuid",
	"setgid",
	"kill",
	"net_bind_service",
];
/** Device nodes of each namespace's private `/dev`: name, type, major, minor. */
const AGY_DEVICE_NODES: readonly (readonly [string, number, number])[] = [
	["null", 1, 3],
	["zero", 1, 5],
	["full", 1, 7],
	["random", 1, 8],
	["urandom", 1, 9],
	["tty", 5, 0],
];
/** Marker of a layer that belongs to a one-off call or a run without history (R-ET115). */
const EPHEMERAL_MARKER = "ephemeral";
/** The vendor release, bound read-only from the guest's root into every namespace. */
const AGY_RELEASE_DIR = "/opt/agy";
/** Where the holder keeps the guest's {@link AGY_RELEASE_DIR} while it lays the thread's layer over `/opt`. */
const AGY_RELEASE_STAGE = "/mnt/agy";
/** What the holder prints once its namespace is ready to join. */
export const AGY_HOLDER_READY = "agy-namespace-ready";
/**
 * Bound's harness configuration in the namespace: {@link AgyLayerPaths.geminiConfig}
 * bound read-only, so not even the namespace's root can change it (R-ET121).
 * The harness discovers its rules and skills here.
 */
export const AGY_HARNESS_CONFIG_DIR = "/root/.gemini/config";
/**
 * The same configuration under the read-only `/run`, for everything Bound's
 * enforcement names by path (the settings, the hook and its check): `/root/.gemini`
 * is writable, so renaming it moves {@link AGY_HARNESS_CONFIG_DIR} away, but
 * nothing under `/run` can be renamed or replaced (R-ET121).
 */
export const AGY_RUN_CONFIG_DIR = "/run/bound/config";
const AGY_OWN_CONFIG_DIRS: readonly string[] = [AGY_HARNESS_CONFIG_DIR, AGY_RUN_CONFIG_DIR];

/** The path below one of Bound's configuration directories, or null when it is under neither. */
function harnessConfigRelative(path: string): string | null {
	for (const dir of AGY_OWN_CONFIG_DIRS) {
		if (path.startsWith(`${dir}/`)) return path.slice(dir.length + 1);
	}
	return null;
}

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const LAYER_ROOT = /^\/[A-Za-z0-9_./-]+$/;

/** A run ID is a path component and a shell word: letters, digits, `_`, `-`. */
export function assertAgyRunId(runId: string): void {
	if (!RUN_ID.test(runId)) throw new Error(`invalid harness run ID ${JSON.stringify(runId)}`);
}

function assertAgyLayerRoot(root: string): void {
	if (!LAYER_ROOT.test(root) || root.split("/").includes("..")) {
		throw new Error(`invalid harness layer root ${JSON.stringify(root)}`);
	}
}

function assertNamespacePid(nsPid: number): void {
	if (!Number.isInteger(nsPid) || nsPid < 2) throw new Error(`invalid namespace PID ${nsPid}`);
}

export interface AgyLayerPaths {
	dir: string;
	upper: string;
	work: string;
	/** Holds `AGENTS.md`; bound read-only at {@link AgyLayerPaths.external}. */
	config: string;
	external: string;
	/**
	 * Bound's harness configuration, outside the overlay: bound read-only at
	 * {@link AGY_HARNESS_CONFIG_DIR} (R-ET121), so a replacement harness's
	 * configuration is written here while the namespace runs (R-ET163).
	 */
	geminiConfig: string;
}

export function agyLayerPaths(root: string, runId: string): AgyLayerPaths {
	assertAgyLayerRoot(root);
	assertAgyRunId(runId);
	const dir = `${root}/${runId}`;
	return {
		dir,
		upper: `${dir}/upper`,
		work: `${dir}/work`,
		config: `${dir}/config`,
		external: `${AGY_EXTERNAL_DIR}/${runId}`,
		geminiConfig: `${dir}/gemini-config`,
	};
}

/**
 * `setpriv` argv that keeps only {@link AGY_KEPT_CAPS} for the program after it (R-ET45).
 * With `dieWithParent`, the program gets SIGKILL when its parent dies.
 */
function agyPrivilegeDrop(opts: { dieWithParent?: boolean } = {}): string[] {
	return [
		"setpriv",
		...(opts.dieWithParent ? ["--pdeathsig", "KILL"] : []),
		"--no-new-privs",
		"--inh-caps=-all",
		"--ambient-caps=-all",
		`--bounding-set=-all,${AGY_KEPT_CAPS.map((cap) => `+${cap}`).join(",")}`,
		"--",
	];
}

/**
 * Run in the guest's root namespace at each boot, before any holder starts:
 * no process may create a user namespace, so none can regain the capabilities
 * a namespace drops (R-ET45).
 */
export function agyHardenGuestScript(): string {
	return "echo 0 > /proc/sys/user/max_user_namespaces";
}

/**
 * apt drops to its `_apt` sandbox user, which the namespace's capabilities do
 * not let it become; run it as root instead (R-ET44, R-ET45).
 */
const AGY_APT_SANDBOX_CONF = "/etc/apt/apt.conf.d/00bound-sandbox";
const AGY_APT_SANDBOX_SETTING = 'APT::Sandbox::User "root";';

/**
 * Exits non-zero when the run's layer directory exists in any form. A start
 * that writes files runs it first, so its files land in a layer it created.
 */
export function agyLayerAbsentScript(paths: AgyLayerPaths): string {
	return `[ ! -e '${paths.dir}' ] && [ ! -L '${paths.dir}' ]`;
}

/** Creates the layer's directories, marks it ephemeral, and writes `AGENTS.md` from stdin. */
export function agyPrepareLayerScript(paths: AgyLayerPaths, ephemeral: boolean): string {
	const dirs = AGY_LAYERED_DIRS.flatMap((d) => [`'${paths.upper}${d}'`, `'${paths.work}${d}'`]);
	const aptConf = `${paths.upper}${AGY_APT_SANDBOX_CONF}`;
	return [
		"set -eu",
		`mkdir -p ${dirs.join(" ")} '${paths.config}' '${paths.geminiConfig}'`,
		ephemeral
			? `: > '${paths.dir}/${EPHEMERAL_MARKER}'`
			: `rm -f '${paths.dir}/${EPHEMERAL_MARKER}'`,
		`mkdir -p '${aptConf.slice(0, aptConf.lastIndexOf("/"))}'`,
		`printf '%s\\n' '${AGY_APT_SANDBOX_SETTING}' > '${aptConf}'`,
		`cat > '${paths.config}/AGENTS.md'`,
		`chmod 0444 '${paths.config}/AGENTS.md'`,
	].join("\n");
}

/**
 * The script the holder's namespace init runs (argv after `sh -c`). Every
 * mount is `-n`: the namespace has no writable mount table of its own to update.
 */
export function agyHolderScript(paths: AgyLayerPaths): string {
	const m = "mount -n";
	const overlays = AGY_LAYERED_DIRS.map(
		(d) =>
			`[ -d '${d}' ] && [ ! -L '${d}' ] && ${m} -t overlay overlay -o 'lowerdir=${d},upperdir=${paths.upper}${d},workdir=${paths.work}${d}' '${d}'`,
	);
	const devices = AGY_DEVICE_NODES.map(
		([name, major, minor]) => `mknod -m 0666 '/dev/${name}' c ${major} ${minor}`,
	);
	const runId = paths.external.slice(AGY_EXTERNAL_DIR.length + 1);
	// `/mnt` and `/media` stage the new `/run` and `/home` while the old ones
	// are still visible, then are covered themselves.
	const staged = (path: string) => `/mnt${path.slice("/run".length)}`;
	const stagedExternal = staged(`${AGY_EXTERNAL_DIR}/${runId}`);
	const stagedTools = staged(AGY_GUEST_TOOLS_DIR);
	const stagedConfig = staged(AGY_RUN_CONFIG_DIR);
	const readOnlyBind = (path: string) => [
		`${m} --bind '${path}' '${path}'`,
		`${m} -o remount,bind,ro '${path}'`,
	];
	const drop = agyPrivilegeDrop().join(" ");
	const release = `'${AGY_RELEASE_DIR}'`;
	const stage = `'${AGY_RELEASE_STAGE}'`;
	return [
		// Fail closed: a guest that rebooted since it was hardened permits user namespaces.
		'[ "$(cat /proc/sys/user/max_user_namespaces)" = 0 ] || exit 1',
		"set -eu",
		`${m} --make-rprivate /`,
		// Keep the guest's own release in view before the thread's layer covers /opt.
		"agy=0",
		`if [ -d ${release} ] && [ ! -L ${release} ]; then agy=1; ${m} -t tmpfs -o mode=0700 tmpfs /mnt; mkdir ${AGY_RELEASE_STAGE}; ${m} --bind ${release} ${stage}; fi`,
		// The thread's layer over the system directories; the rest of / read-only.
		...overlays,
		// The layer's /opt/agy never shows: the guest's is bound over it, read-only.
		`if [ "$agy" = 1 ]; then [ ! -L ${release} ] || exit 1; mkdir -p ${release}; ${m} --bind ${stage} ${release}; ${m} -o remount,bind,ro ${release}; umount -n ${AGY_RELEASE_STAGE}; umount -n /mnt; fi`,
		"mkdir -p /root/.gemini && chmod 0700 /root/.gemini",
		// Bound's harness configuration, read-only even to root with dac_override (R-ET121).
		`mkdir -p '${paths.geminiConfig}' ${AGY_HARNESS_CONFIG_DIR}`,
		`${m} --bind '${paths.geminiConfig}' ${AGY_HARNESS_CONFIG_DIR}`,
		`${m} -o remount,bind,ro ${AGY_HARNESS_CONFIG_DIR}`,
		`${m} -o remount,bind,ro /`,
		// Processes of this namespace only; kernel tunables read-only.
		`${m} -t proc -o nosuid,nodev,noexec proc /proc`,
		...readOnlyBind("/proc/sys"),
		...readOnlyBind("/proc/sysrq-trigger"),
		`${m} -t sysfs -o ro,nosuid,nodev,noexec sysfs /sys`,
		// A private /dev: no block device, so not the data disk.
		`${m} -t tmpfs -o nosuid,noexec,mode=0755 tmpfs /dev`,
		...devices,
		"mkdir /dev/pts /dev/shm",
		`${m} -t devpts -o newinstance,nosuid,noexec,gid=5,mode=0620,ptmxmode=0666 devpts /dev/pts`,
		"ln -s pts/ptmx /dev/ptmx",
		`${m} -t tmpfs -o nosuid,nodev,mode=1777 tmpfs /dev/shm`,
		"ln -s /proc/self/fd /dev/fd",
		"ln -s /proc/self/fd/0 /dev/stdin",
		"ln -s /proc/self/fd/1 /dev/stdout",
		"ln -s /proc/self/fd/2 /dev/stderr",
		`${m} -o remount,bind,ro /dev`,
		// A private /run: the guest tools, this run's AGENTS.md directory, and Bound's
		// harness configuration, read-only.
		`${m} -t tmpfs -o nosuid,nodev,mode=0755 tmpfs /mnt`,
		`mkdir -p '${stagedTools}' '${stagedExternal}' '${stagedConfig}'`,
		`if [ -d '${AGY_GUEST_TOOLS_DIR}' ]; then ${m} --bind '${AGY_GUEST_TOOLS_DIR}' '${stagedTools}'; ${m} -o remount,bind,ro '${stagedTools}'; fi`,
		`${m} --bind '${paths.config}' '${stagedExternal}'`,
		`${m} -o remount,bind,ro '${stagedExternal}'`,
		`${m} --bind '${paths.geminiConfig}' '${stagedConfig}'`,
		`${m} -o remount,bind,ro '${stagedConfig}'`,
		// A private /home holding only the shared /home/user.
		`${m} -t tmpfs -o nosuid,nodev,mode=0755 tmpfs /media`,
		"mkdir /media/user",
		`${m} --bind /home/user /media/user`,
		`${m} --move /mnt /run`,
		`${m} --move /media /home`,
		// Nothing under /run may be renamed or replaced, not even by root (R-ET121).
		`${m} -o remount,ro /run`,
		`${m} -t tmpfs -o ro,nosuid,nodev,noexec,mode=0755 tmpfs /mnt`,
		`${m} -t tmpfs -o ro,nosuid,nodev,noexec,mode=0755 tmpfs /media`,
		// Other threads' layers live on the data disk: hide it.
		`${m} -t tmpfs -o ro,nosuid,nodev,noexec,mode=0700 tmpfs '${UNKERNEL_DATA_DISK_MOUNT}'`,
		`cd '${paths.external}'`,
		`echo ${AGY_HOLDER_READY}`,
		`exec ${drop} sleep infinity`,
	].join("\n");
}

/** argv of the holder process. */
export function agyHolderArgv(paths: AgyLayerPaths): { file: string; args: string[] } {
	return {
		file: "unshare",
		args: [
			"--mount",
			"--pid",
			"--ipc",
			"--uts",
			"--fork",
			"--kill-child",
			"sh",
			"-c",
			agyHolderScript(paths),
		],
	};
}

/**
 * argv that runs `command` inside the namespace whose init is `nsPid`, privileges dropped (R-ET45).
 * `nsenter -p` forks: `command` is nsenter's child, not nsenter itself, so a
 * SIGKILL to the spawned handle reaches only nsenter. `--pdeathsig KILL` ends
 * `command` with it instead of leaving it running under the namespace's init
 * while the holder lives (R-ET162).
 */
export function agyJoinArgv(
	nsPid: number,
	command: readonly string[],
): { file: string; args: string[] } {
	assertNamespacePid(nsPid);
	if (command.length === 0) throw new Error("empty namespace command");
	return {
		file: "nsenter",
		args: [
			"-t",
			String(nsPid),
			"-m",
			"-p",
			"-i",
			"-u",
			"-r",
			"-w",
			"--",
			...agyPrivilegeDrop({ dieWithParent: true }),
			...command,
		],
	};
}

/**
 * Waits (up to about 5 s) until the namespace init `nsPid` is gone, so its
 * mounts of the layer are released before another holder mounts it.
 */
export function agyAwaitGoneScript(nsPid: number): string {
	assertNamespacePid(nsPid);
	return `i=0; while [ -e /proc/${nsPid} ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i + 1)); done`;
}

/** Deletes every layer marked ephemeral under `root` (R-ET115). */
export function agySweepScript(root: string): string {
	assertAgyLayerRoot(root);
	return [
		`[ -d '${root}' ] || exit 0`,
		`for d in '${root}'/*/; do`,
		`\t[ -f "$d${EPHEMERAL_MARKER}" ] && rm -rf -- "$d"`,
		"done",
		"exit 0",
	].join("\n");
}

/**
 * Prints the directory name of every layer under `root` that is not marked
 * ephemeral and is no symbolic link: the thread layers (R-ET114).
 */
export function agyListThreadLayersScript(root: string): string {
	assertAgyLayerRoot(root);
	return [
		`[ ! -L '${root}' ] || exit 3`,
		`[ -d '${root}' ] || exit 0`,
		`for d in '${root}'/*/; do`,
		'\tp="${d%/}"',
		'\t[ -d "$p" ] && [ ! -L "$p" ] || continue',
		`\t[ -f "$p/${EPHEMERAL_MARKER}" ] && continue`,
		'\tbasename -- "$p"',
		"done",
		"exit 0",
	].join("\n");
}

export function agyDeleteLayerScript(paths: AgyLayerPaths): string {
	return `rm -rf -- '${paths.dir}'`;
}

/**
 * Layered directories that are real directories on every supported image, so a
 * file written to the layer's upper copy is what the namespace sees there.
 */
const AGY_WRITABLE_FILE_ROOTS: ReadonlySet<string> = new Set([
	"etc",
	"usr",
	"var",
	"opt",
	"root",
	"srv",
]);
const FILE_SEGMENT = /^[A-Za-z0-9._-]+$/;

/** Modes a Bound file in a layer may have: read-only by default, owner-only for secrets. */
export type AgyLayerFileMode = "0444" | "0400" | "0600";
const FILE_MODES: ReadonlySet<string> = new Set<AgyLayerFileMode>(["0444", "0400", "0600"]);

export function assertAgyLayerFileMode(mode: string): asserts mode is AgyLayerFileMode {
	if (!FILE_MODES.has(mode))
		throw new Error(`invalid harness layer file mode ${JSON.stringify(mode)}`);
}

/**
 * Throws unless `path` is a plain absolute file path under a real layered
 * directory or one of Bound's configuration directories, outside the vendor
 * release (which the namespace never takes from the layer), and not `~/.gemini`
 * or a configuration directory itself.
 */
export function assertAgyLayerFilePath(path: string): void {
	const segments = path.startsWith("/") ? path.slice(1).split("/") : [];
	const own = harnessConfigRelative(path) !== null;
	const plain =
		segments.length >= 2 &&
		(own || AGY_WRITABLE_FILE_ROOTS.has(segments[0] ?? "")) &&
		`/${segments[0]}/${segments[1]}` !== AGY_RELEASE_DIR &&
		path !== "/root/.gemini" &&
		!AGY_OWN_CONFIG_DIRS.includes(path) &&
		segments.every((s) => FILE_SEGMENT.test(s) && s !== "." && s !== "..");
	if (!plain) throw new Error(`invalid harness layer file ${JSON.stringify(path)}`);
}

/**
 * Writes stdin to `path` with `mode` where the namespace sees it: a file
 * under {@link AGY_HARNESS_CONFIG_DIR} or {@link AGY_RUN_CONFIG_DIR} goes to
 * {@link AgyLayerPaths.geminiConfig}, any other to the layer's upper directory
 * (harness settings, a custom agent, a login copy). Each directory on the
 * way, and the file, must not be a symbolic link; missing directories are
 * made one at a time. With `base64`, stdin is base64 of the bytes and is
 * written decoded.
 */
export function agyWriteLayerFileScript(
	paths: AgyLayerPaths,
	path: string,
	mode: AgyLayerFileMode = "0444",
	encoding: "utf8" | "base64" = "utf8",
): string {
	assertAgyLayerFilePath(path);
	assertAgyLayerFileMode(mode);
	if (encoding !== "utf8" && encoding !== "base64") {
		throw new Error(`invalid harness layer file encoding ${JSON.stringify(encoding)}`);
	}
	const ownRel = harnessConfigRelative(path);
	const base = ownRel !== null ? paths.geminiConfig : paths.upper;
	const rel = ownRel ?? path.slice(1);
	const segments = rel.split("/");
	const dirs = [base];
	for (const s of segments.slice(0, -1)) dirs.push(`${dirs.at(-1)}/${s}`);
	const target = `${base}/${rel}`;
	return [
		"set -eu",
		...dirs.map((d) => `[ ! -L '${d}' ] || exit 1; [ -d '${d}' ] || mkdir '${d}'`),
		`[ ! -L '${target}' ] || exit 1`,
		`rm -f '${target}'`,
		encoding === "base64" ? `base64 -d > '${target}'` : `cat > '${target}'`,
		`chmod ${mode} '${target}'`,
	].join("\n");
}
