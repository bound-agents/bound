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
 * guest tools and the thread's `AGENTS.md` directory (both read-only),
 * replaces `/home` with a tmpfs holding only `/home/user`, and covers `/mnt`,
 * `/media`, and the data disk (and so every other thread's layer) with empty
 * tmpfs. `/home/user` and `/tmp` stay shared. It then keeps only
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
/** What the holder prints once its namespace is ready to join. */
export const AGY_HOLDER_READY = "agy-namespace-ready";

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
	};
}

/** `setpriv` argv that keeps only {@link AGY_KEPT_CAPS} for the program after it (R-ET45). */
function agyPrivilegeDrop(): string[] {
	return [
		"setpriv",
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

/** Creates the layer's directories, marks it ephemeral, and writes `AGENTS.md` from stdin. */
export function agyPrepareLayerScript(paths: AgyLayerPaths, ephemeral: boolean): string {
	const dirs = AGY_LAYERED_DIRS.flatMap((d) => [`'${paths.upper}${d}'`, `'${paths.work}${d}'`]);
	const aptConf = `${paths.upper}${AGY_APT_SANDBOX_CONF}`;
	return [
		"set -eu",
		`mkdir -p ${dirs.join(" ")} '${paths.config}'`,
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
	const readOnlyBind = (path: string) => [
		`${m} --bind '${path}' '${path}'`,
		`${m} -o remount,bind,ro '${path}'`,
	];
	const drop = agyPrivilegeDrop().join(" ");
	return [
		// Fail closed: a guest that rebooted since it was hardened permits user namespaces.
		'[ "$(cat /proc/sys/user/max_user_namespaces)" = 0 ] || exit 1',
		"set -eu",
		`${m} --make-rprivate /`,
		// The thread's layer over the system directories; the rest of / read-only.
		...overlays,
		"mkdir -p /root/.gemini && chmod 0700 /root/.gemini",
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
		// A private /run: the guest tools and this run's AGENTS.md directory, read-only.
		`${m} -t tmpfs -o nosuid,nodev,mode=0755 tmpfs /mnt`,
		`mkdir -p '${stagedTools}' '${stagedExternal}'`,
		`if [ -d '${AGY_GUEST_TOOLS_DIR}' ]; then ${m} --bind '${AGY_GUEST_TOOLS_DIR}' '${stagedTools}'; ${m} -o remount,bind,ro '${stagedTools}'; fi`,
		`${m} --bind '${paths.config}' '${stagedExternal}'`,
		`${m} -o remount,bind,ro '${stagedExternal}'`,
		// A private /home holding only the shared /home/user.
		`${m} -t tmpfs -o nosuid,nodev,mode=0755 tmpfs /media`,
		"mkdir /media/user",
		`${m} --bind /home/user /media/user`,
		`${m} --move /mnt /run`,
		`${m} --move /media /home`,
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

/** argv that runs `command` inside the namespace whose init is `nsPid`, privileges dropped (R-ET45). */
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
			...agyPrivilegeDrop(),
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

export function agyDeleteLayerScript(paths: AgyLayerPaths): string {
	return `rm -rf -- '${paths.dir}'`;
}
