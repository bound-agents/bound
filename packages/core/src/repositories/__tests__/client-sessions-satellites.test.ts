import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { insertRow, softDelete } from "../../change-log";
import { applySchema } from "../../schema";
import {
	listLiveSatelliteClientToolsForUser,
	listSatelliteSessionsForThreads,
	listSatelliteSessionsForUser,
	parseSatelliteMeta,
} from "../client-sessions";
import {
	advertiseWorkspaceSession,
	listRemoteWorkspaceSessionsForThreads,
	setThreadWorkspaceBinding,
} from "../workspace-bindings";

let db: Database;
const NOW = Date.parse("2026-12-12T10:00:00.000Z");

function seedHost(siteId: string, hostName: string, heartbeat: string): void {
	insertRow(
		db,
		"hosts",
		{
			site_id: siteId,
			host_name: hostName,
			online_at: heartbeat,
			modified_at: heartbeat,
			deleted: 0,
			work_spool_capable: 1,
		} as never,
		siteId,
	);
}

function seedThread(id: string, userId: string): void {
	const at = new Date(NOW).toISOString();
	insertRow(
		db,
		"threads",
		{
			id,
			user_id: userId,
			interface: "web",
			host_origin: "site-a",
			created_at: at,
			last_message_at: at,
			modified_at: at,
			deleted: 0,
		} as never,
		"site-a",
	);
}

function seedSession(
	id: string,
	threadId: string,
	siteId: string,
	satelliteRef: string | null,
	meta: string | null = null,
	clientTools: string | null = "[]",
): void {
	const at = new Date(NOW).toISOString();
	insertRow(
		db,
		"client_sessions",
		{
			id,
			connection_id: `${id}-conn`,
			thread_id: threadId,
			site_id: siteId,
			client_tools: clientTools,
			satellite_ref: satelliteRef,
			satellite_meta: meta,
			created_at: at,
			modified_at: at,
			deleted: 0,
		},
		siteId,
	);
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	seedHost("site-a", "laptop", new Date(NOW - 1000).toISOString());
	seedHost("site-b", "MSI", new Date(NOW - 60 * 60 * 1000).toISOString());
});

describe("listSatelliteSessionsForThreads (#547)", () => {
	it("lists every satellite on the thread with its ref, host, meta, and liveness", () => {
		seedSession(
			"s1",
			"t",
			"site-a",
			"bound@laptop",
			JSON.stringify({ cwd: "/r", shell: "boundless_bash" }),
		);
		seedSession("s2", "t", "site-b", "bound@MSI", JSON.stringify({ os: "win32" }));
		seedSession("legacy", "t", "site-a", null);

		const sats = listSatelliteSessionsForThreads(db, ["t"], 5 * 60 * 1000, NOW);
		expect(sats.map((s) => [s.ref, s.hostName, s.live])).toEqual([
			["bound@laptop", "laptop", true],
			["bound@MSI", "MSI", false],
		]);
		// A pre-#806 client sent its tool name; the descriptor normalizes it to the shell kind.
		expect(sats[0]?.meta).toEqual({ cwd: "/r", shell: "posix" });
		expect(sats[1]?.meta).toEqual({ os: "win32" });
	});

	it("drops soft-deleted sessions and other threads", () => {
		seedSession("s1", "t", "site-a", "bound@laptop");
		seedSession("s2", "other", "site-a", "x@laptop");
		softDelete(db, "client_sessions", "s1", "site-a");
		expect(listSatelliteSessionsForThreads(db, ["t"], 5 * 60 * 1000, NOW)).toEqual([]);
		expect(listSatelliteSessionsForThreads(db, [], 5 * 60 * 1000, NOW)).toEqual([]);
	});

	it("tolerates malformed satellite_meta", () => {
		expect(parseSatelliteMeta("not json")).toEqual({});
		expect(parseSatelliteMeta(JSON.stringify({ cwd: 3, os: "linux" }))).toEqual({ os: "linux" });
		expect(parseSatelliteMeta(null)).toEqual({});
		expect(parseSatelliteMeta(JSON.stringify({ shell: "powershell" }))).toEqual({
			shell: "powershell",
		});
		expect(parseSatelliteMeta(JSON.stringify({ shell: "boundless_cmd" }))).toEqual({
			shell: "cmd",
		});
		expect(parseSatelliteMeta(JSON.stringify({ shell: "fish-tool" }))).toEqual({});
	});

	it("adds the satellite_ref / satellite_meta columns to a legacy table", () => {
		const legacy = new Database(":memory:");
		legacy.run(`CREATE TABLE client_sessions (
			id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, thread_id TEXT NOT NULL,
			site_id TEXT NOT NULL, client_tools TEXT, created_at TEXT NOT NULL,
			deleted INTEGER NOT NULL DEFAULT 0, modified_at TEXT NOT NULL) STRICT`);
		applySchema(legacy);
		const cols = legacy.query("PRAGMA table_info(client_sessions)").all() as Array<{
			name: string;
		}>;
		expect(cols.map((c) => c.name)).toEqual(
			expect.arrayContaining(["satellite_ref", "satellite_meta"]),
		);
		legacy.close();
	});
});

describe("satellites reached through the thread's user (#805)", () => {
	const STALE_MS = 5 * 60 * 1000;

	beforeEach(() => {
		seedThread("mine", "u");
		seedThread("theirs", "other");
		seedSession("s1", "mine", "site-a", "bound@laptop", null, "laptop-tools");
		seedSession("s2", "mine", "site-b", "bound@MSI", null, "msi-tools");
		seedSession("no-ref", "mine", "site-a", null, null, "untagged");
		seedSession("no-tools", "mine", "site-a", "empty@laptop", null, null);
		seedSession("foreign", "theirs", "site-a", "secret@laptop", null, "foreign-tools");
	});

	it("offers only the user's live satellite tools, counting this host as live", () => {
		const tools = (site: string) =>
			listLiveSatelliteClientToolsForUser(db, "u", site, STALE_MS, NOW);
		expect(tools("site-a")).toEqual(["laptop-tools"]);
		expect(tools("site-b")).toEqual(["msi-tools", "laptop-tools"]);
		softDelete(db, "threads", "mine", "site-a");
		expect(tools("site-b")).toEqual([]);
	});

	it("never lists another user's satellites in the roster", () => {
		const refs = (userId: string) =>
			listSatelliteSessionsForUser(db, userId, STALE_MS, NOW)
				.map((s) => s.ref)
				.sort();
		expect(refs("u")).toEqual(["bound@MSI", "bound@laptop", "empty@laptop"]);
		expect(refs("other")).toEqual(["secret@laptop"]);
		expect(refs("nobody")).toEqual([]);
	});
});

describe("workspace advertisement satellite meta (#547)", () => {
	it("round-trips meta through the synced advertisement", () => {
		const at = new Date(NOW).toISOString();
		insertRow(
			db,
			"threads",
			{
				id: "t",
				user_id: "u",
				interface: "scheduler",
				host_origin: "site-a",
				created_at: at,
				last_message_at: at,
				modified_at: at,
				deleted: 0,
			} as never,
			"site-a",
		);
		setThreadWorkspaceBinding(db, "t", "bound", "site-a");
		seedHost("site-c", "box", new Date().toISOString());
		advertiseWorkspaceSession(db, {
			siteId: "site-c",
			connectionId: "c",
			name: "bound",
			hostName: "box",
			clientTools: "[]",
			meta: { cwd: "/srv/bound", shell: "posix" },
			userId: "u",
		});
		const [ad] = listRemoteWorkspaceSessionsForThreads(db, ["t"], "site-a");
		expect(ad?.meta).toEqual({ cwd: "/srv/bound", shell: "posix" });
		expect(ad).toMatchObject({ connectionId: "c", userId: "u" });
	});
});
