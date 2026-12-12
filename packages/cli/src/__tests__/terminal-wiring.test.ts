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
});
