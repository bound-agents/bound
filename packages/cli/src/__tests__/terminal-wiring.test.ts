import Database from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createClusterFs } from "@bound/sandbox";
import { TypedEventEmitter } from "@bound/shared";
import { createTerminalSessions } from "../commands/start/terminal";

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
		const eventBus = new TypedEventEmitter();
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const seen: Record<string, unknown>[] = [];
		const infos: unknown[] = [];
		const manager = createTerminalSessions({
			clusterFs: fs,
			db,
			siteId: "site-1",
			eventBus,
			logger: { info: (_m, ctx) => infos.push(ctx), warn: () => {} },
			support: () => ({ supported: true }),
			sandboxExecutor: { activeDistro: { path: "/img/alpine" } } as never,
			createSession: (async (options: Record<string, unknown>) => {
				seen.push(options);
				(options.onConflict as (p: string[]) => void)(["/home/user/x"]);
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
		expect(manager).not.toBeNull();
		const info = await manager!.create({ cols: 90, rows: 30 });
		expect(seen[0]).toMatchObject({
			clusterFs: fs,
			persistence: { db, siteId: "site-1" },
			eventBus,
			cols: 90,
			rows: 30,
			distroPath: "/img/alpine",
		});
		expect(infos).toEqual([{ paths: ["/home/user/x"] }]);
		expect(await manager!.close(info.id)).toBe(true);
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
});
