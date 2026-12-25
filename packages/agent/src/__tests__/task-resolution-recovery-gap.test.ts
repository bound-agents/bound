import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { applySchema } from "@bound/core";
import { hasUnreplicatedLocalTaskChange } from "../task-resolution";

const GAP = "2026-01-01T00:00:00.000Z_0000_hub";

test.each([
	["direct peer", "peer", true],
	["indirect peer via a tracked next hop", "another-spoke", true],
	["direct peer with missing cursor", "peer", false],
	["indirect peer with missing next-hop cursor", "another-spoke", false],
])("treats missing changelog evidence as unreplicated: %s", (_name, winner, trackPeer) => {
	using db = new Database(":memory:");
	applySchema(db);
	if (trackPeer) {
		db.run("INSERT INTO sync_state (peer_site_id, last_confirmed) VALUES ('peer', ?)", [GAP]);
	}
	// The task could have been written anywhere in the deleted prefix. No row-specific
	// evidence remains, even if the stored cursor looks caught up.
	db.run("INSERT INTO sync_recovery_obligations VALUES ('peer', ?, ?)", [GAP, GAP]);
	expect(hasUnreplicatedLocalTaskChange(db, "task", "local", winner)).toBe(true);
});

test("an unrelated gap does not affect a healthy direct peer", () => {
	using db = new Database(":memory:");
	applySchema(db);
	db.run("INSERT INTO sync_state (peer_site_id) VALUES ('winner')");
	db.run("INSERT INTO sync_recovery_obligations VALUES ('peer', ?, ?)", [GAP, GAP]);
	expect(hasUnreplicatedLocalTaskChange(db, "task", "local", "winner")).toBe(false);
});
