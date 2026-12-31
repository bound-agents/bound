/**
 * Persistent guest root (#817).
 *
 * A distro image boots read-only under an overlay root. Without a data disk
 * that overlay is a small tmpfs (about 120 MiB at the default guest memory),
 * discarded at every reboot, so package installs (`apt-get install` on Debian,
 * `apk add` on Alpine) and the kw runtime installs under
 * `~/.local/bin` vanish when the VM idles out. unkernel keeps the overlay's
 * upper layer on a data disk instead when one labelled `kwdata` is attached:
 * each distro's changes live in `/data/distros/<name>/` on it, and survive
 * reboots.
 *
 * The data disk is a sparse ext4 image file on this host, created from the
 * template the kernel image carries (`unkernel.datadisk`, 4 GiB apparent
 * size, a few MiB on disk until the guest writes). It is host-local on
 * purpose: runtime binaries run to hundreds of MiB, and replicating them
 * through the synced `files` table would push that through every peer. What
 * replicates instead is the declaration (a BMS MCP server's `runtimes`), and
 * each host installs from it once into its own disk.
 *
 * One image backs at most one running VM. The `bms_bash` and BMS MCP server
 * executors each own a distinct image and open it at boot and close it at
 * teardown. Web terminal VMs (#828) share one image, so each boot claims it
 * first ({@link claimUnkernelDataDisk}); a terminal that finds it claimed
 * boots without it.
 */

import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";

export interface UnkernelDataDiskOptions {
	/** Host path of the image file; created from the kernel's template when missing. */
	path: string;
	/** Creates a fresh image at `path` (tests); default: unkernel's bundled template. */
	create?: (path: string) => Promise<void>;
}

/** The data disk a boot attached. */
export interface ResolvedUnkernelDataDisk {
	/** Absolute host path of the image. */
	path: string;
	/** Apparent size of the image (the guest volume's capacity), in bytes. */
	sizeBytes: number;
	/** The image was created for this executor rather than reused. */
	created: boolean;
}

/** Guest mount point of the data disk. */
export const UNKERNEL_DATA_DISK_MOUNT = "/data";

/**
 * Open (or create) the data disk image at `options.path`. Rejects when the
 * image cannot be created or the path is not a regular file.
 */
export async function ensureUnkernelDataDisk(
	options: UnkernelDataDiskOptions,
	createDefault: (path: string) => Promise<void>,
): Promise<ResolvedUnkernelDataDisk> {
	const path = resolvePath(options.path);
	let created = false;
	if (!existsSync(path)) {
		mkdirSync(dirname(path), { recursive: true });
		await (options.create ?? createDefault)(path);
		created = true;
	}
	const stat = statSync(path);
	if (!stat.isFile()) {
		throw new Error(`unkernel data disk ${path} is not a regular file`);
	}
	return { path, sizeBytes: stat.size, created };
}

/** Resolved image paths a running VM in this process holds now. */
const claimedDataDisks = new Set<string>();

/**
 * Claim the image at `path` for one VM in this process. Returns the release
 * function, or `null` while another holder has it. Releasing twice is a no-op.
 */
export function claimUnkernelDataDisk(path: string): (() => void) | null {
	const key = resolvePath(path);
	if (claimedDataDisks.has(key)) return null;
	claimedDataDisks.add(key);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		claimedDataDisks.delete(key);
	};
}

/** The slice of `unkernel/node` that creates an image from the kernel's template. */
export interface UnkernelDataDiskTemplateModule {
	bundledBoot(module: WebAssembly.Module): { datadisk?: Uint8Array | null };
	createImageFromKwsparse(path: string, image: Uint8Array): Promise<unknown>;
}

/** Create a fresh image at `path` from the `unkernel.datadisk` section of `kernel`. */
export async function createUnkernelDataDiskFromTemplate(
	uk: UnkernelDataDiskTemplateModule,
	kernel: Uint8Array,
	path: string,
): Promise<void> {
	const template = uk.bundledBoot(new WebAssembly.Module(kernel)).datadisk;
	if (!template) throw new Error("the kernel image carries no data disk template");
	await uk.createImageFromKwsparse(path, template);
}

const DISK_FULL =
	/no space left on device|ENOSPC|disk quota exceeded|needs [0-9.]+ ?[KMG]i?B? free in .*, and only/i;

/**
 * A line naming the full volume and its limit, for a command whose stderr
 * reports that the guest ran out of space; `null` otherwise.
 */
export function guestDiskFullHint(
	stderr: string,
	dataDisk: ResolvedUnkernelDataDisk | null,
): string | null {
	if (!DISK_FULL.test(stderr)) return null;
	if (dataDisk) {
		const mib = Math.round(dataDisk.sizeBytes / (1024 * 1024));
		return `bms_bash: the guest root (/) keeps its changes on the persistent data disk at ${UNKERNEL_DATA_DISK_MOUNT}, which holds ${mib} MiB; it is full. Free space with rm, the package manager (apt-get remove on Debian, apk del on Alpine), or by deleting ~/.local/share runtimes you no longer need.`;
	}
	return "bms_bash: the guest root (/) is an in-memory overlay without a persistent data disk; it holds about half the guest memory (see `df -h /`) and is discarded at every reboot. It is full.";
}
