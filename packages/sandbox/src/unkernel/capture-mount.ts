/**
 * Makes the refusal-capture directory delete-only inside a guest (#802).
 *
 * The guest's `/home/user` is an in-memory copy that is written back to the
 * ClusterFs later. The ClusterFs refuses writes to captures, but by then the
 * guest program has been told they succeeded, and a move has already dropped its
 * source. Refusing at the 9p mount gives the program EROFS at the time.
 *
 * The kernel gets a guarded view; the host keeps the unguarded object, which it
 * uses to stage hydrated captures. The guest kernel resolves symlinks before
 * calling a mount.
 */

import type { FsFile, FsOpenFlags, FsSetAttr } from "unkernel";
import { REFUSAL_CAPTURE_ROOT } from "../cluster-fs";
import { deleteOnlyError, isSameOrDescendant } from "../vfs/internal";

/** The view of `guest` to mount at `mountRoot`; `guest` itself when no capture can be beneath it. */
export function protectGuestCaptures<T extends object>(guest: T, mountRoot: string): T {
	if (!isSameOrDescendant(mountRoot, REFUSAL_CAPTURE_ROOT)) return guest;
	const root = REFUSAL_CAPTURE_ROOT.slice(mountRoot.length);
	const reserved = (path: string) => isSameOrDescendant(root, path);
	const refuse = (syscall: string, ...paths: string[]) => {
		const path = paths.find(reserved);
		if (path !== undefined) throw deleteOnlyError(syscall, path);
	};
	const fs = guest as unknown as {
		open(path: string, flags: FsOpenFlags): FsFile;
		create(path: string, mode: number): FsFile;
		mkdir(path: string, mode: number): void;
		symlink(path: string, target: string): void;
		setattr(path: string, attr: FsSetAttr): void;
		rename(from: string, to: string): void;
	};
	const guarded: Record<PropertyKey, unknown> = {
		open(path: string, flags: FsOpenFlags): FsFile {
			if (flags.write || flags.truncate || flags.append) refuse("open", path);
			const file = fs.open(path, flags);
			if (!reserved(path)) return file;
			return {
				read: (offset, length) => file.read(offset, length),
				...(file.getattr && { getattr: file.getattr.bind(file) }),
				setattr: () => refuse("setattr", path),
			};
		},
		create(path: string, mode: number): FsFile {
			refuse("open", path);
			return fs.create(path, mode);
		},
		mkdir(path: string, mode: number): void {
			refuse("mkdir", path);
			fs.mkdir(path, mode);
		},
		symlink(path: string, target: string): void {
			refuse("symlink", path);
			fs.symlink(path, target);
		},
		setattr(path: string, attr: FsSetAttr): void {
			refuse("setattr", path);
			fs.setattr(path, attr);
		},
		rename(from: string, to: string): void {
			refuse("rename", from, to);
			fs.rename(from, to);
		},
	};
	return new Proxy(guest, {
		get(target, property) {
			if (Object.hasOwn(guarded, property)) return guarded[property];
			// MemoryFs has private fields, so its methods need the real object as `this`.
			const value = Reflect.get(target, property, target) as unknown;
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
