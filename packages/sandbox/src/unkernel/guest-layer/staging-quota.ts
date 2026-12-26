/**
 * Quota on the guest layer staging mount (#869). The staging directory is a
 * host directory the guest's root can write while booted; without a bound a
 * hostile guest fills the host's data disk through it. This wraps the mount's
 * {@link Fs} so every operation that can grow it (a write past a file's end,
 * a growing truncate, a new name) is checked against what the directory holds
 * on the host now, and refused with ENOSPC past `maxBytes` or `maxEntries`.
 *
 * Usage is measured, not tracked: each growing operation walks the host
 * directory (it holds one run's few files), so bytes the host itself wrote
 * there, and its wipes, count exactly. Each name counts its file's length
 * (`st_size`, not allocated blocks), so a sparse write far past the end is
 * charged at its full length, and a hard link is charged once per name.
 * A file the guest still holds open after its last name is gone (removed, or
 * renamed over) keeps its host bytes, so it is charged by its open handle's
 * length, and as one entry, until its last handle closes or the file system
 * closes with the VM. A file system that reports inode 0 gives no identity, so
 * each open handle there with link count 0 is charged on its own. A handle
 * stays charged until its close succeeds, and at most `maxOpenFiles` are open
 * at once (EMFILE past that), bounding host descriptors. Operations that change
 * or measure usage are serialized, so two concurrent writes cannot both pass a
 * check one of them alone fits, and no length is read around a change.
 */

import { type BigIntStats, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Fs, FsFile, FsSetAttr } from "unkernel";
import { STAGED_LIST_MAX_BYTES } from "./guest";
import { DEFAULT_GUEST_LAYER_LIMITS, type GuestLayerLimits } from "./tree";

const MIB = 1024 * 1024;

/**
 * Tar bytes one entry can add beyond its file data and path: its header, a
 * GNU long-name record's header and padding, and a long-link record of a
 * 4095-byte target (header plus 4 KiB), or a file's padding to a block.
 */
const TAR_ENTRY_OVERHEAD = 512 + 1024 + 512 + 4096;

/**
 * The staging quota a sync's layer limits imply: one capture tar of a full
 * layer (file bytes, {@link TAR_ENTRY_OVERHEAD} per entry, and its paths,
 * which the listing bounds), the guest's listings beside it (list, opaque and
 * want, each at most {@link STAGED_LIST_MAX_BYTES}) and 64 MiB of slack. A
 * guest writing more is past what any legitimate capture needs. Entries: one
 * run's few files.
 */
export function guestLayerStagingQuota(limits?: Partial<GuestLayerLimits>): {
	maxBytes: number;
	maxEntries: number;
} {
	const l = { ...DEFAULT_GUEST_LAYER_LIMITS, ...limits };
	return {
		maxBytes: l.maxBytes + l.maxEntries * TAR_ENTRY_OVERHEAD + 4 * STAGED_LIST_MAX_BYTES + 64 * MIB,
		maxEntries: 256,
	};
}

/** Open handles one mount allows by default; a capture or apply holds a few at a time. */
const STAGING_MAX_OPEN_FILES = 64;

export interface StagingQuota {
	maxBytes: number;
	maxEntries: number;
	/** Default {@link STAGING_MAX_OPEN_FILES}. */
	maxOpenFiles?: number;
	/** Error the guest sees (default: a Node-style error with `code`). */
	makeError?(code: string, message: string): Error;
}

interface Usage {
	bytes: number;
	entries: number;
}

const keyOf = (dev: unknown, ino: unknown) => `${String(dev)}:${String(ino)}`;

/** Size and entries the names under `dir` hold, and the inodes they name. */
function measureNames(dir: string): Usage & { named: Set<string> } {
	const usage = { bytes: 0, entries: 0, named: new Set<string>() };
	const walk = (d: string) => {
		let names: string[];
		try {
			names = readdirSync(d);
		} catch {
			return;
		}
		for (const name of names) {
			const p = join(d, name);
			let st: BigIntStats;
			try {
				st = lstatSync(p, { bigint: true });
			} catch {
				continue;
			}
			usage.entries++;
			usage.bytes += Number(st.size);
			usage.named.add(keyOf(st.dev, st.ino));
			if (st.isDirectory()) walk(p);
		}
	};
	walk(dir);
	return usage;
}

/** An inode the guest holds open: its open handles (any one gives its length). */
interface OpenInode {
	files: Set<FsFile>;
	/** No inode number: one handle per entry, charged only once its link count is 0. */
	unknown: boolean;
	/**
	 * For when no handle can be read (after a failed close): the length last read,
	 * raised before each operation that can grow the file, so never too low.
	 */
	length?: number;
}

export function stagingQuotaFs(inner: Fs, hostDir: string, quota: StagingQuota): Fs {
	const error = (code: string, message: string) =>
		(quota.makeError ?? ((c, msg) => Object.assign(new Error(msg), { code: c })))(
			code,
			`${code}: ${message}`,
		);
	const fail = (what: string) => error("ENOSPC", `guest layer staging quota reached (${what})`);
	const maxOpenFiles = quota.maxOpenFiles ?? STAGING_MAX_OPEN_FILES;
	/** One token per handle open or being opened. */
	const slots = new Set<symbol>();
	let unknownCount = 0;
	/** Takes a slot before the host opens anything; gives it back if the open fails. */
	const opening = async (path: string, task: () => FsFile | Promise<FsFile>): Promise<FsFile> => {
		if (slots.size >= maxOpenFiles) {
			throw error("EMFILE", `guest layer staging has ${maxOpenFiles} files open`);
		}
		const slot = Symbol();
		slots.add(slot);
		try {
			return await wrap(await task(), path, slot);
		} catch (e) {
			slots.delete(slot);
			throw e;
		}
	};
	let chain: Promise<unknown> = Promise.resolve();
	const serial = <T>(task: () => Promise<T>): Promise<T> => {
		const run = chain.then(task);
		chain = run.catch(() => {});
		return run;
	};
	const open = new Map<string, OpenInode>();
	const lengthOf = async (o: OpenInode): Promise<number> => {
		for (const file of o.files) {
			try {
				const a = await file.getattr?.();
				if (a?.size !== undefined) {
					o.length = a.size;
					return a.size;
				}
			} catch {}
		}
		// No handle readable: the length last seen, else what the quota allows. An
		// unknown inode cannot follow path truncates, so it is never trusted.
		return (o.unknown ? undefined : o.length) ?? quota.maxBytes;
	};
	/** Runs an operation that may leave `o` up to `size` long, even if it fails. */
	const growing = async <T>(
		o: OpenInode | undefined,
		size: number | undefined,
		task: () => T | Promise<T>,
	): Promise<T> => {
		if (o?.length !== undefined && size !== undefined) o.length = Math.max(o.length, size);
		return await task();
	};
	const measure = async (): Promise<Usage> => {
		const u = measureNames(hostDir);
		for (const [key, o] of open) {
			if (o.unknown) {
				if (!(await unlinked(o))) continue;
			} else if (u.named.has(key)) continue;
			u.entries++;
			u.bytes += await lengthOf(o);
		}
		return u;
	};
	const charge = async (grow: number) => {
		const u = await measure();
		if (u.bytes + grow > quota.maxBytes) throw fail(`${quota.maxBytes} bytes`);
	};
	const newName = async () => {
		const u = await measure();
		if (u.entries + 1 > quota.maxEntries) throw fail(`${quota.maxEntries} entries`);
	};
	/** Whether an unknown inode's handle has no name left (unreadable counts as none). */
	const unlinked = async (o: OpenInode): Promise<boolean> => {
		for (const file of o.files) {
			try {
				const a = await file.getattr?.();
				if (a?.nlink !== undefined) return a.nlink === 0;
			} catch {}
		}
		return true;
	};
	/** Registers an open handle by inode; `release` drops it once. */
	const hold = async (
		file: FsFile,
		path: string,
	): Promise<{ entry: OpenInode; release: () => void }> => {
		let id: { dev: unknown; ino: number | bigint } | null = null;
		try {
			const a = await file.getattr?.();
			if (a?.ino !== undefined) id = { dev: a.dev, ino: a.ino };
		} catch {}
		if (id === null) {
			try {
				id = lstatSync(join(hostDir, path), { bigint: true });
			} catch {}
		}
		// Inode 0 means the file system has none to give.
		const unknown = id === null || Number(id.ino) === 0;
		const key = id === null || unknown ? `unknown:${unknownCount++}` : keyOf(id.dev, id.ino);
		let o = open.get(key);
		if (!o) {
			o = { files: new Set(), unknown };
			open.set(key, o);
		}
		o.files.add(file);
		const entry = o;
		return {
			entry,
			release: () => {
				entry.files.delete(file);
				if (entry.files.size === 0 && open.get(key) === entry) open.delete(key);
			},
		};
	};
	const sizeOf = async (file: FsFile, fallback: () => number): Promise<number> => {
		try {
			const a = await file.getattr?.();
			if (a?.size !== undefined) return a.size;
		} catch {}
		return fallback();
	};
	const hostSize = (path: string) => {
		try {
			return lstatSync(join(hostDir, path)).size;
		} catch {
			return 0;
		}
	};
	const growTo = async (current: number, size: number | undefined) => {
		if (size !== undefined && size > current) await charge(size - current);
	};
	const wrap = async (file: FsFile, path: string, slot: symbol): Promise<FsFile> => {
		const { entry, release } = await hold(file, path);
		const w: FsFile = { ...file, read: (o, l) => file.read(o, l) };
		if (file.write) {
			const write = file.write.bind(file);
			w.write = (offset, data) =>
				serial(async () => {
					const cur = await sizeOf(file, () => hostSize(path));
					await growTo(cur, offset + data.length);
					return growing(entry, offset + data.length, () => write(offset, data));
				});
		}
		if (file.setattr) {
			const setattr = file.setattr.bind(file);
			w.setattr = (attr: FsSetAttr) =>
				serial(async () => {
					await growTo(await sizeOf(file, () => hostSize(path)), attr.size);
					return growing(entry, attr.size, () => setattr(attr));
				});
		}
		if (file.getattr) w.getattr = file.getattr.bind(file);
		if (file.fsync) w.fsync = file.fsync.bind(file);
		const close = file.close?.bind(file);
		w.close = () =>
			serial(async () => {
				// A failed close can leave the host file open: keep it charged, at the
				// length read now (the handle may not be readable afterwards).
				await lengthOf(entry);
				await close?.();
				release();
				slots.delete(slot);
			});
		return w;
	};
	const fs: Fs = {
		getattr: (p) => inner.getattr(p),
		readdir: (p) => inner.readdir(p),
		open: (p, flags) => serial(() => opening(p, () => inner.open(p, flags))),
	};
	if (inner.create) {
		const create = inner.create.bind(inner);
		fs.create = (p, mode) =>
			serial(() =>
				opening(p, async () => {
					await newName();
					return create(p, mode);
				}),
			);
	}
	if (inner.mkdir) {
		const mkdir = inner.mkdir.bind(inner);
		fs.mkdir = (p, mode) =>
			serial(async () => {
				await newName();
				return mkdir(p, mode);
			});
	}
	if (inner.symlink) {
		const symlink = inner.symlink.bind(inner);
		fs.symlink = (p, target) =>
			serial(async () => {
				await newName();
				await charge(target.length);
				return symlink(p, target);
			});
	}
	if (inner.link) {
		const link = inner.link.bind(inner);
		fs.link = (target, p) =>
			serial(async () => {
				await newName();
				// A hard link frees nothing until both names are gone: charge it again.
				await charge(hostSize(target));
				return link(target, p);
			});
	}
	if (inner.setattr) {
		const setattr = inner.setattr.bind(inner);
		fs.setattr = (p, attr) =>
			serial(async () => {
				await growTo(hostSize(p), attr.size);
				// A held inode may have no readable handle left to learn the length from.
				let held: OpenInode | undefined;
				try {
					const st = lstatSync(join(hostDir, p), { bigint: true });
					held = open.get(keyOf(st.dev, st.ino));
				} catch {}
				const result = await growing(held, attr.size, () => setattr(p, attr));
				if (held && attr.size !== undefined) held.length = attr.size;
				return result;
			});
	}
	if (inner.readlink) fs.readlink = inner.readlink.bind(inner);
	if (inner.remove) {
		const remove = inner.remove.bind(inner);
		fs.remove = (p, isDir) => serial(async () => remove(p, isDir));
	}
	if (inner.rename) {
		const rename = inner.rename.bind(inner);
		fs.rename = (from, to) => serial(async () => rename(from, to));
	}
	// The last mount is gone (unmounted, or the VM exited): its handles with it.
	fs.close = async () => {
		open.clear();
		slots.clear();
		await inner.close?.();
	};
	fs.statfs = async () => {
		const u = await serial(measure);
		const blocks = Math.floor(quota.maxBytes / 4096);
		const used = Math.ceil(u.bytes / 4096);
		const free = Math.max(0, blocks - used);
		return {
			bsize: 4096,
			blocks,
			bfree: free,
			bavail: free,
			files: quota.maxEntries,
			ffree: Math.max(0, quota.maxEntries - u.entries),
		};
	};
	return fs;
}
