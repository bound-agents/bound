import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import {
	advertiseWorkspaceSession,
	applySchema,
	CLIENT_SESSION_HOST_STALE_MS,
	insertRow,
} from "@bound/core";
import { assembleContext, frozenClock } from "../context-assembly";
import { listThreadSatellites, resolveSatelliteSessionHost } from "../delegation";
import { clientToolTargetRef, routeClientToolCall } from "../satellite-routing";
import { renderLiveState } from "../summary-extraction";

const LOCAL = "site-local";
const REMOTE = "site-remote";
const STALE = "site-stale";
let db: Database;

function seedHost(siteId: string, hostName: string, ageMs: number): void {
	const at = new Date(Date.now() - ageMs).toISOString();
	insertRow(
		db,
		"hosts",
		{
			site_id: siteId,
			host_name: hostName,
			online_at: at,
			modified_at: at,
			deleted: 0,
			work_spool_capable: 1,
		} as never,
		siteId,
	);
}

function seedSatellite(
	threadId: string,
	siteId: string,
	ref: string,
	meta?: object,
	connectionId = `${ref}-conn`,
): void {
	const at = new Date().toISOString();
	insertRow(
		db,
		"client_sessions",
		{
			id: `${ref}::${threadId}`,
			connection_id: connectionId,
			thread_id: threadId,
			site_id: siteId,
			client_tools: "[]",
			satellite_ref: ref,
			satellite_meta: meta ? JSON.stringify(meta) : null,
			created_at: at,
			modified_at: at,
			deleted: 0,
		},
		siteId,
	);
}

/** A live thread owned by `userId`: the roster reaches its user's satellites (#805). */
function seedThread(id: string, userId: string): void {
	const at = new Date().toISOString();
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', ?, 0, ?, ?, ?, 0)",
		[id, userId, LOCAL, at, at, at],
	);
}

/** Mark every session of `ref` as advertising relay-staging support (#637). */
function advertiseCopyTransfer(ref: string): void {
	const rows = db
		.query("SELECT id, satellite_meta FROM client_sessions WHERE satellite_ref = ?")
		.all(ref) as Array<{ id: string; satellite_meta: string | null }>;
	for (const row of rows) {
		const meta = { ...JSON.parse(row.satellite_meta ?? "{}"), features: ["copy-transfer"] };
		db.run("UPDATE client_sessions SET satellite_meta = ? WHERE id = ?", [
			JSON.stringify(meta),
			row.id,
		]);
	}
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	for (const id of ["t", "u", "x"]) seedThread(id, "owner");
	seedThread("theirs", "someone-else");
	seedHost(LOCAL, "laptop", 0);
	seedHost(REMOTE, "MSI", 1000);
	seedHost(STALE, "old", 60 * 60 * 1000);
	seedSatellite("t", LOCAL, "bound@laptop", { cwd: "/src/bound", shell: "boundless_bash" });
	seedSatellite("t", REMOTE, "bound@MSI", { os: "win32", shell: "boundless_pwsh" });
	seedSatellite("t", STALE, "bound@old");
});

describe("resolveSatelliteSessionHost (#547)", () => {
	it("routes each ref to exactly its own host", () => {
		expect(resolveSatelliteSessionHost(db, ["t"], LOCAL, "bound@laptop")).toEqual({
			kind: "local",
			connectionId: "bound@laptop-conn",
		});
		const remote = resolveSatelliteSessionHost(db, ["t"], LOCAL, "bound@MSI");
		expect(remote.kind).toBe("remote");
		if (remote.kind === "remote") expect(remote.host.site_id).toBe(REMOTE);
	});

	it("reports an offline satellite instead of falling back", () => {
		const stale = resolveSatelliteSessionHost(db, ["t"], LOCAL, "bound@old");
		expect(stale.kind).toBe("missing");
		if (stale.kind === "missing") {
			expect(stale.error).toContain("satellite bound@old is offline");
			expect(stale.error).toContain("bound@MSI, bound@laptop");
		}
	});

	it("reports an unknown satellite with the live roster", () => {
		const unknown = resolveSatelliteSessionHost(db, ["t"], LOCAL, "ghost@laptop");
		expect(unknown).toEqual({
			kind: "missing",
			error: "unknown satellite ghost@laptop; live satellites: bound@MSI, bound@laptop",
		});
	});

	it("treats this host's own sessions as live whatever its synced heartbeat says", () => {
		seedSatellite("t", STALE, "other@old");
		expect(resolveSatelliteSessionHost(db, ["t"], STALE, "other@old")).toEqual({
			kind: "local",
			connectionId: "other@old-conn",
		});
	});
});

describe("resolveSatelliteSessionHost across threads (#673)", () => {
	it("finds a live satellite on a remote host bound only to another thread", () => {
		seedHost("site-win", "WIN", 500);
		seedSatellite("u", "site-win", "bound@WIN", { os: "win32" });
		const located = resolveSatelliteSessionHost(db, ["t"], LOCAL, "bound@WIN");
		expect(located.kind).toBe("remote");
		if (located.kind === "remote") expect(located.host.site_id).toBe("site-win");
		expect(route("boundless_read", { target: "bound@WIN" }).kind).toBe("remote");
	});

	it("names the connection of a local satellite bound to another thread", () => {
		seedSatellite("u", LOCAL, "side@laptop", undefined, "side-conn");
		expect(resolveSatelliteSessionHost(db, ["t"], LOCAL, "side@laptop")).toEqual({
			kind: "local",
			connectionId: "side-conn",
		});
	});

	it("prefers the session bound to the calling thread when one ref has several", () => {
		seedSatellite("u", LOCAL, "dup@laptop", { cwd: "/other" }, "other-conn");
		seedSatellite("t", LOCAL, "dup@laptop", { cwd: "/mine" }, "own-conn");
		// The thread's own binding wins, through its own live connection.
		expect(resolveSatelliteSessionHost(db, ["t"], LOCAL, "dup@laptop")).toEqual({
			kind: "local",
			connectionId: "own-conn",
		});
		const entry = listThreadSatellites(db, ["t"], LOCAL).find((s) => s.ref === "dup@laptop");
		expect(entry?.connectionId).toBe("own-conn");
		expect(entry?.meta.cwd).toBe("/mine");
		// From the other thread, its own binding wins.
		const other = listThreadSatellites(db, ["u"], LOCAL).find((s) => s.ref === "dup@laptop");
		expect(other?.connectionId).toBe("other-conn");
		expect(other?.meta.cwd).toBe("/other");
		// From a third thread bound to neither, the freshest live session is named.
		const third = resolveSatelliteSessionHost(db, ["x"], LOCAL, "dup@laptop");
		expect(third.kind).toBe("local");
		if (third.kind === "local") expect(["own-conn", "other-conn"]).toContain(third.connectionId);
	});

	it("reports offline vs unknown over the cluster-wide roster", () => {
		seedHost("site-win", "WIN", 500);
		seedSatellite("u", "site-win", "bound@WIN");
		seedSatellite("u", STALE, "gone@old");
		const offline = resolveSatelliteSessionHost(db, ["t"], LOCAL, "gone@old");
		expect(offline).toEqual({
			kind: "missing",
			error:
				"satellite gone@old is offline (its host has not heartbeated recently); live satellites: bound@MSI, bound@WIN, bound@laptop",
		});
		expect(resolveSatelliteSessionHost(db, ["t"], LOCAL, "ghost@WIN")).toEqual({
			kind: "missing",
			error: "unknown satellite ghost@WIN; live satellites: bound@MSI, bound@WIN, bound@laptop",
		});
	});

	it("includes a live headless workspace advertisement bound to no thread", () => {
		seedHost("site-win", "WIN", 500);
		advertiseWorkspaceSession(db, {
			siteId: "site-win",
			connectionId: "ws-conn",
			name: "boundless",
			hostName: "WIN",
			clientTools: "[]",
			meta: { cwd: "C:/src/bound" },
			userId: "owner",
		});
		const located = resolveSatelliteSessionHost(db, ["t"], LOCAL, "boundless@WIN");
		expect(located.kind).toBe("remote");
		const entry = listThreadSatellites(db, ["t"], LOCAL).find((s) => s.ref === "boundless@WIN");
		expect(entry?.meta.cwd).toBe("C:/src/bound");
	});
});

// #805: a target reaches only the satellites the calling thread's user runs.
describe("satellite roster stays within the thread's user (#805)", () => {
	it("never lists or routes to another user's satellite session", () => {
		seedHost("site-win", "WIN", 500);
		seedSatellite("theirs", "site-win", "private@WIN");
		const refs = listThreadSatellites(db, ["t"], LOCAL).map((s) => s.ref);
		expect(refs).not.toContain("private@WIN");
		expect(resolveSatelliteSessionHost(db, ["t"], LOCAL, "private@WIN")).toEqual({
			kind: "missing",
			error: "unknown satellite private@WIN; live satellites: bound@MSI, bound@laptop",
		});
		expect(route("boundless_read", { target: "private@WIN" }).kind).toBe("error");
		// Its own user still reaches it.
		expect(resolveSatelliteSessionHost(db, ["theirs"], LOCAL, "private@WIN").kind).toBe("remote");
		// A thread whose row has not replicated has no user, so no roster beyond
		// its own bindings.
		expect(listThreadSatellites(db, ["ghost"], LOCAL)).toEqual([]);
	});

	it("lists an unbound headless workspace only for the user it runs for", () => {
		seedHost("site-win", "WIN", 500);
		const advertise = (connectionId: string, name: string, userId?: string) =>
			advertiseWorkspaceSession(db, {
				siteId: "site-win",
				connectionId,
				name,
				hostName: "WIN",
				clientTools: "[]",
				...(userId ? { userId } : {}),
			});
		advertise("c1", "mine", "owner");
		advertise("c2", "other", "someone-else");
		advertise("c3", "anon");
		const refs = listThreadSatellites(db, ["t"], LOCAL).map((s) => s.ref);
		expect(refs).toContain("mine@WIN");
		expect(refs).not.toContain("other@WIN");
		expect(refs).not.toContain("anon@WIN");
	});
});

const route = (toolName: string, args: Record<string, unknown>) =>
	routeClientToolCall(db, { threadIds: ["t"], localSiteId: LOCAL, toolName, args });

describe("routeClientToolCall (#547)", () => {
	it("leaves non-satellite client tools on the legacy path", () => {
		expect(route("external_tool", {})).toEqual({ kind: "legacy" });
		expect(clientToolTargetRef("external_tool", { target: "bound@MSI" })).toBeUndefined();
	});

	it("routes by target and errors on a missing target", () => {
		expect(route("boundless_read", { target: "bound@laptop" })).toEqual({
			kind: "local",
			ref: "bound@laptop",
			connectionId: "bound@laptop-conn",
		});
		expect(route("boundless_bash", { target: "bound@MSI" }).kind).toBe("remote");
		const missing = route("boundless_bash", { command: "ls" });
		expect(missing.kind).toBe("error");
	});

	it("routes bms copies to their satellite end and stages same-host satellite ↔ satellite copies", () => {
		expect(route("boundless_copy", { source: "bms", target: "bound@MSI" })).toMatchObject({
			kind: "remote",
			ref: "bound@MSI",
		});
		seedSatellite("t", LOCAL, "other@laptop");
		expect(route("boundless_copy", { source: "bound@laptop", target: "other@laptop" })).toEqual({
			kind: "satellite-copy",
			source: "bound@laptop",
			target: "other@laptop",
		});
		// Both held by the same remote host: both hops reach that host's VFS.
		seedSatellite("t", REMOTE, "other@MSI");
		expect(route("boundless_copy", { source: "bound@MSI", target: "other@MSI" })).toEqual({
			kind: "satellite-copy",
			source: "bound@MSI",
			target: "other@MSI",
		});
		const deadEnd = route("boundless_copy", { source: "bound@laptop", target: "bound@old" });
		expect(deadEnd.kind).toBe("error");
	});

	it("pins cross-daemon copies to the two staging owners", () => {
		advertiseCopyTransfer("bound@laptop");
		advertiseCopyTransfer("bound@MSI");
		for (const [source, target, sourceSiteId, targetSiteId] of [
			["bound@laptop", "bound@MSI", LOCAL, REMOTE],
			["bound@MSI", "bound@laptop", REMOTE, LOCAL],
		]) {
			expect(route("boundless_copy", { source, target })).toEqual({
				kind: "satellite-copy",
				source,
				target,
				transfer: { sourceSiteId, targetSiteId },
			});
		}
	});

	// #637 live: the calling satellite's own boundless predated relay staging,
	// so its copy handler sent `transfer:<id>` to /api/sandbox/file and got
	// "Path must be absolute". The route must refuse before any hop and name it.
	it("refuses a cross-daemon copy when either satellite predates relay staging", () => {
		advertiseCopyTransfer("bound@MSI");
		for (const targetPath of [
			".copy-637/bun.lock",
			"C:\\Users\\user\\bound\\.copy-637\\bun.lock",
		]) {
			const refused = route("boundless_copy", {
				source: "bound@laptop",
				source_path: "bun.lock",
				target: "bound@MSI",
				target_path: targetPath,
			});
			expect(refused.kind).toBe("error");
			if (refused.kind === "error") {
				expect(refused.error).toContain("bound@laptop did not advertise relay staging");
				expect(refused.error).not.toContain("bound@MSI");
			}
		}
		// A satellite bound to another thread is judged by its own advertisement.
		seedSatellite("u", REMOTE, "tf@MSI", { os: "win32" });
		advertiseCopyTransfer("bound@laptop");
		const stale = route("boundless_copy", { source: "bound@laptop", target: "tf@MSI" });
		expect(stale).toMatchObject({ kind: "error" });
		if (stale.kind === "error") expect(stale.error).toContain("tf@MSI did not advertise");
		// Same-daemon staging needs no relay stage, so older satellites still copy.
		seedSatellite("t", LOCAL, "other@laptop");
		expect(route("boundless_copy", { source: "bound@laptop", target: "other@laptop" }).kind).toBe(
			"satellite-copy",
		);
	});
});

describe("satellite roster in Live State (#547)", () => {
	const render = (satellites: ReturnType<typeof listThreadSatellites>) =>
		renderLiveState({
			crossThreadEntries: [],
			taskEntries: [],
			fileEntries: [],
			advisories: [],
			synthesisBacklogCount: null,
			budgetPressure: false,
			nowMs: Date.now(),
			satellites: satellites.map((s) => ({
				ref: s.ref,
				hostName: s.hostName,
				live: s.live,
				...s.meta,
			})),
		}).lines;

	it("renders each satellite with cwd, OS, shell, and liveness", () => {
		const lines = render(listThreadSatellites(db, ["t"], LOCAL));
		expect(lines).toContain(
			'<session satellite="bound@laptop" host="laptop" cwd="/src/bound" shell="posix" live="true"/>',
		);
		expect(lines).toContain(
			'<session satellite="bound@MSI" host="MSI" os="win32" shell="powershell" live="true"/>',
		);
		expect(lines).toContain('<session satellite="bound@old" host="old" live="false"/>');
	});

	it("renders the roster in ref order, so it never depends on connect order", () => {
		const forward = listThreadSatellites(db, ["t"], LOCAL);
		expect(forward.map((s) => s.ref)).toEqual(["bound@MSI", "bound@laptop", "bound@old"]);
		expect(render([...forward].reverse())).not.toEqual(render(forward));
		expect(render(listThreadSatellites(db, ["t"], LOCAL))).toEqual(render(forward));
	});
});

describe("satellite roster under a frozen assembly clock (Invariant #24)", () => {
	// Years before the wall clock: a wall-clock liveness read would call this
	// heartbeat stale, so the roster would flip and the bytes would change.
	const NOW = Date.UTC(2020, 0, 1, 12, 0, 0);
	const HEARTBEAT = NOW - (CLIENT_SESSION_HOST_STALE_MS - 1000);

	function seedFrozen(): Database {
		const fdb = new Database(":memory:");
		applySchema(fdb);
		const iso = new Date(NOW - 60_000).toISOString();
		fdb.run(
			"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?)",
			["u", "User", null, iso, iso, 0],
		);
		fdb.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			["ft", "u", "web", "local", 0, "T", null, null, null, null, iso, iso, iso, 0],
		);
		fdb.run(
			"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			["m1", "ft", "user", "hello", null, null, iso, iso, "local", 0],
		);
		const beat = new Date(HEARTBEAT).toISOString();
		insertRow(
			fdb,
			"hosts",
			{
				site_id: REMOTE,
				host_name: "MSI",
				online_at: beat,
				modified_at: beat,
				deleted: 0,
				work_spool_capable: 1,
			} as never,
			REMOTE,
		);
		insertRow(
			fdb,
			"client_sessions",
			{
				id: "bound@MSI::ft",
				connection_id: "conn",
				thread_id: "ft",
				site_id: REMOTE,
				client_tools: "[]",
				satellite_ref: "bound@MSI",
				satellite_meta: JSON.stringify({ os: "win32" }),
				created_at: beat,
				modified_at: beat,
				deleted: 0,
			},
			REMOTE,
		);
		return fdb;
	}

	const prompt = (fdb: Database, atMs: number) => {
		const r = assembleContext({
			db: fdb,
			threadId: "ft",
			userId: "u",
			currentModel: "opus",
			hostName: "laptop",
			siteId: LOCAL,
			clock: frozenClock(atMs),
		});
		return `${r.systemPrompt}\n${JSON.stringify(r.messages)}`;
	};

	it("judges satellite liveness against the assembly clock, not the wall clock", () => {
		const fdb = seedFrozen();
		try {
			const a = prompt(fdb, NOW);
			expect(a).toContain(
				'satellite=\\"bound@MSI\\" host=\\"MSI\\" os=\\"win32\\" live=\\"true\\"',
			);
			expect(prompt(fdb, NOW)).toBe(a);
			// Past the cutoff on the frozen clock the same row reads offline.
			const later = prompt(fdb, NOW + 2000);
			expect(later).toContain(
				'satellite=\\"bound@MSI\\" host=\\"MSI\\" os=\\"win32\\" live=\\"false\\"',
			);
		} finally {
			fdb.close();
		}
	});
});
