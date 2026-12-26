import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { createBuiltInTools } from "@bound/agent";
import {
	type AppContext,
	applySchema,
	findFileByPathActive,
	insertRow,
	softDelete,
} from "@bound/core";
import { ModelRouter } from "@bound/llm";
import { createClusterFs, hydrateWorkspace, REFUSAL_CAPTURE_ROOT } from "@bound/sandbox";
import { TypedEventEmitter } from "@bound/shared";
import { createAgentLoopFactory } from "../agent-factory";

const dbs: Database[] = [];
afterEach(() => {
	for (const db of dbs.splice(0)) db.close();
});

type LoopSandbox = {
	capturePreSnapshot(): Promise<void>;
	persistFs(): Promise<{ changes: number }>;
};
function fixture() {
	const db = new Database(":memory:");
	applySchema(db);
	dbs.push(db);
	const ctx = {
		db,
		siteId: "site",
		hostName: "test",
		eventBus: new TypedEventEmitter(),
		optionalConfig: {},
		logger: { info() {}, debug() {}, warn() {}, error() {} },
	} as unknown as AppContext;
	const cluster = createClusterFs({ db, siteId: "site", hostName: "test", syncEnabled: false });
	const factory = createAgentLoopFactory(ctx, new ModelRouter(new Map(), ""), undefined, cluster);
	const a = (factory({ threadId: "loop-a", userId: "user" }) as unknown as { sandbox: LoopSandbox })
		.sandbox;
	const b = (factory({ threadId: "loop-b", userId: "user" }) as unknown as { sandbox: LoopSandbox })
		.sandbox;
	const put = (path: string, content: string) =>
		insertRow(
			db,
			"files",
			{
				id: path,
				path,
				content,
				size_bytes: Buffer.byteLength(content),
				is_binary: 0,
				created_at: "2000-01-01T00:00:00.000Z",
				modified_at: "2000-01-01T00:00:00.000Z",
			},
			"peer",
		);
	return { db, cluster, a, b, put };
}

test("factory loops: later hydration cannot overflow an earlier loop's save and advance past its edit", async () => {
	const { db, cluster, a, b, put } = fixture();
	await a.capturePreSnapshot();
	for (let i = 0; i < 51; i++)
		put(`${REFUSAL_CAPTURE_ROOT}/peer-${i}/0000000000001-a.body`, "x".repeat(1024 * 1024));
	await hydrateWorkspace(cluster.fs, db);
	await b.capturePreSnapshot();
	await cluster.fs.writeFile("/home/user/b.txt", "loop-b");
	await b.persistFs();
	await cluster.fs.writeFile("/home/user/a.txt", "loop-a");
	await a.persistFs();
	expect(findFileByPathActive(db, "/home/user/a.txt")?.content).toBe("loop-a");
	await a.persistFs();
	expect(findFileByPathActive(db, "/home/user/b.txt")?.content).toBe("loop-b");
}, 30_000);

test("file tools report that captures are read-only, and can still read them", async () => {
	const { db, cluster, put } = fixture();
	const path = `${REFUSAL_CAPTURE_ROOT}/peer/0000000000001-a.body`;
	put(path, "private");
	await hydrateWorkspace(cluster.fs, db);
	const tools = createBuiltInTools(cluster.fs);
	const read = String(await tools.get("bms_read")?.execute({ path }));
	expect(read).toContain("private");
	const anchor = /1:[0-9a-f]{4}/.exec(read)?.[0];
	for (const result of [
		await tools.get("bms_write")?.execute({ path, content: "x" }),
		await tools.get("bms_write")?.execute({ path: REFUSAL_CAPTURE_ROOT, content: "x" }),
		await tools
			.get("bms_edit")
			?.execute({ path, edits: [{ start: anchor, end: anchor, content: "x" }] }),
	]) {
		expect(String(result)).toContain("Error: EROFS: read-only file system");
	}
	expect(await cluster.fs.readFile(path)).toBe("private");
});

test("factory loops: a deletion whose run never saved is stored by the next run, even one that only reads", async () => {
	const { db, cluster, a, b, put } = fixture();
	const path = `${REFUSAL_CAPTURE_ROOT}/peer/0000000000001-a.body`;
	put(path, "private");
	await hydrateWorkspace(cluster.fs, db);
	await a.capturePreSnapshot();
	await cluster.fs.rm(path);
	// Run A ends here without saving.
	await b.capturePreSnapshot();
	expect(await cluster.fs.exists(path)).toBe(false);
	await b.persistFs();
	expect(findFileByPathActive(db, path)).toBeNull();
});

test("factory loops: an earlier baseline cannot recreate a peer-deleted hydrated capture", async () => {
	const { db, cluster, a, b, put } = fixture();
	await a.capturePreSnapshot();
	const path = `${REFUSAL_CAPTURE_ROOT}/peer/0000000000001-a.body`;
	put(path, "private");
	await hydrateWorkspace(cluster.fs, db);
	await b.capturePreSnapshot();
	softDelete(db, "files", path, "peer");
	await a.persistFs();
	await b.persistFs();
	expect(findFileByPathActive(db, path)).toBeNull();
});
