import Database from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { applySchema, findMemoryValueByKey } from "@bound/core";
import { createClusterFs } from "@bound/sandbox";
import { TypedEventEmitter } from "@bound/shared";
import { createTerminalSessions, TERMINAL_EPHEMERAL_ROOT_NOTICE } from "../commands/start/terminal";

const logger = { info: () => {}, warn: () => {} };

describe("createTerminalSessions (#613)", () => {
	test("is null without a ClusterFs or without unkernel support", () => {
		const db = new Database(":memory:");
		const base = { db, siteId: "s", eventBus: new TypedEventEmitter(), logger };
		expect(createTerminalSessions({ ...base, clusterFs: null })).toBeNull();
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		expect(
			createTerminalSessions({ ...base, clusterFs: fs, support: () => ({ supported: false }) }),
		).toBeNull();
	});

	test("spawns sessions with persistence, the agent's distro image, and sync notices", async () => {
		const db = new Database(":memory:");
		applySchema(db);
		const eventBus = new TypedEventEmitter();
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const seen: Record<string, unknown>[] = [];
		const warnings: unknown[] = [];
		let reportConflict!: (paths: string[]) => void;
		let reportSkippedConflict!: (paths: string[]) => void;
		const manager = createTerminalSessions({
			clusterFs: fs,
			db,
			siteId: "site-1",
			eventBus,
			logger: { info: () => {}, warn: (message, ctx) => warnings.push({ message, ctx }) },
			support: () => ({ supported: true }),
			sandboxExecutor: { activeDistro: { path: "/img/alpine" } } as never,
			createSession: (async (options: Record<string, unknown>) => {
				seen.push(options);
				reportConflict = options.onConflict as (p: string[]) => void;
				reportSkippedConflict = options.onSkippedConflict as (p: string[]) => void;
				let end!: (e: { kind: "closed"; exitCode: null }) => void;
				return {
					output: new ReadableStream(),
					write: async () => {},
					resize: () => {},
					close: async () => end({ kind: "closed", exitCode: null }),
					ended: new Promise((r) => {
						end = r;
					}),
				};
			}) as never,
		});
		if (!manager) throw new Error("expected a terminal manager");
		const info = await manager.create({ cols: 90, rows: 30 });
		expect(seen[0]).toMatchObject({
			clusterFs: fs,
			persistence: { db, siteId: "site-1" },
			eventBus,
			cols: 90,
			rows: 30,
			distroPath: "/img/alpine",
		});
		const output: string[] = [];
		const notices: string[] = [];
		const listener = {
			onOutput: (data: string) => output.push(data),
			onNotice: (message: string) => notices.push(message),
			onExit: () => {},
		};
		const attachment = manager.attach(info.id, listener);
		if (!attachment) throw new Error("expected a terminal attachment");
		reportConflict(["/workspace/x"]);
		reportSkippedConflict(["/workspace/y"]);
		expect(warnings).toEqual([
			{
				message: "terminal flush overwrote concurrent edits (last writer wins)",
				ctx: { paths: ["/workspace/x"] },
			},
			{
				message: "terminal flush skipped concurrent edits",
				ctx: { paths: ["/workspace/y"] },
			},
		]);
		expect(notices).toEqual(['Terminal changes replaced concurrent edits: "/workspace/x"']);
		expect(output).toEqual([]);
		attachment.detach();
		expect(manager.attach(info.id, listener)?.replay).toBe("");
		expect(notices).toHaveLength(1);
		(seen[0]?.onUnsaved as (f: Array<{ path: string; detail: string }>) => void)([
			{ path: "/home/user/big", detail: "9 bytes; the limit is 5 bytes per file" },
		]);
		expect(notices[1]).toBe(
			'Not saved, and lost if Bound restarts: "/home/user/big" (9 bytes; the limit is 5 bytes per file)',
		);
		(seen[0]?.onSavedLater as (paths: string[]) => void)(["/home/user/big"]);
		expect(notices[2]).toBe('Now saved: "/home/user/big"');
		type Held = { paths: string[]; waitsFor: string[]; waitsForOthers: number };
		const onHeld = seen[0]?.onHeldDeletions as ((held: Held) => void) | undefined;
		onHeld?.({
			paths: ["/a", "/b", "/c", "/d", "/e"],
			waitsFor: ["/home/user/big"],
			waitsForOthers: 0,
		});
		expect(notices[3]).toBe(
			'5 deletions postponed until "/home/user/big" is saved or deleted: "/a", "/b", "/c", (+2 more). Until then, other hosts still see these files, and restarting Bound restores them.',
		);
		(seen[0]?.onAbandonedDeletions as (paths: string[]) => void)(["/a"]);
		expect(notices[4]).toBe('Not deleted, because a newer version was saved: "/a"');
		const credit = seen[0]?.onStoredForOwner as (path: string, owner: string) => void;
		credit("/home/user/agent.txt", "thread-a");
		credit("/home/user/shell.txt", "terminal:other");
		const tracked = (path: string) =>
			findMemoryValueByKey(db, `_internal.file_thread.${path}`)?.value;
		expect(tracked("/home/user/agent.txt")).toBe("thread-a");
		expect(tracked("/home/user/shell.txt")).toBeUndefined();
		expect(notices).toHaveLength(5);
		// Creating and deleting in one run leaves its snapshots equal, so nothing would be saved.
		onHeld?.({ paths: ["/a"], waitsFor: [], waitsForOthers: 0 });
		expect(notices[5]).toContain(
			"create a deleted file again in one run and delete it in a later run",
		);
		expect(await manager.close(info.id)).toBe(true);
		db.close();
	});

	test("passes the shared data disk to distro terminals and notes a terminal that booted without it (#828)", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const seen: Record<string, unknown>[] = [];
		const infos: string[] = [];
		const session = (dataDisk: unknown) => {
			let end!: (e: { kind: "closed"; exitCode: null }) => void;
			return {
				output: new ReadableStream(),
				write: async () => {},
				resize: () => {},
				close: async () => end({ kind: "closed", exitCode: null }),
				ended: new Promise((r) => {
					end = r;
				}),
				dataDisk,
			};
		};
		const make = (distro: string | null) =>
			createTerminalSessions({
				clusterFs: fs,
				db: new Database(":memory:"),
				siteId: "s",
				eventBus: new TypedEventEmitter(),
				logger: { info: (m) => infos.push(m), warn: () => {} },
				support: () => ({ supported: true }),
				sandboxExecutor: { activeDistro: distro ? { path: distro } : null } as never,
				dataDiskPath: "/data/sandbox/terminal.kwdata",
				createSession: (async (options: Record<string, unknown>) => {
					seen.push(options);
					return session(seen.length === 1 ? { path: "/data/sandbox/terminal.kwdata" } : null);
				}) as never,
			});
		const distroManager = make("/img/alpine");
		const a = await distroManager!.create({ cols: 80, rows: 24 });
		const b = await distroManager!.create({ cols: 80, rows: 24 });
		expect(seen[0]?.dataDisk).toEqual({ path: "/data/sandbox/terminal.kwdata" });
		expect(infos.filter((m) => m.includes("without the persistent data disk")).length).toBe(1);
		await distroManager!.close(a.id);
		await distroManager!.close(b.id);

		// The embedded base system never gets the disk.
		const baseManager = make(null);
		const c = await baseManager!.create({ cols: 80, rows: 24 });
		expect(seen[2]?.dataDisk).toBeUndefined();
		await baseManager!.close(c.id);
	});

	test("a terminal opened before bms_bash boots resolves the configured distro and takes the data disk (#1119)", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const seen: Record<string, unknown>[] = [];
		let resolves = 0;
		const manager = createTerminalSessions({
			clusterFs: fs,
			db: new Database(":memory:"),
			siteId: "s",
			eventBus: new TypedEventEmitter(),
			logger,
			support: () => ({ supported: true }),
			sandboxExecutor: {
				activeDistro: null,
				resolveDistro: async () => {
					resolves++;
					return { kind: "named", name: "debian", path: "/img/debian" };
				},
			},
			dataDiskPath: "/data/sandbox/terminal.kwdata",
			createSession: (async (options: Record<string, unknown>) => {
				seen.push(options);
				return fakeSession(options.dataDisk ?? null);
			}) as never,
		});
		const info = await manager!.create({ cols: 80, rows: 24 });
		expect(resolves).toBe(1);
		expect(seen[0]).toMatchObject({
			distroPath: "/img/debian",
			dataDisk: { path: "/data/sandbox/terminal.kwdata" },
		});
		const notices: string[] = [];
		manager!.attach(info.id, {
			onOutput: () => {},
			onNotice: (m) => notices.push(m),
			onExit: () => {},
		});
		expect(notices).toEqual([]);
		await manager!.close(info.id);
	});

	test("a configured distro that cannot be resolved boots the base system with a notice (#1119)", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const seen: Record<string, unknown>[] = [];
		const manager = createTerminalSessions({
			clusterFs: fs,
			db: new Database(":memory:"),
			siteId: "s",
			eventBus: new TypedEventEmitter(),
			logger,
			support: () => ({ supported: true }),
			sandboxExecutor: {
				activeDistro: null,
				resolveDistro: async () => {
					throw new Error("cannot read image /img/missing");
				},
			},
			dataDiskPath: "/data/sandbox/terminal.kwdata",
			createSession: (async (options: Record<string, unknown>) => {
				seen.push(options);
				return fakeSession(null);
			}) as never,
		});
		const info = await manager!.create({ cols: 80, rows: 24 });
		expect(seen[0]?.distroPath).toBeUndefined();
		expect(seen[0]?.dataDisk).toBeUndefined();
		const attachment = manager!.attach(info.id, {
			onOutput: () => {},
			onNotice: () => {},
			onExit: () => {},
		});
		expect(attachment?.notice).toContain("cannot read image /img/missing");
		await manager!.close(info.id);
	});

	test("a terminal that cannot take the data disk warns in the tab that installs are lost on close (#1119)", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		let opened = 0;
		const manager = createTerminalSessions({
			clusterFs: fs,
			db: new Database(":memory:"),
			siteId: "s",
			eventBus: new TypedEventEmitter(),
			logger,
			support: () => ({ supported: true }),
			sandboxExecutor: { activeDistro: { path: "/img/alpine" } } as never,
			dataDiskPath: "/data/sandbox/terminal.kwdata",
			createSession: (async () => {
				opened++;
				return fakeSession(opened === 1 ? { path: "/data/sandbox/terminal.kwdata" } : null);
			}) as never,
		});
		const listen = (id: string) => {
			const notices: string[] = [];
			const attachment = manager!.attach(id, {
				onOutput: () => {},
				onNotice: (m) => notices.push(m),
				onExit: () => {},
			});
			return [attachment?.notice, ...notices].filter((n) => n !== undefined);
		};
		const holder = await manager!.create({ cols: 80, rows: 24 });
		const other = await manager!.create({ cols: 80, rows: 24 });
		expect(listen(holder.id)).toEqual([]);
		expect(listen(other.id)).toEqual([TERMINAL_EPHEMERAL_ROOT_NOTICE]);
		await manager!.close(holder.id);
		await manager!.close(other.id);
	});
});

function fakeSession(dataDisk: unknown) {
	let end!: (e: { kind: "closed"; exitCode: null }) => void;
	return {
		output: new ReadableStream(),
		write: async () => {},
		resize: () => {},
		close: async () => end({ kind: "closed", exitCode: null }),
		ended: new Promise((r) => {
			end = r;
		}),
		dataDisk,
	};
}
