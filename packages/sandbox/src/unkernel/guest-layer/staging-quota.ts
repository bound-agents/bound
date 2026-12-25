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
 * closes with the VM. Growing operations are serialized, so two concurrent
 * writes cannot both pass a check one of them alone fits.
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

export interface StagingQuota {
	maxBytes: number;
	maxEntries: number;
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
}

export function stagingQuotaFs(inner: Fs, hostDir: string, quota: StagingQuota): Fs {
	const fail = (what: string) =>
		(quota.makeError ?? ((code, msg) => Object.assign(new Error(msg), { code })))(
			"ENOSPC",
			`ENOSPC: guest layer staging quota reached (${what})`,
		);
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
				if (a?.size !== undefined) return a.size;
			} catch {}
		}
		// No length from any handle: assume it holds what the quota allows.
		return quota.maxBytes;
	};
	const measure = async (): Promise<Usage> => {
		const u = measureNames(hostDir);
		for (const [key, o] of open) {
			if (u.named.has(key)) continue;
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
	/** Registers an open handle by inode; the returned function releases it once. */
	const hold = async (file: FsFile, path: string): Promise<() => void> => {
		let key: string | null = null;
		try {
			const a = await file.getattr?.();
			if (a?.ino !== undefined) key = keyOf(a.dev, a.ino);
		} catch {}
		if (key === null) {
			try {
				const st = lstatSync(join(hostDir, path), { bigint: true });
				key = keyOf(st.dev, st.ino);
			} catch {
				key = `unknown:${path}:${Math.random()}`;
			}
		}
		let o = open.get(key);
		if (!o) {
			o = { files: new Set() };
			open.set(key, o);
		}
		o.files.add(file);
		const entry = o;
		const k = key;
		return () => {
			entry.files.delete(file);
			if (entry.files.size === 0 && open.get(k) === entry) open.delete(k);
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
	const wrap = async (file: FsFile, path: string): Promise<FsFile> => {
		const release = await hold(file, path);
		const w: FsFile = { ...file, read: (o, l) => file.read(o, l) };
		if (file.write) {
			const write = file.write.bind(file);
			w.write = (offset, data) =>
				serial(async () => {
					const cur = await sizeOf(file, () => hostSize(path));
					await growTo(cur, offset + data.length);
					return write(offset, data);
				});
		}
		if (file.setattr) {
			const setattr = file.setattr.bind(file);
			w.setattr = (attr: FsSetAttr) =>
				serial(async () => {
					await growTo(await sizeOf(file, () => hostSize(path)), attr.size);
					return setattr(attr);
				});
		}
		if (file.getattr) w.getattr = file.getattr.bind(file);
		if (file.fsync) w.fsync = file.fsync.bind(file);
		const close = file.close?.bind(file);
		w.close = async () => {
			release();
			await close?.();
		};
		return w;
	};
	const fs: Fs = {
		getattr: (p) => inner.getattr(p),
		readdir: (p) => inner.readdir(p),
		open: async (p, flags) => wrap(await inner.open(p, flags), p),
	};
	if (inner.create) {
		const create = inner.create.bind(inner);
		fs.create = (p, mode) =>
			serial(async () => {
				await newName();
				return wrap(await create(p, mode), p);
			});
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
				return setattr(p, attr);
			});
	}
	if (inner.readlink) fs.readlink = inner.readlink.bind(inner);
	if (inner.remove) fs.remove = inner.remove.bind(inner);
	if (inner.rename) fs.rename = inner.rename.bind(inner);
	// The last mount is gone (unmounted, or the VM exited): its handles with it.
	fs.close = async () => {
		open.clear();
		await inner.close?.();
	};
	fs.statfs = async () => {
		const u = await measure();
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
