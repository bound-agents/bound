import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { applySchema, findFileByPathActive, insertRow } from "@bound/core";
import {
	createClusterFs,
	hydrateWorkspace,
	type IFileSystem,
	persistWorkspaceChanges,
	snapshotWorkspace,
} from "@bound/sandbox";
import { type ChangeLogEntry, TypedEventEmitter } from "@bound/shared";
import { encodeFrame, WsMessageType } from "@bound/sync";
import { replayEvents } from "../../../../../sync/src/reducers";
import { createRefusalCaptureService, REFUSAL_CAPTURE_ROOT } from "../refusal-captures";

const dbs: Database[] = [];
const services: ReturnType<typeof createRefusalCaptureService>[] = [];
afterEach(async () => {
	for (const service of services.splice(0)) await service.stop();
	for (const db of dbs.splice(0)) db.close();
});
function database() {
	const db = new Database(":memory:");
	applySchema(db);
	dbs.push(db);
	return db;
}
function service(db: Database, fs?: IFileSystem) {
	const result = createRefusalCaptureService({
		db,
		fs,
		siteId: "site",
		config: { enabled: true, retention_ms: 1e12, max_files: 50 },
		schedule: () => () => {},
	});
	services.push(result);
	return result;
}
const meta = {
	attempt_id: "test",
	provider: "p",
	model: "m",
	backend_id: "b",
	route_id: null,
	reason: "refusal",
};

for (const size of [32, 1024 * 1024 + 1]) {
	test(`capture of ${size} bytes does not enter an in-flight workspace diff or lose edits`, async () => {
		const db = database();
		const fs = createClusterFs({ hostName: "test", syncEnabled: false });
		const captures = service(db, fs);
		await captures.prune();
		const before = await snapshotWorkspace(fs);
		await fs.writeFile("/home/user/edited.txt", "keep me");
		await captures.recorder!.capture(new Uint8Array(size).fill(65), meta);
		const after = await snapshotWorkspace(fs);
		const result = await persistWorkspaceChanges(
			db,
			"site",
			before,
			after,
			new TypedEventEmitter(),
			undefined,
			fs,
		);
		expect(result.ok).toBe(true);
		expect(findFileByPathActive(db, "/home/user/edited.txt")?.content).toBe("keep me");
		expect([...after.keys()].filter((path) => path.startsWith(REFUSAL_CAPTURE_ROOT))).toEqual([]);
	});
}

test("VFS deletion is scrubbed on both databases, including peer-origin captures", async () => {
	const origin = database();
	const peer = database();
	const captures = service(origin);
	await captures.prune();
	const stem = await captures.recorder!.capture(new TextEncoder().encode("PRIVATE-BODY"), meta);
	const path = `${REFUSAL_CAPTURE_ROOT}/site/${stem}.body`;
	const changes = (db: Database) =>
		db
			.query("SELECT * FROM change_log WHERE table_name='files' ORDER BY hlc")
			.all() as ChangeLogEntry[];
	replayEvents(peer, changes(origin));
	const fs = createClusterFs({ hostName: "peer", syncEnabled: true });
	await hydrateWorkspace(fs, peer);
	const before = await snapshotWorkspace(fs);
	await fs.rm(path);
	await fs.rm(path.replace(".body", ".json"));
	const deletion = await persistWorkspaceChanges(
		peer,
		"peer",
		before,
		await snapshotWorkspace(fs),
		new TypedEventEmitter(),
		undefined,
		fs,
	);
	expect(deletion.ok).toBe(true);
	const peerService = createRefusalCaptureService({
		db: peer,
		siteId: "peer",
		fs,
		schedule: () => () => {},
	});
	services.push(peerService);
	await peerService.prune();
	expect(peer.query("SELECT content, size_bytes, deleted FROM files").all()).toEqual([
		{ content: null, size_bytes: 0, deleted: 1 },
		{ content: null, size_bytes: 0, deleted: 1 },
	]);
	replayEvents(origin, changes(peer));
	expect(origin.query("SELECT content, size_bytes, deleted FROM files").all()).toEqual([
		{ content: null, size_bytes: 0, deleted: 1 },
		{ content: null, size_bytes: 0, deleted: 1 },
	]);
	expect(JSON.stringify(changes(peer))).toContain("PRIVATE-BODY");
	expect(JSON.stringify(changes(origin))).toContain("PRIVATE-BODY");
});

test("operator deletion instructions do not promise a nonexistent file-browser action", async () => {
	const docs = await Bun.file(
		new URL("../../../../../docs/src/content/docs/reference/configuration.md", import.meta.url),
	).text();
	expect(docs.includes("Delete both files for a capture in the web UI's file browser")).toBe(false);
	expect(docs).toContain("bms_bash");
});

for (const fill of [0, 92, 255]) {
	test(`maximum body round-trips without truncation and its encoded frame stays below 8 MiB (byte ${fill})`, async () => {
		const db = database();
		const captures = service(db);
		const body = new Uint8Array(1024 * 1024).fill(fill);
		const stem = await captures.recorder!.capture(body, meta);
		expect(stem).toBeString();
		const fs = createClusterFs({ hostName: "test", syncEnabled: false });
		await hydrateWorkspace(fs, db);
		expect(
			Buffer.from(await fs.readFileBuffer(`${REFUSAL_CAPTURE_ROOT}/site/${stem}.body`)).equals(
				Buffer.from(body),
			),
		).toBe(true);
		const entries = (
			db.query("SELECT * FROM change_log WHERE table_name='files'").all() as ChangeLogEntry[]
		).map((entry) => ({ ...entry, row_data: JSON.parse(entry.row_data) }));
		const frame = encodeFrame(
			WsMessageType.CHANGELOG_PUSH,
			{ entries },
			new Uint8Array(32).fill(1),
		);
		expect(frame.byteLength).toBeLessThan(8 * 1024 * 1024);
	});
}

test("oversized metadata skips the pair and never leaks metadata into warnings", async () => {
	const db = database();
	const warnings: unknown[] = [];
	const captures = createRefusalCaptureService({
		db,
		siteId: "site",
		config: { enabled: true, retention_ms: 1000, max_files: 2 },
		schedule: () => () => {},
		logger: {
			warn: (...args) => {
				warnings.push(args);
			},
		},
	});
	services.push(captures);
	await captures.prune();
	await captures.recorder!.capture(new Uint8Array([1]), {
		...meta,
		model: "PRIVATE-METADATA".repeat(10_000),
	});
	expect(db.query("SELECT COUNT(*) AS n FROM files").get()).toEqual({ n: 0 });
	expect(warnings).toHaveLength(1);
	expect(JSON.stringify(warnings)).not.toContain("PRIVATE-METADATA");
});

test("retention deletion supersedes the stored version on a second database", async () => {
	const origin = database();
	const peer = database();
	const path = `${REFUSAL_CAPTURE_ROOT}/site/0000000000001-old.body`;
	insertRow(
		origin,
		"files",
		{
			id: "opaque-id",
			path,
			content: "PRIVATE",
			size_bytes: 7,
			is_binary: 0,
			deleted: 0,
			created_at: new Date(1).toISOString(),
			modified_at: "2099-01-01T00:00:00.000Z",
			created_by: null,
			host_origin: "site",
		},
		"site",
	);
	const changes = () =>
		origin
			.query("SELECT * FROM change_log WHERE table_name='files' ORDER BY hlc")
			.all() as ChangeLogEntry[];
	replayEvents(peer, changes());
	const captures = service(origin);
	await captures.prune();
	replayEvents(peer, changes());
	expect(peer.query("SELECT content, deleted FROM files WHERE id='opaque-id'").get()).toEqual({
		content: null,
		deleted: 1,
	});
});
