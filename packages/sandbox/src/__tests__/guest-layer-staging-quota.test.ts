import { afterEach, describe, expect, it } from "bun:test";
import {
	closeSync,
	existsSync,
	mkdtempSync,
	openSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import type { Fs, FsFile } from "unkernel";
import { nodeFs } from "unkernel/node";
import { STAGED_LIST_MAX_BYTES } from "../unkernel/guest-layer/guest";
import { guestLayerStagingQuota, stagingQuotaFs } from "../unkernel/guest-layer/staging-quota";
import { TarWriter } from "../unkernel/guest-layer/tar";
import { DEFAULT_GUEST_LAYER_LIMITS } from "../unkernel/guest-layer/tree";

const dirs: string[] = [];
function tmp(): string {
	const d = mkdtempSync(join(tmpdir(), "guest-layer-quota-"));
	dirs.push(d);
	return d;
}
afterEach(() => {
	for (const d of dirs.splice(0)) cleanupTmpDirSync(d);
});

const makeError = (code: string, msg: string) => Object.assign(new Error(msg), { code });

async function codeOf(p: Promise<unknown> | unknown): Promise<string | null> {
	try {
		await p;
		return null;
	} catch (e) {
		return (e as { code?: string }).code ?? "none";
	}
}

/**
 * Closes handles a test may still hold when an assertion throws. A handle the
 * test already closed closes again harmlessly; an unclosed one would otherwise
 * be closed by garbage collection, which Bun reports as an unhandled error.
 */
async function closeQuietly(...files: (FsFile | undefined)[]): Promise<void> {
	for (const f of files) await f?.close?.()?.catch(() => {});
}

describe("guest layer staging mount quota (#869)", () => {
	it("refuses guest writes past the byte quota with ENOSPC, and the host file stays under it", async () => {
		const dir = tmp();
		const fs = stagingQuotaFs(nodeFs(dir), dir, { maxBytes: 1000, maxEntries: 100, makeError });
		const f = await fs.create?.("/a", 0o600);
		let g: FsFile | undefined;
		try {
			expect(await f?.write?.(0, new Uint8Array(600))).toBe(600);
			expect(await codeOf(f?.write?.(600, new Uint8Array(600)))).toBe("ENOSPC");
			// A second file shares the same budget.
			g = await fs.create?.("/b", 0o600);
			expect(await codeOf(g?.write?.(0, new Uint8Array(500)))).toBe("ENOSPC");
			expect(await g?.write?.(0, new Uint8Array(400))).toBe(400);
			await f?.close?.();
			await g?.close?.();
			expect(statSync(join(dir, "a")).size + statSync(join(dir, "b")).size).toBeLessThanOrEqual(
				1000,
			);
		} finally {
			await closeQuietly(f, g);
		}
	});

	it("counts a sparse write at a far offset and a truncate that grows a file", async () => {
		const dir = tmp();
		const fs = stagingQuotaFs(nodeFs(dir), dir, { maxBytes: 1000, maxEntries: 100, makeError });
		const f = await fs.create?.("/a", 0o600);
		try {
			expect(await codeOf(f?.write?.(10_000_000, new Uint8Array(1)))).toBe("ENOSPC");
			expect(await codeOf(f?.setattr?.({ size: 10_000_000 }))).toBe("ENOSPC");
			expect(await codeOf(fs.setattr?.("/a", { size: 10_000_000 }))).toBe("ENOSPC");
			await f?.close?.();
			expect(statSync(join(dir, "a")).size).toBe(0);
		} finally {
			await closeQuietly(f);
		}
	});

	it("space freed by removals and by the host's wipe is usable again", async () => {
		const dir = tmp();
		const fs = stagingQuotaFs(nodeFs(dir), dir, { maxBytes: 1000, maxEntries: 100, makeError });
		const f = await fs.create?.("/a", 0o600);
		let g: FsFile | undefined;
		let h: FsFile | undefined;
		try {
			await f?.write?.(0, new Uint8Array(900));
			await f?.close?.();
			await fs.remove?.("/a", false);
			g = await fs.create?.("/b", 0o600);
			expect(await g?.write?.(0, new Uint8Array(900))).toBe(900);
			await g?.close?.();
			// Host-written files (outside the mount) count toward what is on disk.
			writeFileSync(join(dir, "b"), "");
			h = await fs.create?.("/c", 0o600);
			expect(await h?.write?.(0, new Uint8Array(900))).toBe(900);
			await h?.close?.();
		} finally {
			await closeQuietly(f, g, h);
		}
	});

	it("refuses new names past the entry quota", async () => {
		const dir = tmp();
		const fs = stagingQuotaFs(nodeFs(dir), dir, { maxBytes: 1_000_000, maxEntries: 3, makeError });
		await fs.mkdir?.("/d", 0o700);
		const x = await fs.create?.("/d/x", 0o600);
		await x?.close?.();
		await fs.symlink?.("/l", "x");
		expect(await codeOf(fs.create?.("/y", 0o600))).toBe("ENOSPC");
		expect(await codeOf(fs.mkdir?.("/e", 0o700))).toBe("ENOSPC");
		expect(await codeOf(fs.link?.("/d/x", "/h"))).toBe("ENOSPC");
	});

	it("fits the staging a capture of a layer at the maximum size and entry count needs", () => {
		// Worst-case tar overhead per entry beyond its path bytes: a 4095-byte path
		// (GNU long-name record) on a symlink with a 4095-byte target (long-link
		// record), or on a 1-byte file (data padded to a block). Path bytes in
		// total are bounded by the listing, which holds every path once.
		const dir = tmp();
		const longPath = Array(16).fill("a".repeat(255)).join("/").slice(0, 4095);
		let n = 0;
		const measureTar = (add: (t: TarWriter) => void) => {
			const p = join(dir, `t${n++}`);
			const fd = openSync(p, "w");
			try {
				add(new TarWriter(fd));
			} finally {
				closeSync(fd);
			}
			return statSync(p).size - (longPath.length + 1);
		};
		const base = { path: longPath, uid: 0, gid: 0, mtime: 0 };
		const perEntry = Math.max(
			measureTar((t) =>
				t.add({ ...base, type: "symlink", mode: 0o777, linkname: "b".repeat(4095) }),
			),
			// File data itself is counted in maxBytes.
			measureTar((t) =>
				t.add({ ...base, type: "file", mode: 0o644, size: 1 }, (w) => w(new Uint8Array(1))),
			) - 1,
		);
		const l = DEFAULT_GUEST_LAYER_LIMITS;
		// Path bytes (<= one listing), plus list, opaque and want (each <= the
		// listing limit) beside the archive, whose end is padded to a 10 KiB record.
		const need = l.maxBytes + l.maxEntries * perEntry + 4 * STAGED_LIST_MAX_BYTES + 2 * 10240;
		const q = guestLayerStagingQuota();
		expect(q.maxBytes).toBeGreaterThanOrEqual(need);
		// One run's names: the run dir plus probe, list, dirs, opaque, want, capture.tar.
		expect(q.maxEntries).toBeGreaterThanOrEqual(16);
	});

	it("a rename the host refuses leaves both files, the charge and later operations as they were", async () => {
		// Windows refuses to rename over a file that is open (EPERM). Simulated
		// here so every OS checks the quota's side of a refused rename.
		const dir = tmp();
		const inner = nodeFs(dir);
		const refusing: Fs = {
			...inner,
			rename: async () => {
				throw makeError("EPERM", "operation not permitted, rename");
			},
		};
		const fs = stagingQuotaFs(refusing, dir, { maxBytes: 1000, maxEntries: 100, makeError });
		const f = await fs.create?.("/a", 0o600);
		try {
			await f?.write?.(0, new Uint8Array(600));
			const b = await fs.create?.("/b", 0o600);
			try {
				await b?.write?.(0, new Uint8Array(100));
			} finally {
				await closeQuietly(b);
			}
			expect(await codeOf(fs.rename?.("/b", "/a"))).toBe("EPERM");
			expect(statSync(join(dir, "a")).size).toBe(600);
			expect(statSync(join(dir, "b")).size).toBe(100);
			// 700 bytes charged, no more and no less.
			expect(await codeOf(f?.write?.(600, new Uint8Array(301)))).toBe("ENOSPC");
			expect(await f?.write?.(600, new Uint8Array(300))).toBe(300);
		} finally {
			await closeQuietly(f);
		}
		expect(statSync(join(dir, "a")).size).toBe(900);
	});

	describe("files removed while open stay charged until their last handle closes", () => {
		const quotaFs = (maxBytes = 1000) => {
			const dir = tmp();
			return {
				dir,
				fs: stagingQuotaFs(nodeFs(dir), dir, { maxBytes, maxEntries: 100, makeError }),
			};
		};
		const fill = async (fs: ReturnType<typeof quotaFs>["fs"], p: string, n: number) => {
			const f = await fs.create?.(p, 0o600);
			try {
				return await codeOf(f?.write?.(0, new Uint8Array(n)));
			} finally {
				await closeQuietly(f);
			}
		};

		it("create, open, remove, then write past the quota is refused", async () => {
			const { fs } = quotaFs();
			const f = await fs.create?.("/a", 0o600);
			try {
				expect(await f?.write?.(0, new Uint8Array(600))).toBe(600);
				await fs.remove?.("/a", false);
				expect(await codeOf(f?.write?.(600, new Uint8Array(600)))).toBe("ENOSPC");
				// The unnamed file's bytes still use the budget other files share.
				expect(await fill(fs, "/b", 600)).toBe("ENOSPC");
				await f?.close?.();
				expect(await fill(fs, "/c", 900)).toBeNull();
			} finally {
				await closeQuietly(f);
			}
		});

		it("several handles on one file: charged once, until the last closes", async () => {
			const { fs } = quotaFs();
			const f = await fs.create?.("/a", 0o600);
			let g: FsFile | undefined;
			let h: FsFile | undefined;
			try {
				g = await fs.open("/a", { read: true, write: true, truncate: false, append: false });
				h = await fs.open("/a", { read: true, write: false, truncate: false, append: false });
				await g.write?.(0, new Uint8Array(600));
				await fs.remove?.("/a", false);
				// Charged once: 600 + 300 fits, 600 + 500 does not.
				expect(await fill(fs, "/b", 500)).toBe("ENOSPC");
				await f?.close?.();
				await g.close?.();
				expect(await fill(fs, "/b2", 500)).toBe("ENOSPC");
				await h.close?.();
				// A second close of a handle changes nothing.
				await h.close?.().catch(() => {});
				expect(await fill(fs, "/c", 900)).toBeNull();
			} finally {
				await closeQuietly(f, g, h);
			}
		});

		it("a hard link left after one name is removed counts by that name, not twice", async () => {
			const { fs } = quotaFs(2000);
			const f = await fs.create?.("/a", 0o600);
			try {
				await f?.write?.(0, new Uint8Array(600));
				await fs.link?.("/a", "/h");
				await fs.remove?.("/a", false);
				expect(await fill(fs, "/b", 1500)).toBe("ENOSPC");
				expect(await fill(fs, "/c", 1300)).toBeNull();
			} finally {
				await closeQuietly(f);
			}
		});

		it("a rename over an open file keeps the replaced file charged", async () => {
			const { dir, fs } = quotaFs();
			const f = await fs.create?.("/a", 0o600);
			try {
				await f?.write?.(0, new Uint8Array(600));
				expect(await fill(fs, "/b", 100)).toBeNull();
				const renamed = await codeOf(fs.rename?.("/b", "/a"));
				if (process.platform === "win32") {
					// Windows will not replace a file that is open: the guest gets EPERM
					// and both names keep their own bytes.
					expect(renamed).toBe("EPERM");
					expect(statSync(join(dir, "a")).size).toBe(600);
					expect(statSync(join(dir, "b")).size).toBe(100);
				} else {
					expect(renamed).toBeNull();
					expect(statSync(join(dir, "a")).size).toBe(100);
					expect(existsSync(join(dir, "b"))).toBe(false);
				}
				// Either way the 600 bytes still held open stay charged beside the 100.
				expect(await fill(fs, "/c", 400)).toBe("ENOSPC");
				await f?.close?.();
			} finally {
				await closeQuietly(f);
			}
			// Once the handle is closed Windows renames too, and the replaced bytes are freed.
			if (process.platform === "win32") expect(await codeOf(fs.rename?.("/b", "/a"))).toBeNull();
			expect(statSync(join(dir, "a")).size).toBe(100);
			expect(await fill(fs, "/c2", 800)).toBeNull();
		});

		it("a truncate through the open handle of a removed file frees and grows against the quota", async () => {
			const { fs } = quotaFs();
			const f = await fs.create?.("/a", 0o600);
			try {
				await f?.write?.(0, new Uint8Array(900));
				await fs.remove?.("/a", false);
				await f?.setattr?.({ size: 100 });
				expect(await fill(fs, "/b", 800)).toBeNull();
				// 800 named bytes plus 200 bytes of growth fit only if the existing
				// 100 unnamed bytes are not charged.
				expect(await codeOf(f?.setattr?.({ size: 300 }))).toBe("ENOSPC");
			} finally {
				await closeQuietly(f);
			}
		});

		it("many removed-but-open files add up", async () => {
			const { fs } = quotaFs();
			const open: (FsFile | undefined)[] = [];
			try {
				for (let i = 0; i < 10; i++) {
					const f = await fs.create?.(`/f${i}`, 0o600);
					open.push(f);
					await f?.write?.(0, new Uint8Array(90));
					await fs.remove?.(`/f${i}`, false);
				}
				expect(await fill(fs, "/b", 200)).toBe("ENOSPC");
				for (const f of open) await f?.close?.();
				expect(await fill(fs, "/b2", 900)).toBeNull();
			} finally {
				await closeQuietly(...open);
			}
		});

		it("handles that go away with the VM (unmount) leave no charge behind", async () => {
			const { fs } = quotaFs();
			const f = await fs.create?.("/a", 0o600);
			try {
				await f?.write?.(0, new Uint8Array(900));
				await fs.remove?.("/a", false);
				// The VM exits: the 9p server drops its fids and the last mount closes the Fs.
				await fs.close?.();
				expect(await fill(fs, "/b", 900)).toBeNull();
				// The file server's late close of the same handle is harmless.
				await codeOf(f?.close?.());
				expect(await fill(fs, "/c", 50)).toBeNull();
			} finally {
				await closeQuietly(f);
			}
		});
	});

	// #876
	describe("open handles", () => {
		const RW = { read: true, write: true, truncate: false, append: false };

		it("caps the open handles of a mount with EMFILE, freeing a slot on close", async () => {
			const dir = tmp();
			const fs = stagingQuotaFs(nodeFs(dir), dir, {
				maxBytes: 1000,
				maxEntries: 100,
				maxOpenFiles: 2,
				makeError,
			});
			const held: (FsFile | undefined)[] = [];
			try {
				held.push(await fs.create?.("/a", 0o600));
				// An open that fails takes no slot.
				expect(await codeOf(fs.open("/missing", RW))).not.toBeNull();
				held.push(await fs.open("/a", RW));
				expect(await codeOf(fs.open("/a", RW).then((f) => held.push(f)))).toBe("EMFILE");
				expect(await codeOf(fs.create?.("/b", 0o600))).toBe("EMFILE");
				expect(existsSync(join(dir, "b"))).toBe(false);
				await held[0]?.close?.();
				held.push(await fs.open("/a", RW));
				// The VM exits: its handles go with it.
				await fs.close?.();
				held.push(await fs.open("/a", RW), await fs.open("/a", RW));
			} finally {
				await closeQuietly(...held);
			}
		});

		it("caps open handles by default", async () => {
			const dir = tmp();
			const fs = stagingQuotaFs(nodeFs(dir), dir, { maxBytes: 1000, maxEntries: 100, makeError });
			const held: (FsFile | undefined)[] = [await fs.create?.("/a", 0o600)];
			try {
				for (let i = 1; i < 64; i++) held.push(await fs.open("/a", RW));
				expect(await codeOf(fs.open("/a", RW).then((f) => held.push(f)))).toBe("EMFILE");
			} finally {
				await closeQuietly(...held);
			}
		});

		it("treats inode 0 as unknown: each unnamed handle is charged, a named one once", async () => {
			const dir = tmp();
			const inner = nodeFs(dir);
			const zeroIno = (f: FsFile): FsFile => ({
				...f,
				read: (o, l) => f.read(o, l),
				write: (o, d) => f.write?.(o, d) as Promise<number>,
				getattr: async () => ({ ...(await f.getattr?.()), ino: 0 }) as never,
				close: async () => f.close?.(),
			});
			const fs = stagingQuotaFs(
				{
					...inner,
					open: async (p, flags) => zeroIno(await inner.open(p, flags)),
					create: async (p, mode) => zeroIno((await inner.create?.(p, mode)) as FsFile),
				},
				dir,
				{ maxBytes: 1000, maxEntries: 100, makeError },
			);
			const held: (FsFile | undefined)[] = [];
			try {
				const a = await fs.create?.("/a", 0o600);
				held.push(a);
				await a?.write?.(0, new Uint8Array(400));
				// Named: 400 charged once, so 500 more fit.
				const b = await fs.create?.("/b", 0o600);
				held.push(b);
				expect(await b?.write?.(0, new Uint8Array(500))).toBe(500);
				await fs.remove?.("/a", false);
				await fs.remove?.("/b", false);
				// Both unnamed files stay charged: 900 held.
				const c = await fs.create?.("/c", 0o600);
				held.push(c);
				expect(await codeOf(c?.write?.(0, new Uint8Array(200)))).toBe("ENOSPC");
				expect(await c?.write?.(0, new Uint8Array(100))).toBe(100);
			} finally {
				await closeQuietly(...held);
			}
		});

		it("keeps a handle charged until its close succeeds", async () => {
			const dir = tmp();
			const inner = nodeFs(dir);
			let failClose = true;
			const fs = stagingQuotaFs(
				{
					...inner,
					create: async (p, mode) => {
						const f = (await inner.create?.(p, mode)) as FsFile;
						if (p !== "/a") return f;
						return {
							...f,
							read: (o, l) => f.read(o, l),
							write: (o, d) => f.write?.(o, d) as Promise<number>,
							getattr: async () => (await f.getattr?.()) as never,
							close: async () => {
								if (failClose) throw makeError("EIO", "close failed");
								await f.close?.();
							},
						};
					},
				},
				dir,
				{ maxBytes: 1000, maxEntries: 100, maxOpenFiles: 2, makeError },
			);
			const held: (FsFile | undefined)[] = [];
			try {
				const a = await fs.create?.("/a", 0o600);
				held.push(a);
				await a?.write?.(0, new Uint8Array(600));
				await fs.remove?.("/a", false);
				expect(await codeOf(a?.close?.())).toBe("EIO");
				const b = await fs.create?.("/b", 0o600);
				held.push(b);
				expect(await codeOf(b?.write?.(0, new Uint8Array(600)))).toBe("ENOSPC");
				// It still holds its slot too.
				expect(await codeOf(fs.create?.("/c", 0o600))).toBe("EMFILE");
				failClose = false;
				await a?.close?.();
				expect(await b?.write?.(0, new Uint8Array(600))).toBe(600);
			} finally {
				failClose = false;
				await closeQuietly(...held);
			}
		});

		it("charges the length last seen when a failed close leaves the handle unreadable", async () => {
			const dir = tmp();
			const inner = nodeFs(dir);
			let closed = false;
			let raw: FsFile | undefined;
			const fs = stagingQuotaFs(
				{
					...inner,
					create: async (p, mode) => {
						const f = (await inner.create?.(p, mode)) as FsFile;
						if (p !== "/a") return f;
						raw = f;
						return {
							...f,
							read: (o, l) => f.read(o, l),
							write: (o, d) => f.write?.(o, d) as Promise<number>,
							// As a real handle after a failed close: nothing works on it.
							getattr: async () => {
								if (closed) throw makeError("EBADF", "bad file descriptor");
								return (await f.getattr?.()) as never;
							},
							close: async () => {
								closed = true;
								throw makeError("EIO", "close failed");
							},
						};
					},
				},
				dir,
				{ maxBytes: 1000, maxEntries: 100, makeError },
			);
			const held: (FsFile | undefined)[] = [];
			try {
				const a = await fs.create?.("/a", 0o600);
				await a?.write?.(0, new Uint8Array(600));
				await fs.remove?.("/a", false);
				expect(await codeOf(a?.close?.())).toBe("EIO");
				const b = await fs.create?.("/b", 0o600);
				held.push(b);
				// The 600 stay charged, and no more than that.
				expect(await codeOf(b?.write?.(0, new Uint8Array(401)))).toBe("ENOSPC");
				expect(await b?.write?.(0, new Uint8Array(400))).toBe(400);
			} finally {
				await closeQuietly(raw, ...held);
			}
		});
		it("charges a path truncate made after a failed close, once the name is gone", async () => {
			const dir = tmp();
			const inner = nodeFs(dir);
			let closed = false;
			let raw: FsFile | undefined;
			const fs = stagingQuotaFs(
				{
					...inner,
					create: async (p, mode) => {
						const f = (await inner.create?.(p, mode)) as FsFile;
						if (p !== "/a") return f;
						raw = f;
						return {
							...f,
							read: (o, l) => f.read(o, l),
							write: (o, d) => f.write?.(o, d) as Promise<number>,
							getattr: async () => {
								if (closed) throw makeError("EBADF", "bad file descriptor");
								return (await f.getattr?.()) as never;
							},
							close: async () => {
								closed = true;
								throw makeError("EIO", "close failed");
							},
						};
					},
				},
				dir,
				{ maxBytes: 1000, maxEntries: 100, makeError },
			);
			const held: (FsFile | undefined)[] = [];
			try {
				const a = await fs.create?.("/a", 0o600);
				await a?.write?.(0, new Uint8Array(100));
				expect(await codeOf(a?.close?.())).toBe("EIO");
				await fs.setattr?.("/a", { size: 600 });
				await fs.remove?.("/a", false);
				const b = await fs.create?.("/b", 0o600);
				held.push(b);
				expect(await codeOf(b?.write?.(0, new Uint8Array(401)))).toBe("ENOSPC");
				expect(await b?.write?.(0, new Uint8Array(400))).toBe(400);
			} finally {
				await closeQuietly(raw, ...held);
			}
		});

		/** `/a` fails its close and is unreadable from then on (or once `unreadable`). */
		function failingClose(dir: string) {
			const inner = nodeFs(dir);
			const ctl = {
				unreadable: false,
				raw: undefined as FsFile | undefined,
				beforeWrite: async () => {},
				afterSetattr: () => {},
			};
			const fs = stagingQuotaFs(
				{
					...inner,
					remove: async (p) => unlinkSync(join(dir, p)),
					setattr: async (p, attr) => {
						await inner.setattr?.(p, attr);
						ctl.afterSetattr();
					},
					create: async (p, mode) => {
						const f = (await inner.create?.(p, mode)) as FsFile;
						if (p !== "/a") return f;
						ctl.raw = f;
						return {
							...f,
							read: (o, l) => f.read(o, l),
							write: async (o, d) => {
								await ctl.beforeWrite();
								return (await f.write?.(o, d)) as number;
							},
							getattr: async () => {
								if (ctl.unreadable) throw makeError("EBADF", "bad file descriptor");
								return (await f.getattr?.()) as never;
							},
							close: async () => {
								ctl.unreadable = true;
								throw makeError("EIO", "close failed");
							},
						};
					},
				},
				dir,
				{ maxBytes: 1000, maxEntries: 100, makeError },
			);
			return { fs, ctl };
		}

		/** `/a` is unlinked at 600 bytes: exactly 400 more must fit. */
		async function expect600Held(fs: Fs) {
			const b = await fs.create?.("/b", 0o600);
			try {
				expect(await codeOf(b?.write?.(0, new Uint8Array(401)))).toBe("ENOSPC");
				expect(await b?.write?.(0, new Uint8Array(400))).toBe(400);
			} finally {
				await closeQuietly(b);
			}
		}

		it("charges a write still in flight when a close that fails begins", async () => {
			const { fs, ctl } = failingClose(tmp());
			try {
				const a = await fs.create?.("/a", 0o600);
				await a?.write?.(0, new Uint8Array(100));
				const entered = Promise.withResolvers<void>();
				const gate = Promise.withResolvers<void>();
				ctl.beforeWrite = () => {
					entered.resolve();
					return gate.promise;
				};
				const write = a?.write?.(100, new Uint8Array(500));
				await entered.promise;
				const close = codeOf(a?.close?.());
				// Reads through the same handle finish after the close's own length read.
				await ctl.raw?.getattr?.();
				gate.resolve();
				expect(await write).toBe(500);
				expect(await close).toBe("EIO");
				await fs.remove?.("/a", false);
				await expect600Held(fs);
			} finally {
				await closeQuietly(ctl.raw);
			}
		});

		it("charges a path truncate that grew the file and then failed", async () => {
			const { fs, ctl } = failingClose(tmp());
			try {
				const a = await fs.create?.("/a", 0o600);
				await a?.write?.(0, new Uint8Array(100));
				expect(await codeOf(a?.close?.())).toBe("EIO");
				ctl.afterSetattr = () => {
					throw makeError("EPERM", "chmod failed");
				};
				expect(await codeOf(fs.setattr?.("/a", { size: 600, mode: 0o644 }))).toBe("EPERM");
				await fs.remove?.("/a", false);
				await expect600Held(fs);
			} finally {
				await closeQuietly(ctl.raw);
			}
		});

		it("charges a path truncate whose name is removed as it finishes", async () => {
			const { fs, ctl } = failingClose(tmp());
			try {
				const a = await fs.create?.("/a", 0o600);
				await a?.write?.(0, new Uint8Array(100));
				expect(await codeOf(a?.close?.())).toBe("EIO");
				let removal: Promise<void> | undefined;
				ctl.afterSetattr = () => {
					removal = fs.remove?.("/a", false);
				};
				await fs.setattr?.("/a", { size: 600 });
				await removal;
				await expect600Held(fs);
			} finally {
				await closeQuietly(ctl.raw);
			}
		});

		it("charges writes made after the last length read when the close cannot read one", async () => {
			const { fs, ctl } = failingClose(tmp());
			try {
				const a = await fs.create?.("/a", 0o600);
				await a?.write?.(0, new Uint8Array(100));
				await fs.remove?.("/a", false);
				await fs.statfs?.();
				await a?.write?.(100, new Uint8Array(500));
				ctl.unreadable = true;
				expect(await codeOf(a?.close?.())).toBe("EIO");
				await expect600Held(fs);
			} finally {
				await closeQuietly(ctl.raw);
			}
		});
	});
});
