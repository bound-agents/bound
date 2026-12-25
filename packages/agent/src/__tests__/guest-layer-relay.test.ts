import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema } from "@bound/core";
import { fetchGuestLayer, GuestLayerStore } from "@bound/sandbox";
import type { Logger, TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
// Test-only: build a manifest the way a capture would.
import {
	GUEST_LAYER_FORMAT_VERSION,
	type LayerEntry,
	serializeManifest,
} from "../../../sandbox/src/unkernel/guest-layer/manifest";
import {
	emptyGuestLayerState,
	writeGuestLayerState,
} from "../../../sandbox/src/unkernel/guest-layer/state";
import { createGuestLayerRelayReader } from "../guest-layer-relay.js";
import type { MCPClient } from "../mcp-client.js";
import { RelayProcessor } from "../relay-processor.js";

const LOCAL = "site-a";
const PEER = "site-b";
const logger: Logger = {
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {},
	isLevelEnabled: () => false,
};
const eventBus = (): TypedEventEmitter => new (require("@bound/shared").TypedEventEmitter)();

let db: Database;
const dirs: string[] = [];

function addHost(siteId: string, name: string, version: string): void {
	const now = new Date().toISOString();
	db.run(
		`INSERT OR REPLACE INTO hosts (site_id, host_name, version, online_at, modified_at, work_spool_capable, deleted)
		 VALUES (?, ?, ?, ?, ?, 1, 0)`,
		[siteId, name, version, now, now],
	);
}

function store(): GuestLayerStore {
	const d = mkdtempSync(join(tmpdir(), "guest-layer-relay-"));
	dirs.push(d);
	return new GuestLayerStore(d);
}

function originStore(): { s: GuestLayerStore; manifest: string; objects: string[] } {
	const s = store();
	const sizes = [900_000, 12, 50_000];
	const entries: LayerEntry[] = sizes.map((n, i) => {
		const data = new Uint8Array(n).map((_, j) => (j * 7 + i) & 0xff);
		return {
			path: `opt/f${i}`,
			type: "file",
			mode: 0o644,
			uid: 0,
			gid: 0,
			mtime: 1,
			size: n,
			hash: s.putBytes(data),
		};
	});
	const manifest = s.putBytes(
		serializeManifest({
			v: GUEST_LAYER_FORMAT_VERSION,
			distro: "alpine",
			arch: "aarch64",
			image: "1",
			entries,
		}),
	);
	writeGuestLayerState(s, { ...emptyGuestLayerState("alpine"), published: manifest });
	return { s, manifest, objects: entries.map((e) => (e.type === "file" ? e.hash : "")) };
}

function peerProcessor(s: GuestLayerStore): RelayProcessor {
	const p = new RelayProcessor(db, PEER, new Map<string, MCPClient>(), null, logger, eventBus());
	p.setGuestLayerStore(s);
	return p;
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	addHost(LOCAL, "mac", "0.0.342");
	addHost(PEER, "winbox", "0.0.342");
});

afterEach(() => {
	db.close();
	for (const d of dirs.splice(0)) cleanupTmpDirSync(d);
});

describe("guest_layer_read relay (#817)", () => {
	it("transfers a layer between two hosts with an interruption partway, then resumes", async () => {
		const { s: src, manifest, objects } = originStore();
		const dst = store();
		let handle = peerProcessor(src).start(10);
		const relay = createGuestLayerRelayReader(
			{ db, siteId: LOCAL, topologyRole: "hub", timeoutMs: 400, pollIntervalMs: 10 },
			PEER,
		);
		// The origin daemon goes away after three answers (mid big object).
		let answers = 0;
		const first = await fetchGuestLayer({
			store: dst,
			manifest,
			concurrency: 1,
			bytesPerSecond: Number.POSITIVE_INFINITY,
			read: async (req) => {
				const r = await relay(req);
				if (++answers === 3) handle.stop();
				return r;
			},
		});
		expect(first.state).toBe("offline");
		expect(first.missing).toBeGreaterThan(0);
		expect(readdirSync(dst.objectsDir).some((n) => n.endsWith(".part"))).toBe(true);

		// Origin back (a fresh processor, as after a restart); the receiver store is reopened too.
		handle = peerProcessor(src).start(10);
		try {
			const resumed = new GuestLayerStore(dst.root);
			const second = await fetchGuestLayer({
				store: resumed,
				manifest,
				read: relay,
				bytesPerSecond: Number.POSITIVE_INFINITY,
			});
			expect(second).toMatchObject({ state: "complete", missing: 0, objects: 3 });
			expect(second.bytes).toBeLessThan(900_000 + 12 + 50_000);
			for (const h of objects) expect(resumed.has(h)).toBe(true);
		} finally {
			handle.stop();
		}
	});

	it("refuses an object no held manifest names", async () => {
		const { s: src, manifest } = originStore();
		const stray = src.putBytes("secret not in a manifest");
		const handle = peerProcessor(src).start(10);
		try {
			const relay = createGuestLayerRelayReader(
				{ db, siteId: LOCAL, topologyRole: "hub", timeoutMs: 2000, pollIntervalMs: 10 },
				PEER,
			);
			await expect(relay({ manifest, hash: stray, offset: 0, length: 10 })).rejects.toThrow(
				/not part of guest layer manifest/,
			);
		} finally {
			handle.stop();
		}
	});

	it("never sends the request to a peer that predates it", async () => {
		addHost(PEER, "winbox", "0.0.333");
		const { manifest } = originStore();
		const st = await fetchGuestLayer({
			store: store(),
			manifest,
			read: createGuestLayerRelayReader({ db, siteId: LOCAL, topologyRole: "hub" }, PEER),
		});
		expect(st.state).toBe("unsupported");
		expect(st.error).toContain("0.0.333");
		const n = db
			.query("SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'guest_layer_read'")
			.get() as { n: number };
		expect(n.n).toBe(0);
	});

	it("never sends the request to a peer whose version is unknown", async () => {
		addHost(PEER, "oldbox", "");
		const { manifest } = originStore();
		const st = await fetchGuestLayer({
			store: store(),
			manifest,
			read: createGuestLayerRelayReader({ db, siteId: LOCAL, topologyRole: "hub" }, PEER),
		});
		expect(st.state).toBe("unsupported");
		expect(st.error).toContain("version unknown");
		const n = db
			.query("SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'guest_layer_read'")
			.get() as { n: number };
		expect(n.n).toBe(0);
	});
});
