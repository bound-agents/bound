// #888: a `boundctl` process writes change_log through its own connection, so
// the daemon's in-process `changelog:written` event never fires for it. Two
// real connections to one file stand in for the daemon and `boundctl`.

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChangeLogEntry } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import type { ChangelogPushPayload } from "../ws-frames.js";
import { decodeFrame, WsMessageType } from "../ws-frames.js";
import { WsTransport } from "../ws-transport.js";
import { createSyncTestSchema } from "./test-harness.js";

const HUB = "hub-site";
const PEER = "spoke-1";
const KEY = new Uint8Array(32).fill(7);

function row(id: string): Record<string, unknown> {
	const now = new Date().toISOString();
	return { id, display_name: id, first_seen_at: now, modified_at: now, deleted: 0 };
}

describe("changelog written by another process (#888)", () => {
	let dir: string;
	let path: string;
	let daemonDb: Database;
	let bus: TypedEventEmitter;
	let transport: WsTransport;
	let frames: Uint8Array[];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "bound-888-"));
		path = join(dir, "bound.db");
		daemonDb = new Database(path);
		createSyncTestSchema(daemonDb);
		daemonDb.run("INSERT INTO sync_state (peer_site_id) VALUES (?)", [PEER]);
		bus = new TypedEventEmitter();
		transport = new WsTransport({ db: daemonDb, siteId: HUB, eventBus: bus, isHub: true });
		transport.start();
		frames = [];
		transport.addPeer(
			PEER,
			(frame) => {
				frames.push(frame);
				return true;
			},
			KEY,
		);
	});

	afterEach(() => {
		transport.stop();
		daemonDb.close();
		cleanupTmpDirSync(dir);
	});

	/** Write the way `boundctl` does: its own connection, no event. */
	function writeFromOtherProcess(id: string): string {
		const ctl = new Database(path);
		try {
			return createChangeLogEntry(ctl, "users", id, HUB, row(id));
		} finally {
			ctl.close();
		}
	}

	function pushedRowIds(): string[] {
		const ids: string[] = [];
		for (const frame of frames) {
			const decoded = decodeFrame(frame, KEY);
			if (!decoded.ok) throw new Error(decoded.error);
			if (decoded.value.type !== WsMessageType.CHANGELOG_PUSH) continue;
			for (const entry of (decoded.value.payload as ChangelogPushPayload).entries) {
				ids.push(entry.row_id);
			}
		}
		return ids;
	}

	it("sends the other process's row before a later daemon write moves the cursor past it", async () => {
		writeFromOtherProcess("ctl-row");
		const hlc = createChangeLogEntry(daemonDb, "users", "daemon-row", HUB, row("daemon-row"));
		bus.emit("changelog:written", { hlc, tableName: "users", siteId: HUB });
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(pushedRowIds()).toEqual(["ctl-row", "daemon-row"]);

		// The peer acknowledges the daemon row; a reconnect drain finds nothing left.
		transport.handleChangelogAck(PEER, { cursor: hlc });
		frames = [];
		transport.drainChangelog(PEER, { reconnect: true });
		expect(pushedRowIds()).toEqual([]);
	});

	it("does not send a daemon row twice when a drain already sent it", async () => {
		const hlc = createChangeLogEntry(daemonDb, "users", "daemon-row", HUB, row("daemon-row"));
		transport.drainChangelog(PEER);
		bus.emit("changelog:written", { hlc, tableName: "users", siteId: HUB });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(pushedRowIds()).toEqual(["daemon-row"]);
	});

	it("pushes a row written by another process without waiting for a daemon write", () => {
		transport.drainUnsentChangelog();
		expect(frames).toHaveLength(0);

		writeFromOtherProcess("ctl-row");
		transport.drainUnsentChangelog();
		expect(pushedRowIds()).toEqual(["ctl-row"]);

		frames = [];
		transport.drainUnsentChangelog();
		expect(frames).toHaveLength(0);
	});

	/** Record the `afterHlc` of every hub drain page read of `change_log`. */
	function watchDrainReads(afterRead?: () => void): string[] {
		const starts: string[] = [];
		const query = daemonDb.query.bind(daemonDb);
		// biome-ignore lint/suspicious/noExplicitAny: test spy over bun:sqlite's overloads
		(daemonDb as any).query = (sql: string) => {
			const statement = query(sql);
			if (!sql.includes('from "change_log"') || !sql.includes('"site_id" !=')) return statement;
			return new Proxy(statement, {
				get(target, prop) {
					if (prop !== "all") return Reflect.get(target, prop);
					return (...params: unknown[]) => {
						starts.push(String(params[0]));
						// biome-ignore lint/suspicious/noExplicitAny: forwarding the spied call
						const rows = (target.all as any)(...params);
						afterRead?.();
						return rows;
					};
				},
			});
		};
		return starts;
	}

	it("does not walk the peer's own rows again on the next pass", () => {
		let tip = "";
		for (let i = 0; i < 3; i++) {
			tip = createChangeLogEntry(daemonDb, "users", `peer-${i}`, PEER, row(`peer-${i}`));
		}
		const starts = watchDrainReads();
		transport.drainUnsentChangelog();
		transport.drainUnsentChangelog();
		expect(frames).toHaveLength(0);
		// The first pass reads from last_sent; the second starts past the peer's rows.
		expect(starts).toHaveLength(2);
		expect(starts[1]).toBe(tip);

		writeFromOtherProcess("ctl-row");
		transport.drainUnsentChangelog();
		expect(pushedRowIds()).toEqual(["ctl-row"]);
	});

	it("still sends a row another process commits while a pass is reading", () => {
		createChangeLogEntry(daemonDb, "users", "peer-0", PEER, row("peer-0"));
		let wrote = false;
		watchDrainReads(() => {
			if (wrote) return;
			wrote = true;
			writeFromOtherProcess("mid-scan");
		});
		transport.drainUnsentChangelog();
		expect(frames).toHaveLength(0);
		transport.drainUnsentChangelog();
		expect(pushedRowIds()).toEqual(["mid-scan"]);
	});
});
