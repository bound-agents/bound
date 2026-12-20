import { expect, it } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchAwaitableClientTool, RelayProcessor } from "@bound/agent";
import { applyMetricsSchema, applySchema, setDurableWorkEventBus } from "@bound/core";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import type { ServerWebSocket } from "bun";
import { Hono } from "hono";
import { createCopyTool } from "../../../../less/src/tools/copy";
import { createWsTestCluster } from "../../../../sync/src/__tests__/test-harness";
import { createSandboxRoutes } from "../routes/sandbox";
import { createWebSocketHandler } from "../websocket";

it("copies between spoke satellites through the hub, preserving guards and reclaiming both stages", async () => {
	const cluster = await createWsTestCluster({
		spokeCount: 2,
		basePort: 0,
		testRunId: randomUUID(),
		initializeDb(db) {
			applySchema(db);
			applyMetricsSchema(db);
		},
	});
	const [source, target] = cluster.spokes;
	const threadId = randomUUID();
	const paths = ["source", "target"].map((name) =>
		mkdtempSync(join(tmpdir(), `bound-copy-${name}-`)),
	);
	const cleanups: (() => void)[] = [];
	const stageIds = new Set<string>();
	const logger = { debug() {}, info() {}, warn: console.warn, error: console.error };
	try {
		const stations = cluster.spokes.map((node, index) => {
			const now = new Date().toISOString();
			node.db.run(
				"INSERT INTO users (id, display_name, first_seen_at, modified_at) VALUES ('u', 'U', ?, ?)",
				[now, now],
			);
			node.db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at) VALUES (?, 'u', 'boundless', ?, ?, ?, ?)",
				[threadId, source.siteId, now, now, now],
			);
			const { host_name: host } = node.db
				.query("SELECT host_name FROM hosts WHERE site_id = ?")
				.get(node.siteId) as { host_name: string };
			const name = index === 0 ? "source" : "target";
			const processor = new RelayProcessor(
				node.db,
				node.siteId,
				new Map(),
				null,
				logger as never,
				node.eventBus,
			);
			const handler = createWebSocketHandler({
				eventBus: node.eventBus,
				db: node.db,
				siteId: node.siteId,
				defaultUserId: "u",
			});
			processor.setWsRegistry(handler.registry);
			const handle = processor.start(10);
			const app = new Hono().route(
				"/api/sandbox",
				createSandboxRoutes(null, processor.satelliteTransfers),
			);
			const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
			cleanups.push(() => {
				handle.stop();
				handler.cleanup();
				server.stop(true);
			});
			const copy = createCopyTool({ hostname: host, boundUrl: server.url.origin });
			const pending: Promise<void>[] = [];
			const ws = {
				readyState: 1,
				send(raw: string) {
					const frame = JSON.parse(raw);
					if (frame.type !== "tool:call") return;
					for (const path of [frame.arguments.source_path, frame.arguments.target_path]) {
						if (typeof path === "string" && path.startsWith("transfer:"))
							stageIds.add(path.slice(9));
					}
					pending.push(
						copy(frame.arguments, new AbortController().signal, paths[index]).then((result) => {
							handler.message(
								sws,
								JSON.stringify({
									type: "tool:result",
									thread_id: threadId,
									call_id: frame.call_id,
									content: result.content,
									is_error: result.isError,
								}),
							);
						}),
					);
				},
			};
			const sws = ws as unknown as ServerWebSocket<unknown>;
			handler.open(sws);
			handler.message(sws, JSON.stringify({ type: "thread:subscribe", thread_id: threadId }));
			handler.message(
				sws,
				JSON.stringify({
					type: "session:configure",
					tools: [
						{
							type: "function",
							function: {
								name: "boundless_copy",
								description: "copy",
								parameters: { type: "object" },
							},
						},
					],
					satellite: { name, cwd: paths[index], os: process.platform },
				}),
			);
			return { ref: `${name}@${host}`, app, pending };
		});
		// Seed the producer's remote roster snapshot; the real transport carries the copy RPCs.
		const remote = target.db
			.query(
				"SELECT id, connection_id, thread_id, site_id, satellite_ref, created_at, modified_at FROM client_sessions WHERE satellite_ref = ? AND deleted = 0",
			)
			.get(stations[1].ref) as Record<string, string>;
		source.db.run(
			"INSERT OR IGNORE INTO client_sessions (id, connection_id, thread_id, site_id, satellite_ref, created_at, modified_at) VALUES ($id, $connection_id, $thread_id, $site_id, $satellite_ref, $created_at, $modified_at)",
			Object.fromEntries(Object.entries(remote).map(([k, v]) => [`$${k}`, v])),
		);
		const data = randomBytes(8 * 1024 * 1024);
		writeFileSync(join(paths[0], "input.bin"), data);
		const copyTo = (targetPath: string) =>
			dispatchAwaitableClientTool({
				db: source.db,
				eventBus: source.eventBus,
				siteId: source.siteId,
				topologyRole: "spoke",
				threadId,
				toolName: "boundless_copy",
				args: {
					source: stations[0].ref,
					source_path: "input.bin",
					target: stations[1].ref,
					target_path: targetPath,
				},
				timeoutMs: 10_000,
			});
		const result = await copyTo("nested/output.bin");
		// Bun 1.4.5's toMatchObject writes asymmetric matchers back into the received
		// object, so read the content before matching against it.
		const content = result?.content;
		expect(typeof content).toBe("string");
		expect(content).toContain("via the cluster relay");
		expect(content).not.toContain(data.subarray(0, 32).toString("base64"));
		expect(result?.isError).toBe(false);
		expect(readFileSync(join(paths[1], "nested/output.bin")).equals(data)).toBe(true);
		writeFileSync(join(paths[0], "input.bin"), Buffer.alloc(0));
		expect(await copyTo("empty.bin")).toMatchObject({ isError: false });
		expect(readFileSync(join(paths[1], "empty.bin"))).toHaveLength(0);
		writeFileSync(join(paths[0], "input.bin"), Buffer.alloc(data.length + 1));
		expect(await copyTo("oversize.bin")).toMatchObject({
			isError: true,
			content: expect.stringContaining("8 MiB file limit"),
		});
		expect(existsSync(join(paths[1], "oversize.bin"))).toBe(false);
		writeFileSync(join(paths[0], "input.bin"), Buffer.from([0, 255]));
		const denied = await copyTo("bound.db");
		expect(denied).toMatchObject({
			isError: true,
			content: expect.stringContaining("system database"),
		});
		expect(existsSync(join(paths[1], "bound.db"))).toBe(false);
		for (const station of stations) await Promise.all(station.pending);
		expect(stageIds.size).toBe(4);
		for (const id of stageIds)
			for (const { app } of stations) {
				const path = `/api/sandbox/transfer/${id}`;
				expect((await app.request(path)).status).toBe(404);
				expect((await app.request(path, { method: "PUT", body: "not reserved" })).status).toBe(404);
			}
		expect(target.db.query("SELECT count(*) AS n FROM files").get()).toEqual({ n: 0 });
	} finally {
		for (const cleanup of cleanups.reverse()) cleanup();
		await cluster.cleanup();
		setDurableWorkEventBus(null);
		await Promise.all(paths.map(cleanupTmpDir));
	}
}, 35_000);
