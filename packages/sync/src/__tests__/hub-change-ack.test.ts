import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	countChangeLogEntries,
	findMessageById,
	insertRow,
	listConfirmedMessageIds,
	updateRow,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { getConfirmedSyncWatermark, updatePeerCursor } from "../peer-cursor.js";
import { pruneChangeLog } from "../pruning.js";
import {
	type ChangelogAckPayload,
	type ChangelogPushPayload,
	decodeFrame,
	WsMessageType,
} from "../ws-frames.js";
import { WsTransport } from "../ws-transport.js";

const KEY = new Uint8Array(32).fill(7);
const databases: Database[] = [];

interface Host {
	id: string;
	db: Database;
	transport: WsTransport;
}

function createTransport(db: Database, siteId: string, isHub: boolean): WsTransport {
	return new WsTransport({ db, siteId, eventBus: new TypedEventEmitter(), isHub });
}

function createHost(id: string, isHub: boolean): Host {
	const db = new Database(":memory:");
	databases.push(db);
	applySchema(db);
	applyMetricsSchema(db);
	return { id, db, transport: createTransport(db, id, isHub) };
}

/** Wires both directions synchronously and returns the row ids `from` pushes. */
function connect(from: Host, hub: Host, { spokeDrains = true } = {}): string[] {
	const sent: string[] = [];
	const deliver = (source: Host, target: Host, log?: string[]) => (frame: Uint8Array) => {
		const decoded = decodeFrame(frame, KEY);
		if (!decoded.ok) throw new Error(decoded.error);
		const { type, payload } = decoded.value;
		if (type === WsMessageType.CHANGELOG_ACK)
			target.transport.handleChangelogAck(source.id, payload as ChangelogAckPayload);
		if (type === WsMessageType.CHANGELOG_PUSH) {
			const push = payload as ChangelogPushPayload;
			log?.push(...push.entries.map((entry) => entry.row_id));
			target.transport.handleChangelogPush(source.id, push);
		}
		return true;
	};
	hub.transport.addPeer(from.id, deliver(hub, from), KEY);
	from.transport.addPeer(hub.id, deliver(from, hub, sent), KEY);
	if (spokeDrains) from.transport.drainChangelog(hub.id, { reconnect: true });
	hub.transport.drainChangelog(from.id, { reconnect: true });
	return sent;
}

function disconnect(from: Host, hub: Host): void {
	from.transport.removePeer(hub.id);
	hub.transport.removePeer(from.id);
}

function write(host: Host, id: string, siteId = host.id): void {
	insertRow(
		host.db,
		"messages",
		{
			id,
			thread_id: "t",
			role: "assistant",
			content: `text of ${id}`,
			created_at: "2026-01-01T00:00:00.000Z",
			modified_at: "2026-01-01T00:00:00.000Z",
			host_origin: siteId,
			deleted: 0,
		},
		siteId,
	);
}

function covered(spoke: Host, hub: Host, id: string): boolean {
	const watermark = getConfirmedSyncWatermark(spoke.db, hub.id);
	return listConfirmedMessageIds(spoke.db, [id], watermark).has(id);
}

function loggedVersions(host: Host, id: string): number | undefined {
	return host.db
		.query<{ n: number }, [string]>("SELECT count(*) AS n FROM change_log WHERE row_id = ?")
		.get(id)?.n;
}

const REDACTION = { content: "[redacted]" };
const DELETION = { deleted: 1 };

/** `m` reaches A, then a third host changes it through B. */
function changeThroughB(change: Record<string, unknown>) {
	const spoke = createHost("spoke", false);
	const a = createHost("hub-a", true);
	const b = createHost("hub-b", true);
	write(spoke, "m");
	connect(spoke, a);
	disconnect(spoke, a);
	connect(spoke, b);
	updateRow(b.db, "messages", "m", change, "other-host", {
		modifiedAt: "2026-01-02T00:00:00.000Z",
	});
	b.transport.drainChangelog(spoke.id);
	expect(findMessageById(spoke.db, "m")).toMatchObject(change);
	expect(covered(spoke, a, "m")).toBe(false);
	return { spoke, a, b };
}

afterEach(() => {
	for (const db of databases.splice(0)) db.close();
});

for (const [name, change] of [
	["redaction", REDACTION],
	["deletion", DELETION],
] as const) {
	test(`a returning hub's ACK covers a ${name} from another hub only after receiving it`, () => {
		const { spoke, a, b } = changeThroughB(change);
		disconnect(spoke, b);
		write(spoke, "later");

		const sent = connect(spoke, a);

		expect(sent).toEqual(["m", "later"]);
		expect(findMessageById(a.db, "m")).toMatchObject(change);
		expect(covered(spoke, a, "m")).toBe(true);
	});

	test(`pruning keeps a ${name} from another hub until the returning hub has it`, () => {
		const { spoke, a, b } = changeThroughB(change);
		write(spoke, "on-b");
		spoke.transport.drainChangelog(b.id);
		disconnect(spoke, b);
		write(spoke, "later");
		connect(spoke, a);

		pruneChangeLog(spoke.db, "multi-host");

		const pruned = loggedVersions(spoke, "m") === 0;
		const received = Object.entries(change).every(
			([column, value]) =>
				(findMessageById(a.db, "m") as Record<string, unknown> | null)?.[column] === value,
		);
		expect({ pruned, received }).toEqual({ pruned: true, received: true });
	});
}

test("a refused catch-up leaves the other hub's entry unconfirmed and unpruned", () => {
	const { spoke, a, b } = changeThroughB(REDACTION);
	write(spoke, "on-b");
	spoke.transport.drainChangelog(b.id);
	disconnect(spoke, b);
	const before = getConfirmedSyncWatermark(spoke.db, a.id);
	spoke.transport.addPeer(a.id, () => false, KEY);
	spoke.transport.drainChangelog(a.id, { reconnect: true });
	const tip = spoke.db
		.query<{ hlc: string }, []>("SELECT max(hlc) AS hlc FROM change_log")
		.get()?.hlc;
	spoke.transport.handleChangelogAck(a.id, { cursor: tip as string });
	pruneChangeLog(spoke.db, "multi-host");

	expect(getConfirmedSyncWatermark(spoke.db, a.id)).toBe(before);
	expect(loggedVersions(spoke, "m")).toBeGreaterThan(0);
});

test("a new hub receives the retained entries that the old hub supplied", () => {
	const spoke = createHost("spoke", false);
	const a = createHost("hub-a", true);
	const b = createHost("hub-b", true);
	write(a, "remote", "other-host");
	connect(spoke, a);
	disconnect(spoke, a);

	expect(connect(spoke, b)).toEqual(["remote"]);
	expect(findMessageById(b.db, "remote")?.content).toBe("text of remote");
});

test("supplied entries settle after several hub changes and spoke restarts", () => {
	const spoke = createHost("spoke", false);
	const hubs = ["hub-a", "hub-b", "hub-c"].map((id) => createHost(id, true));
	const visits = [0, 1, 2, 0, 2, 1, 0];
	visits.forEach((index, visit) => {
		const hub = hubs[index] as Host;
		spoke.transport = createTransport(spoke.db, spoke.id, false);
		write(hub, `from-${visit}`, "other-host");
		connect(spoke, hub);
		write(spoke, `own-${visit}`);
		spoke.transport.drainChangelog(hub.id);
		for (let past = 0; past <= visit; past++) {
			expect(findMessageById(hub.db, `from-${past}`)).not.toBeNull();
			expect(findMessageById(hub.db, `own-${past}`)).not.toBeNull();
		}
		disconnect(spoke, hub);
	});

	// Every hub now takes what it lacks once; after that nothing moves.
	for (const hub of hubs) {
		connect(spoke, hub);
		disconnect(spoke, hub);
	}
	const entries = countChangeLogEntries(spoke.db);
	for (const hub of hubs) {
		const sent = connect(spoke, hub);
		expect(sent.filter((id) => id.startsWith("own-"))).toEqual([]);
		disconnect(spoke, hub);
	}
	expect(countChangeLogEntries(spoke.db)).toBe(entries);
});

test("a hub push that arrives before the spoke drains is credited to that hub", () => {
	const spoke = createHost("spoke", false);
	const a = createHost("hub-a", true);
	const b = createHost("hub-b", true);
	connect(spoke, a);
	disconnect(spoke, a);
	write(b, "from-b", "other-host");
	connect(spoke, b, { spokeDrains: false });
	disconnect(spoke, b);
	expect(findMessageById(spoke.db, "from-b")).not.toBeNull();

	expect(connect(spoke, a)).toEqual(["from-b"]);
});

test("an entry its author already holds is not returned to that hub", () => {
	const { spoke, a, b } = changeThroughB(REDACTION);
	write(b, "by-a", a.id);
	b.transport.drainChangelog(spoke.id);
	disconnect(spoke, b);

	expect(connect(spoke, a)).toEqual(["m"]);
});

test("a single hub gets no echo across live pushes, reconnects and restarts", async () => {
	const spoke = createHost("spoke", false);
	const hub = createHost("hub", true);
	const eventBus = new TypedEventEmitter();
	spoke.transport = new WsTransport({ db: spoke.db, siteId: spoke.id, eventBus });
	spoke.transport.start();
	try {
		const sent = connect(spoke, hub);
		write(hub, "remote", "other-host");
		hub.transport.drainChangelog(spoke.id);
		await Promise.resolve();
		await Promise.resolve();
		expect(findMessageById(spoke.db, "remote")).not.toBeNull();
		expect(sent).toEqual([]);
		expect(getConfirmedSyncWatermark(spoke.db, hub.id)).toStartWith("0000");
	} finally {
		spoke.transport.stop();
	}
	disconnect(spoke, hub);
	hub.transport = createTransport(hub.db, hub.id, true);
	spoke.transport = createTransport(spoke.db, spoke.id, false);
	expect(connect(spoke, hub)).toEqual([]);
	write(spoke, "own");
	disconnect(spoke, hub);
	expect(connect(spoke, hub)).toEqual(["own"]);
});

test("the first start on this build echoes nothing when only one hub was ever used", () => {
	const spoke = createHost("spoke", false);
	const hub = createHost("hub", true);
	write(spoke, "remote", "other-host");
	updatePeerCursor(spoke.db, hub.id, { last_received: "2026-01-01T00:00:00.000Z_0000_hub" });

	expect(connect(spoke, hub)).toEqual([]);
});

test("entries logged before suppliers were recorded are sent when several peers were used", () => {
	const spoke = createHost("spoke", false);
	const hub = createHost("hub", true);
	write(spoke, "remote", "other-host");
	for (const peer of [hub.id, "older-hub"])
		updatePeerCursor(spoke.db, peer, { last_received: "2026-01-01T00:00:00.000Z_0000_hub" });

	expect(connect(spoke, hub)).toEqual(["remote"]);
});

test("entries a host took from its own spokes while serving as a hub reach its next hub", () => {
	const hub = createHost("hub", true);
	const host = createHost("host", false);
	connect(host, hub);
	disconnect(host, hub);

	host.transport = createTransport(host.db, host.id, true);
	const child = createHost("child", false);
	write(child, "from-child");
	connect(child, host);
	disconnect(child, host);

	host.transport = createTransport(host.db, host.id, false);
	expect(connect(host, hub)).toEqual(["from-child"]);
});
