import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { insertRow, softDelete } from "../../change-log";
import { applySchema } from "../../schema";
import {
	findTaskWorkspaceBinding,
	findThreadWorkspaceBinding,
	listLiveThreadWorkspaceBindings,
	parseWorkspaceRef,
	setTaskWorkspaceBinding,
	setThreadWorkspaceBinding,
	workspaceRefMatches,
} from "../workspace-bindings";

const SITE = "site-a";
let db: Database;

function seedThread(id: string): void {
	const now = new Date().toISOString();
	insertRow(
		db,
		"threads",
		{
			id,
			user_id: "u",
			interface: "scheduler",
			host_origin: SITE,
			color: 0,
			created_at: now,
			last_message_at: now,
			modified_at: now,
			deleted: 0,
		},
		SITE,
	);
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
});

afterEach(() => db.close());

describe("workspace references", () => {
	it("parses name and name@host", () => {
		expect(parseWorkspaceRef("bound")).toEqual({ name: "bound", host: null });
		expect(parseWorkspaceRef(" bound@MSI ")).toEqual({ name: "bound", host: "MSI" });
		expect(parseWorkspaceRef("bad name")).toBeNull();
		expect(parseWorkspaceRef("bound@")).toBeNull();
		expect(parseWorkspaceRef("a@b@c")).toBeNull();
		expect(parseWorkspaceRef("")).toBeNull();
	});

	it("matches on name and optional host", () => {
		const any = { name: "bound", host: null };
		const pinned = { name: "bound", host: "MSI" };
		expect(workspaceRefMatches(any, "bound", "laptop")).toBe(true);
		expect(workspaceRefMatches(pinned, "bound", "laptop")).toBe(false);
		expect(workspaceRefMatches(pinned, "bound", "MSI")).toBe(true);
		expect(workspaceRefMatches(any, "other", "MSI")).toBe(false);
	});
});

describe("thread and task bindings", () => {
	it("sets, reads, rebinds and clears a thread binding through the outbox", () => {
		setThreadWorkspaceBinding(db, "t1", "bound", SITE);
		expect(findThreadWorkspaceBinding(db, "t1")).toEqual({ name: "bound", host: null });
		setThreadWorkspaceBinding(db, "t1", "bound@MSI", SITE);
		expect(findThreadWorkspaceBinding(db, "t1")).toEqual({ name: "bound", host: "MSI" });
		setThreadWorkspaceBinding(db, "t1", null, SITE);
		expect(findThreadWorkspaceBinding(db, "t1")).toBeNull();
		// Re-binding after a tombstone un-deletes rather than colliding on the PK.
		setThreadWorkspaceBinding(db, "t1", "bound", SITE);
		expect(findThreadWorkspaceBinding(db, "t1")?.name).toBe("bound");
		const log = db
			.query("SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'cluster_config'")
			.get() as { n: number };
		expect(log.n).toBe(4);
	});

	it("rejects a malformed reference", () => {
		expect(() => setThreadWorkspaceBinding(db, "t1", "no spaces", SITE)).toThrow();
		expect(() => setTaskWorkspaceBinding(db, "k1", "", SITE)).toThrow();
	});

	it("stores task bindings separately", () => {
		setTaskWorkspaceBinding(db, "k1", "bound@MSI", SITE);
		expect(findTaskWorkspaceBinding(db, "k1")).toEqual({ name: "bound", host: "MSI" });
		expect(findThreadWorkspaceBinding(db, "k1")).toBeNull();
	});

	it("lists only bindings whose thread is live", () => {
		seedThread("t1");
		seedThread("t2");
		setThreadWorkspaceBinding(db, "t1", "bound", SITE);
		setThreadWorkspaceBinding(db, "t2", "bound", SITE);
		setThreadWorkspaceBinding(db, "ghost", "bound", SITE);
		softDelete(db, "threads", "t2", SITE);
		expect(listLiveThreadWorkspaceBindings(db)).toEqual([
			{ threadId: "t1", ref: { name: "bound", host: null } },
		]);
	});
});
