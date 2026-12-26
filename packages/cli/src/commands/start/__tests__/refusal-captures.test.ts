import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
	applySchema,
	findFileByPathActive,
	insertRow,
	listFileIdPathSizeByPrefixActive,
} from "@bound/core";
import { createClusterFs, hydrateWorkspace } from "@bound/sandbox";
import { TypedEventEmitter } from "@bound/shared";
import { createRefusalCaptureService, REFUSAL_CAPTURE_ROOT } from "../refusal-captures";

const databases: Database[] = [];
afterEach(() => {
	for (const db of databases.splice(0)) db.close();
});
function database() {
	const db = new Database(":memory:");
	applySchema(db);
	databases.push(db);
	return db;
}
const meta = {
	attempt_id: "a",
	provider: "p",
	model: "m",
	backend_id: "b",
	route_id: null,
	reason: "refusal",
};

test("captures are normal durable VFS files with exact bytes, metadata separate and no local copy", async () => {
	const db = database();
	const fs = createClusterFs({ hostName: "test", syncEnabled: false });
	const service = createRefusalCaptureService({
		db,
		siteId: "site",
		fs,
		clock: () => 1000,
		config: { enabled: true, retention_ms: 100, max_files: 2 },
		schedule: () => () => {},
	});
	const bytes = new Uint8Array([0, 255, 128, 65]);
	const stem = await service.recorder!.capture(bytes, meta);
	const path = `${REFUSAL_CAPTURE_ROOT}/site/${stem}.body`;
	expect(findFileByPathActive(db, path)?.size_bytes).toBe(4);
	expect(await fs.exists(path)).toBe(false);
	await hydrateWorkspace(fs, db);
	expect(new Uint8Array(await fs.readFileBuffer(path))).toEqual(bytes);
	const fresh = createClusterFs({ hostName: "other", syncEnabled: true });
	await hydrateWorkspace(fresh, db);
	expect(new Uint8Array(await fresh.readFileBuffer(path))).toEqual(bytes);
	expect(JSON.parse(await fresh.readFile(path.replace(".body", ".json")))).toMatchObject({
		attempt_id: "a",
		provider: "p",
		body_bytes: 4,
	});
	expect(db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
	expect(db.query("SELECT COUNT(*) AS n FROM change_log WHERE table_name='files'").get()).toEqual({
		n: 2,
	});
	await service.stop();
});

test("disabled service still schedules retention and removes old captures from DB and live VFS", async () => {
	const db = database();
	const fs = createClusterFs({ hostName: "test", syncEnabled: false });
	let now = 1000;
	const enabled = createRefusalCaptureService({
		db,
		siteId: "site",
		fs,
		clock: () => now,
		config: { enabled: true, retention_ms: 100, max_files: 2 },
		schedule: () => () => {},
	});
	const stem = await enabled.recorder!.capture(new TextEncoder().encode("secret"), meta);
	const peerFs = createClusterFs({ hostName: "peer", syncEnabled: true });
	await hydrateWorkspace(peerFs, db);
	await enabled.stop();
	let tick: (() => Promise<void>) | undefined;
	let stopped = false;
	const disabled = createRefusalCaptureService({
		db,
		siteId: "site",
		fs,
		clock: () => now,
		config: { enabled: false, retention_ms: 100, max_files: 2 },
		schedule: (callback) => {
			tick = callback;
			return () => {
				stopped = true;
			};
		},
	});
	expect(disabled.recorder).toBeUndefined();
	expect(tick).toBeFunction();
	now += 101;
	await tick!();
	expect(listFileIdPathSizeByPrefixActive(db, `${REFUSAL_CAPTURE_ROOT}/%`)).toEqual([]);
	expect(await fs.exists(`${REFUSAL_CAPTURE_ROOT}/site/${stem}.body`)).toBe(false);
	expect(db.query("SELECT content, deleted FROM files").all()).toEqual([
		{ content: null, deleted: 1 },
		{ content: null, deleted: 1 },
	]);
	await disabled.stop();
	expect(stopped).toBe(true);
	const peer = createRefusalCaptureService({
		db,
		siteId: "peer",
		fs: peerFs,
		schedule: () => () => {},
	});
	await peer.prune();
	expect(await peerFs.exists(`${REFUSAL_CAPTURE_ROOT}/site/${stem}.body`)).toBe(false);
	await peer.stop();
});

test("pair publication rolls back if metadata insertion fails", async () => {
	const db = database();
	db.exec(
		"CREATE TRIGGER fail_capture_metadata BEFORE INSERT ON files WHEN NEW.path LIKE '%.json' BEGIN SELECT RAISE(ABORT, 'metadata failure'); END",
	);
	const service = createRefusalCaptureService({
		db,
		siteId: "site",
		config: { enabled: true, retention_ms: 100, max_files: 2 },
		schedule: () => () => {},
	});
	let error: unknown;
	try {
		await service.recorder!.capture(new Uint8Array([1]), meta);
	} catch (caught) {
		error = caught;
	}
	expect(error).toBeInstanceOf(Error);
	expect(listFileIdPathSizeByPrefixActive(db, `${REFUSAL_CAPTURE_ROOT}/%`)).toEqual([]);
	await service.stop();
});

test("file notifications contain only paths and are emitted after pair commit", async () => {
	const db = database();
	const eventBus = new TypedEventEmitter();
	const events: unknown[] = [];
	eventBus.on("file:changed", (event) => {
		expect(db.inTransaction).toBe(false);
		if (event.operation === "created")
			expect(listFileIdPathSizeByPrefixActive(db, `${REFUSAL_CAPTURE_ROOT}/%`)).toHaveLength(2);
		events.push(event);
	});
	let now = 1000;
	const service = createRefusalCaptureService({
		db,
		siteId: "site",
		eventBus,
		clock: () => now,
		config: { enabled: true, retention_ms: 100, max_files: 2 },
		schedule: () => () => {},
	});
	await service.recorder!.capture(new TextEncoder().encode("PRIVATE-BODY"), meta);
	expect(events).toHaveLength(2);
	expect(JSON.stringify(events)).not.toContain("PRIVATE-BODY");
	now += 101;
	await service.prune();
	expect(events).toHaveLength(4);
	await service.stop();
});

test("removing the config block disables capture but keeps default-age retention", async () => {
	const db = database();
	let now = 1000;
	const enabled = createRefusalCaptureService({
		db,
		siteId: "site",
		clock: () => now,
		config: { enabled: true, retention_ms: 1e12, max_files: 2 },
		schedule: () => () => {},
	});
	await enabled.recorder!.capture(new Uint8Array([1]), meta);
	await enabled.stop();
	now += 8 * 24 * 60 * 60 * 1000;
	const service = createRefusalCaptureService({
		db,
		siteId: "site",
		clock: () => now,
		schedule: () => () => {},
	});
	expect(service.recorder).toBeUndefined();
	await service.prune();
	expect(listFileIdPathSizeByPrefixActive(db, `${REFUSAL_CAPTURE_ROOT}/%`)).toEqual([]);
	await service.stop();
});

test("files under a differently cased directory do not count toward retention", async () => {
	const db = database();
	const lookalikes = [
		`${REFUSAL_CAPTURE_ROOT}/SITE/0000000001000-z.body`,
		"/home/user/.Refusal-Captures/site/0000000001000-y.body",
	];
	for (const path of lookalikes) {
		insertRow(
			db,
			"files",
			{
				id: path,
				path,
				content: "not this host's capture",
				is_binary: 0,
				size_bytes: 23,
				created_at: new Date(1000).toISOString(),
				modified_at: new Date(1000).toISOString(),
			},
			"site",
		);
	}
	const service = createRefusalCaptureService({
		db,
		siteId: "site",
		clock: () => 1000,
		config: { enabled: true, retention_ms: 100, max_files: 1 },
		schedule: () => () => {},
	});
	const stem = await service.recorder!.capture(new Uint8Array([65]), meta);
	const kept = listFileIdPathSizeByPrefixActive(db, "/home/user/%").map((file) => file.path);
	expect(kept.sort()).toEqual(
		[
			...lookalikes,
			`${REFUSAL_CAPTURE_ROOT}/site/${stem}.body`,
			`${REFUSAL_CAPTURE_ROOT}/site/${stem}.json`,
		].sort(),
	);
	await service.stop();
});

test("retention reconciliation removes only known tombstones, not captures without a row", async () => {
	const db = database();
	const source = database();
	const fs = createClusterFs({ hostName: "test", syncEnabled: false });
	const path = `${REFUSAL_CAPTURE_ROOT}/site/0000000001000-user.body`;
	insertRow(
		source,
		"files",
		{
			id: path,
			path,
			content: "no row in this database",
			is_binary: 0,
			size_bytes: 23,
			created_at: new Date(1000).toISOString(),
			modified_at: new Date(1000).toISOString(),
		},
		"site",
	);
	await hydrateWorkspace(fs, source);
	const service = createRefusalCaptureService({ db, siteId: "site", fs, schedule: () => () => {} });
	await service.prune();
	expect(await fs.exists(path)).toBe(true);
	await service.stop();
});
