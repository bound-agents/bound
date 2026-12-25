import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import {
	adoptLegacyBmsMcpDisables,
	adoptLegacyBmsMcpPolicies,
	applySchema,
	clearMcpServerToggle,
	deleteClusterBmsMcpServer,
	findClusterConfigEntryByKey,
	findClusterConfigKeyByKeyIncludingDeleted,
	getClusterBmsMcpServer,
	insertRow,
	isMcpServerDisabled,
	listClusterBmsMcpServers,
	listClusterConfigEntriesByPrefix,
	listClusterRemoteMcpServers,
	setClusterBmsMcpPolicy,
	setMcpServerEnabled,
	softDelete,
	updateRow,
	upsertClusterBmsMcpServer,
} from "@bound/core";
import {
	type ChangeLogEntry,
	type ClusterBmsMcpServer,
	parseClusterBmsMcpServer,
} from "@bound/shared";
import { applySnapshotRows, replayEvents } from "../reducers.js";

function events(db: Database, site: string): ChangeLogEntry[] {
	return db
		.query<ChangeLogEntry, [string]>(
			"SELECT * FROM change_log WHERE table_name = 'cluster_config' AND site_id = ? ORDER BY hlc",
		)
		.all(site);
}

// v0.0.333 behaviour, reproduced from `git show v0.0.333:` of
// packages/cli/src/commands/start/effective-mcp-config.ts (reconcileMcpServerToggles),
// packages/core/src/repositories/mcp-server-toggles.ts, packages/core/src/repositories/cluster-mcp-bms.ts
// and packages/agent/src/bms-mcp-command.ts (remove). These tests seed no hosts rows, so
// every host has "published" an inventory and the old reconcile considers every toggle.
const OLD_BMS = "mcp.bms:";
const OLD_TOGGLE = "mcp.disabled_server:";

const oldV333 = {
	isDisabled(db: Database, name: string): boolean {
		return findClusterConfigEntryByKey(db, OLD_TOGGLE + name) !== null;
	},
	reconcile(db: Database, site: string): string[] {
		const declared = new Set<string>();
		for (const { server } of listClusterRemoteMcpServers(db)) declared.add(server.name);
		for (const row of listClusterConfigEntriesByPrefix(db, OLD_BMS)) {
			const server = parseClusterBmsMcpServer(row.key, row.value);
			if (server) declared.add(server.name);
		}
		const pruned: string[] = [];
		for (const row of listClusterConfigEntriesByPrefix(db, OLD_TOGGLE)) {
			const name = row.key.slice(OLD_TOGGLE.length);
			if (declared.has(name)) continue;
			softDelete(db, "cluster_config", row.key, site);
			pruned.push(name);
		}
		return pruned;
	},
	install(db: Database, server: ClusterBmsMcpServer, site: string): void {
		const key = OLD_BMS + server.name;
		const value = JSON.stringify(server);
		if (findClusterConfigKeyByKeyIncludingDeleted(db, key)) {
			updateRow(db, "cluster_config", key, { value, deleted: 0 }, site);
		} else {
			const modified_at = new Date().toISOString();
			insertRow(db, "cluster_config", { key, value, modified_at, deleted: 0 }, site);
		}
	},
	remove(db: Database, name: string, site: string): void {
		if (!findClusterConfigEntryByKey(db, OLD_BMS + name)) return;
		softDelete(db, "cluster_config", OLD_BMS + name, site);
		if (oldV333.isDisabled(db, name)) softDelete(db, "cluster_config", OLD_TOGGLE + name, site);
	},
	enable(db: Database, name: string, site: string): void {
		if (oldV333.isDisabled(db, name)) softDelete(db, "cluster_config", OLD_TOGGLE + name, site);
	},
	disable(db: Database, name: string, site: string): void {
		const key = OLD_TOGGLE + name;
		const value = JSON.stringify({ disabled: true });
		if (findClusterConfigKeyByKeyIncludingDeleted(db, key)) {
			updateRow(db, "cluster_config", key, { value, deleted: 0 }, site);
		} else {
			const modified_at = new Date().toISOString();
			insertRow(db, "cluster_config", { key, value, modified_at, deleted: 0 }, site);
		}
	},
};

// Each step happens a second after the previous one, so LWW ordering is deterministic.
let clock = Date.parse("2026-12-25T00:00:00.000Z");
function tick(): void {
	clock += 1000;
	setSystemTime(new Date(clock));
}

describe("BMS MCP operator state across a v0.0.333 host", () => {
	afterEach(() => setSystemTime());
	const files = { name: "files", transport: "bms" as const, command: "node" };

	it("keeps the disable after the old host prunes the switch and syncs back", () => {
		using next = new Database(":memory:");
		using old = new Database(":memory:");
		applySchema(next);
		applySchema(old);
		tick();
		upsertClusterBmsMcpServer(next, files, "next");
		tick();
		setMcpServerEnabled(next, "files", false, "next");
		replayEvents(old, events(next, "next"));
		tick();
		// The old host cannot read the new registration, so it prunes the switch.
		expect(oldV333.reconcile(old, "old")).toEqual(["files"]);
		replayEvents(next, events(old, "old"));
		expect(isMcpServerDisabled(next, "files")).toBe(true);

		tick();
		expect(deleteClusterBmsMcpServer(next, "files", "next")).toBe(true);
		tick();
		upsertClusterBmsMcpServer(next, files, "next");
		expect(isMcpServerDisabled(next, "files")).toBe(true);

		// An operator re-enable on an upgraded host clears it on both versions.
		tick();
		expect(setMcpServerEnabled(next, "files", true, "next")).toBe(true);
		replayEvents(old, events(next, "next"));
		expect(isMcpServerDisabled(next, "files")).toBe(false);
		expect(oldV333.isDisabled(old, "files")).toBe(false);
	});

	it("keeps the disable and legacy restrictions when an old-host guest removes and reinstalls", () => {
		using next = new Database(":memory:");
		using old = new Database(":memory:");
		applySchema(next);
		applySchema(old);
		tick();
		oldV333.install(old, { ...files, allow_tools: ["read"], confirm: ["read"] }, "old");
		replayEvents(next, events(old, "old"));
		// The upgraded host's MCP reload records the legacy lists as operator policy.
		expect(adoptLegacyBmsMcpPolicies(next, "next")).toEqual(["files"]);
		expect(adoptLegacyBmsMcpPolicies(next, "next")).toEqual([]);
		tick();
		setMcpServerEnabled(next, "files", false, "next");
		replayEvents(old, events(next, "next"));
		expect(oldV333.isDisabled(old, "files")).toBe(true);

		tick();
		oldV333.remove(old, "files", "old");
		tick();
		oldV333.install(old, { ...files, command: "other" }, "old");
		tick();
		oldV333.reconcile(old, "old");
		replayEvents(next, events(old, "old"));

		expect(isMcpServerDisabled(next, "files")).toBe(true);
		expect(getClusterBmsMcpServer(next, "files")?.server).toEqual({
			...files,
			command: "other",
			allow_tools: ["read"],
			confirm: ["read"],
		});
		// Documented limit: the old host itself no longer sees the disable.
		expect(oldV333.isDisabled(old, "files")).toBe(false);
	});

	it("stops old hosts running a legacy server that an upgraded host removed", () => {
		using next = new Database(":memory:");
		using old = new Database(":memory:");
		applySchema(next);
		applySchema(old);
		tick();
		oldV333.install(old, files, "old");
		replayEvents(next, events(old, "old"));
		tick();
		expect(deleteClusterBmsMcpServer(next, "files", "next")).toBe(true);
		replayEvents(old, events(next, "next"));
		expect(listClusterConfigEntriesByPrefix(old, OLD_BMS)).toEqual([]);
		expect(listClusterBmsMcpServers(next)).toEqual([]);
	});

	it("does not honour an operator re-enable made on an old host (documented limit)", () => {
		using next = new Database(":memory:");
		using old = new Database(":memory:");
		applySchema(next);
		applySchema(old);
		tick();
		upsertClusterBmsMcpServer(next, files, "next");
		tick();
		setMcpServerEnabled(next, "files", false, "next");
		replayEvents(old, events(next, "next"));
		tick();
		oldV333.enable(old, "files", "old");
		replayEvents(next, events(old, "old"));
		// Indistinguishable from an old-host prune, so upgraded hosts keep the disable.
		expect(isMcpServerDisabled(next, "files")).toBe(true);
		tick();
		expect(setMcpServerEnabled(next, "files", true, "next")).toBe(true);
		expect(isMcpServerDisabled(next, "files")).toBe(false);
	});
});

it("replays independent operator policy and guest registration writes in either order", () => {
	using operator = new Database(":memory:");
	using guest = new Database(":memory:");
	using fresh = new Database(":memory:");
	applySchema(operator);
	applySchema(guest);
	applySchema(fresh);
	const original = { name: "files", transport: "bms" as const, command: "old" };
	upsertClusterBmsMcpServer(operator, original, "operator");
	replayEvents(guest, events(operator, "operator"));

	// The guest hasn't seen the operator's concurrent edits.
	setMcpServerEnabled(operator, "files", false, "operator");
	setClusterBmsMcpPolicy(
		operator,
		"files",
		{ allow_tools: ["read"], confirm: ["read"] },
		"operator",
	);
	expect(deleteClusterBmsMcpServer(guest, "files", "guest")).toBe(true);
	upsertClusterBmsMcpServer(
		guest,
		{ ...original, command: "new", allow_tools: ["read", "write"], confirm: [] },
		"guest",
	);
	const guestEvents = events(guest, "guest");
	const operatorEvents = events(operator, "operator");
	replayEvents(operator, guestEvents);
	replayEvents(guest, operatorEvents);

	const disable = operatorEvents.find((event) => event.row_id === "mcp.disabled_server:files");
	if (!disable) throw new Error("missing operator disable");
	replayEvents(fresh, [disable]);
	// On a receiver, the disable may arrive before any declaration of the name.
	expect(clearMcpServerToggle(fresh, "files", "fresh")).toBe(false);
	replayEvents(fresh, guestEvents);
	replayEvents(fresh, operatorEvents);
	for (const db of [operator, guest, fresh]) {
		expect(isMcpServerDisabled(db, "files")).toBe(true);
		expect(listClusterBmsMcpServers(db)[0]?.server).toEqual({
			...original,
			command: "new",
			allow_tools: ["read"],
			confirm: ["read"],
		});
	}
});

it("keeps the legacy restriction if it arrives after the guest's replacement or removal", () => {
	using source = new Database(":memory:");
	using fresh = new Database(":memory:");
	using snapshotPeer = new Database(":memory:");
	applySchema(source);
	applySchema(fresh);
	applySchema(snapshotPeer);
	const server = { name: "files", transport: "bms" as const, command: "node" };
	insertRow(
		source,
		"cluster_config",
		{
			key: "mcp.bms:files",
			value: JSON.stringify({ ...server, allow_tools: [], confirm: ["read"] }),
			modified_at: "2026-01-01T00:00:00.000Z",
			deleted: 0,
		},
		"legacy",
	);
	upsertClusterBmsMcpServer(fresh, server, "guest");
	replayEvents(fresh, events(source, "legacy"));
	expect(getClusterBmsMcpServer(fresh, "files")?.server).toEqual({
		...server,
		allow_tools: [],
		confirm: ["read"],
	});
	expect(deleteClusterBmsMcpServer(fresh, "files", "guest")).toBe(true);
	replayEvents(source, events(fresh, "guest"));
	expect(listClusterBmsMcpServers(source)).toEqual([]);
	// Snapshot seeding sends only live rows. The retained legacy policy must
	// not resurrect its old server, and must still constrain a reinstall.
	const rows = source.query("SELECT * FROM cluster_config WHERE deleted = 0").all() as Record<
		string,
		unknown
	>[];
	expect(applySnapshotRows(snapshotPeer, "cluster_config", rows)).toBe(2);
	expect(listClusterBmsMcpServers(snapshotPeer)).toEqual([]);
	upsertClusterBmsMcpServer(snapshotPeer, server, "snapshot");
	expect(getClusterBmsMcpServer(snapshotPeer, "files")?.server).toEqual({
		...server,
		allow_tools: [],
		confirm: ["read"],
	});
});

function allEvents(db: Database): ChangeLogEntry[] {
	return db
		.query<ChangeLogEntry, []>(
			"SELECT * FROM change_log WHERE table_name = 'cluster_config' ORDER BY hlc",
		)
		.all();
}

function clusterRows(db: Database): unknown[] {
	return db
		.query(
			"SELECT key, value, modified_at, deleted FROM cluster_config WHERE key LIKE 'mcp.%' ORDER BY key",
		)
		.all();
}

function fresh(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	return db;
}

const reload = (db: Database, site: string) => {
	adoptLegacyBmsMcpPolicies(db, site);
	adoptLegacyBmsMcpDisables(db, site);
};

describe("B1: a disable made before the split keys", () => {
	afterEach(() => setSystemTime());
	const files = { name: "files", transport: "bms" as const, command: "node" };

	// An old host installs and disables; then removes (clearing the switch) and reinstalls.
	function oldHistory(old: Database) {
		tick();
		oldV333.install(old, files, "old");
		tick();
		oldV333.disable(old, "files", "old");
		const before = allEvents(old);
		tick();
		oldV333.remove(old, "files", "old");
		tick();
		oldV333.install(old, files, "old");
		const after = allEvents(old).slice(before.length);
		return { before, after };
	}

	it("survives an old host's remove and reinstall once an upgraded host has reloaded", () => {
		using old = fresh();
		using next = fresh();
		const { before, after } = oldHistory(old);
		replayEvents(next, before);
		reload(next, "next");
		replayEvents(next, after);
		reload(next, "next");
		expect(isMcpServerDisabled(next, "files")).toBe(true);
		// A peer that sees the copy after (or before) the old host's history agrees.
		for (const order of ["copy-first", "copy-last"]) {
			using peer = fresh();
			if (order === "copy-first") replayEvents(peer, allEvents(next));
			replayEvents(peer, allEvents(old));
			if (order === "copy-last") replayEvents(peer, allEvents(next));
			reload(peer, "peer");
			expect(isMcpServerDisabled(peer, "files")).toBe(true);
		}
	});

	it("does not resurrect a disable the operator cleared on an upgraded host", () => {
		using old = fresh();
		using a = fresh();
		using b = fresh();
		const { before } = oldHistory(old);
		replayEvents(a, before);
		replayEvents(b, before);
		reload(a, "a");
		tick();
		expect(setMcpServerEnabled(a, "files", true, "a")).toBe(true);
		// b has not seen the enable; it copies the legacy disable concurrently.
		reload(b, "b");
		const aEvents = allEvents(a);
		const bEvents = allEvents(b);
		replayEvents(a, bEvents);
		replayEvents(b, aEvents);
		reload(a, "a");
		reload(b, "b");
		for (const order of ["a-first", "b-first"]) {
			using peer = fresh();
			replayEvents(peer, order === "a-first" ? aEvents : bEvents);
			reload(peer, "peer");
			replayEvents(peer, order === "a-first" ? bEvents : aEvents);
			reload(peer, "peer");
			expect(isMcpServerDisabled(peer, "files")).toBe(false);
		}
		expect(isMcpServerDisabled(a, "files")).toBe(false);
		expect(isMcpServerDisabled(b, "files")).toBe(false);
		expect(clusterRows(a)).toEqual(clusterRows(b));
	});

	it("converges when two upgraded hosts copy the same disable at once", () => {
		using old = fresh();
		using a = fresh();
		using b = fresh();
		const { before, after } = oldHistory(old);
		replayEvents(a, before);
		replayEvents(b, before);
		tick();
		reload(a, "a");
		tick();
		reload(b, "b");
		const aEvents = allEvents(a);
		replayEvents(a, allEvents(b));
		replayEvents(b, aEvents);
		replayEvents(a, after);
		replayEvents(b, after);
		expect(clusterRows(a)).toEqual(clusterRows(b));
		expect(isMcpServerDisabled(a, "files")).toBe(true);
		expect(isMcpServerDisabled(b, "files")).toBe(true);
	});

	it("covers a disable made on an upgraded host before the registration replicated to it", () => {
		using old = fresh();
		using early = fresh();
		using next = fresh();
		tick();
		upsertClusterBmsMcpServer(next, files, "next");
		// `early` has not received the registration, so it writes only the plain switch.
		tick();
		setMcpServerEnabled(early, "files", false, "early");
		for (const order of ["registration-first", "disable-first"]) {
			using peer = fresh();
			const first = order === "registration-first" ? next : early;
			const second = first === next ? early : next;
			replayEvents(peer, allEvents(first));
			reload(peer, "peer");
			replayEvents(peer, allEvents(second));
			reload(peer, "peer");
			replayEvents(old, allEvents(peer));
			tick();
			// The old host cannot see the registration and prunes the switch.
			oldV333.reconcile(old, "old");
			replayEvents(peer, allEvents(old));
			expect(isMcpServerDisabled(peer, "files")).toBe(true);
		}
	});
});

describe("B2: copied legacy restrictions never beat an operator write", () => {
	afterEach(() => setSystemTime());
	const files = { name: "files", transport: "bms" as const, command: "node" };

	for (const policy of [{ allow_tools: ["read"] }, {}]) {
		for (const order of ["legacy-first", "policy-first"]) {
			it(`keeps operator policy ${JSON.stringify(policy)} when the old-host install arrives ${order}`, () => {
				using operator = fresh();
				using old = fresh();
				using peer = fresh();
				tick();
				upsertClusterBmsMcpServer(operator, files, "operator");
				tick();
				setClusterBmsMcpPolicy(operator, "files", { allow_tools: ["read"] }, "operator");
				tick();
				setClusterBmsMcpPolicy(operator, "files", policy, "operator");
				// The old host's guest installs a wider list later, by its (possibly skewed) clock.
				tick();
				oldV333.install(old, { ...files, allow_tools: ["read", "write"] }, "old");
				const first = order === "legacy-first" ? old : operator;
				const second = first === old ? operator : old;
				replayEvents(peer, allEvents(first));
				reload(peer, "peer");
				replayEvents(peer, allEvents(second));
				reload(peer, "peer");
				replayEvents(operator, allEvents(peer));
				replayEvents(operator, allEvents(old));
				reload(operator, "operator");
				for (const db of [peer, operator]) {
					const got = getClusterBmsMcpServer(db, "files")?.server;
					// The guest may narrow itself; the copy must not replace the operator's list.
					expect(got?.allow_tools).toEqual(policy.allow_tools ?? ["read", "write"]);
					expect(findClusterConfigEntryByKey(db, "mcp.bms.policy:files")?.value).toBe(
						JSON.stringify(policy),
					);
				}
			});
		}
	}

	it("converges when two hosts copy different legacy versions", () => {
		using old = fresh();
		using a = fresh();
		using b = fresh();
		tick();
		oldV333.install(old, { ...files, allow_tools: ["read"] }, "old");
		replayEvents(a, allEvents(old));
		tick();
		oldV333.install(old, { ...files, allow_tools: ["read", "list"] }, "old");
		replayEvents(b, allEvents(old));
		reload(a, "a");
		reload(b, "b");
		const aEvents = allEvents(a);
		replayEvents(a, allEvents(b));
		replayEvents(b, aEvents);
		expect(clusterRows(a)).toEqual(clusterRows(b));
		expect(getClusterBmsMcpServer(a, "files")?.server).toEqual(
			getClusterBmsMcpServer(b, "files")?.server,
		);
	});
});

// An older host whose clock runs an hour fast. Its writes carry stamps later
// than anything the upgraded hosts write for the next hour.
const HOUR = 3_600_000;
function fast<T>(fn: () => T): T {
	setSystemTime(new Date(clock + HOUR));
	try {
		return fn();
	} finally {
		setSystemTime(new Date(clock));
	}
}

function permutations<T>(items: T[]): T[][] {
	if (items.length <= 1) return [items];
	return items.flatMap((item, i) =>
		permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
	);
}

// Apply each batch, then run the MCP reload, as a host does after each sync.
function deliver(db: Database, site: string, batches: ChangeLogEntry[][]): void {
	for (const batch of batches) {
		replayEvents(db, batch);
		reload(db, site);
	}
}

describe("operator switches against an older host with a fast clock", () => {
	afterEach(() => setSystemTime());
	const files = { name: "files", transport: "bms" as const, command: "node" };

	function cluster() {
		const old = fresh();
		const a = fresh();
		const b = fresh();
		tick();
		upsertClusterBmsMcpServer(a, files, "a");
		replayEvents(b, allEvents(a));
		replayEvents(old, allEvents(a));
		return { old, a, b };
	}

	for (const copiedOnA of [true, false]) {
		it(`switch-on beats a later-stamped legacy disable already seen (${copiedOnA ? "copied" : "not yet copied"} on the operator's host)`, () => {
			const { old, a, b } = cluster();
			using _old = old;
			using _a = a;
			using _b = b;
			tick();
			fast(() => oldV333.disable(old, "files", "old"));
			const legacy = events(old, "old");
			if (copiedOnA) deliver(a, "a", [legacy]);
			else replayEvents(a, legacy);
			deliver(b, "b", [legacy]);
			expect(isMcpServerDisabled(a, "files")).toBe(true);
			tick();
			expect(setMcpServerEnabled(a, "files", true, "a")).toBe(true);
			const enable = events(a, "a");
			const copies = events(b, "b");
			deliver(b, "b", [enable]);
			deliver(a, "a", [copies]);
			replayEvents(old, enable);
			for (const db of [a, b]) expect(isMcpServerDisabled(db, "files")).toBe(false);
			expect(clusterRows(a)).toEqual(clusterRows(b));
			expect(oldV333.isDisabled(old, "files")).toBe(false);
			for (const order of permutations([legacy, copies, enable])) {
				using peer = fresh();
				deliver(peer, "peer", order);
				expect(isMcpServerDisabled(peer, "files")).toBe(false);
				expect(clusterRows(peer)).toEqual(clusterRows(a));
			}
		});
	}

	it("a repeated switch-on repairs a later-stamped legacy disable that arrived after the first one", () => {
		const { old, a, b } = cluster();
		using _old = old;
		using _a = a;
		using _b = b;
		tick();
		setMcpServerEnabled(a, "files", false, "a");
		deliver(b, "b", [events(a, "a")]);
		replayEvents(old, events(a, "a"));
		tick();
		// Written before the switch-on in real time, stamped an hour later.
		fast(() => oldV333.disable(old, "files", "old"));
		const legacy = events(old, "old");
		tick();
		expect(setMcpServerEnabled(a, "files", true, "a")).toBe(true);
		const firstEnable = events(a, "a");
		for (const order of permutations([legacy, firstEnable])) {
			using peer = fresh();
			deliver(peer, "peer", order);
			// Documented limit: indistinguishable from a later disable on the older host.
			expect(isMcpServerDisabled(peer, "files")).toBe(true);
		}
		deliver(b, "b", [firstEnable, legacy]);
		deliver(a, "a", [legacy, events(b, "b")]);
		for (const db of [a, b]) expect(isMcpServerDisabled(db, "files")).toBe(true);

		tick();
		expect(setMcpServerEnabled(a, "files", true, "a")).toBe(true);
		const repair = events(a, "a");
		const copies = events(b, "b");
		deliver(b, "b", [repair]);
		deliver(a, "a", [copies]);
		replayEvents(old, repair);
		for (const db of [a, b]) expect(isMcpServerDisabled(db, "files")).toBe(false);
		expect(clusterRows(a)).toEqual(clusterRows(b));
		expect(oldV333.isDisabled(old, "files")).toBe(false);
		for (const order of permutations([legacy, copies, firstEnable, repair])) {
			using peer = fresh();
			deliver(peer, "peer", order);
			expect(isMcpServerDisabled(peer, "files")).toBe(false);
		}
		// Once converged, further reloads write nothing.
		const settled = allEvents(a).length + allEvents(b).length;
		reload(a, "a");
		reload(b, "b");
		expect(allEvents(a).length + allEvents(b).length).toBe(settled);
	});

	it("switch-off beats a later-stamped switch-on already seen", () => {
		const { old, a, b } = cluster();
		using _old = old;
		using _a = a;
		using _b = b;
		tick();
		fast(() => oldV333.disable(old, "files", "old"));
		deliver(a, "a", [events(old, "old")]);
		tick();
		// a's switch-on is stamped past the legacy disable, an hour ahead.
		expect(setMcpServerEnabled(a, "files", true, "a")).toBe(true);
		deliver(b, "b", [events(old, "old"), events(a, "a")]);
		tick();
		expect(setMcpServerEnabled(b, "files", false, "b")).toBe(true);
		const disable = events(b, "b");
		deliver(a, "a", [disable]);
		replayEvents(old, events(a, "a"));
		replayEvents(old, disable);
		for (const db of [a, b]) expect(isMcpServerDisabled(db, "files")).toBe(true);
		expect(clusterRows(a)).toEqual(clusterRows(b));
		expect(oldV333.isDisabled(old, "files")).toBe(true);
		for (const order of permutations([events(old, "old"), events(a, "a"), disable])) {
			using peer = fresh();
			deliver(peer, "peer", order);
			expect(isMcpServerDisabled(peer, "files")).toBe(true);
		}
	});

	for (const seenFirst of [true, false]) {
		it(`switch-off holds against a later-stamped older-host prune that arrives ${seenFirst ? "before" : "after"} it`, () => {
			const { old, a, b } = cluster();
			using _old = old;
			using _a = a;
			using _b = b;
			tick();
			fast(() => oldV333.disable(old, "files", "old"));
			fast(() => oldV333.enable(old, "files", "old"));
			const prune = events(old, "old");
			if (seenFirst) deliver(a, "a", [prune]);
			tick();
			expect(setMcpServerEnabled(a, "files", false, "a")).toBe(true);
			const disable = events(a, "a");
			deliver(b, "b", [prune, disable]);
			deliver(a, "a", [prune, events(b, "b")]);
			replayEvents(old, disable);
			for (const db of [a, b]) expect(isMcpServerDisabled(db, "files")).toBe(true);
			expect(clusterRows(a)).toEqual(clusterRows(b));
			// Only a host that saw the prune can outrank it on the older host's key.
			expect(oldV333.isDisabled(old, "files")).toBe(seenFirst);
			for (const order of permutations([prune, disable])) {
				using peer = fresh();
				deliver(peer, "peer", order);
				expect(isMcpServerDisabled(peer, "files")).toBe(true);
			}
		});
	}
});
