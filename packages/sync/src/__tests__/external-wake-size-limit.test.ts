/**
 * Piece 13 step 8 (R-ET37): an external wake's size on the wire. Measures what
 * each hop adds around the payload, and shows an oversized wake queued without
 * the builder settles its record on the starting host.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	beginDurableWorkTransfer,
	queueExternalWake,
	readExternalWakeSend,
	setDurableWorkEventBus,
} from "@bound/core";
import {
	EXTERNAL_WAKE_MAX_PAYLOAD_BYTES,
	SPOOL_TRANSFER_MAX_FRAME_BYTES,
	TypedEventEmitter,
} from "@bound/shared";
import { decodeFrame, type SpoolTransferPayload, WsMessageType } from "../ws-frames.js";
import { WsTransport, type WsTransportConfig } from "../ws-transport.js";

const KEY = new Uint8Array(32).fill(7);
const MIN_VERSION = "0.0.391";
const GATE = (hubSiteId: string | null) => ({ hubSiteId, minVersion: MIN_VERSION });

/** Text JSON escapes heavily, plus multi-byte UTF-8. */
const HEAVY = '"q" \\ b\n\t\u0001</x>&日本語🚆é';
/**
 * A wake payload whose serialized form is exactly `bytes` UTF-8 bytes, most of
 * it escape-heavy and non-ASCII text; the remainder is padded with ASCII.
 */
function wakePayloadOfBytes(bytes: number, heavyShare = 0.5): string {
	const shell = (varying: string) =>
		JSON.stringify({
			thread_id: "t-1",
			route_id: "route:agy:m",
			triggers: [{ message_id: "m-1" }],
			trigger_count: 1,
			repeated: { known: true, keys: [] },
			context: { history_sources: [], varying },
		});
	const unit = Buffer.byteLength(JSON.stringify(HEAVY), "utf8") - 2;
	const heavy = HEAVY.repeat(Math.floor((bytes * heavyShare) / unit));
	const rest = bytes - Buffer.byteLength(shell(heavy), "utf8");
	if (rest < 0) throw new Error("target below the shell size");
	const out = shell(heavy + "a".repeat(rest));
	expect(Buffer.byteLength(out, "utf8")).toBe(bytes);
	return out;
}

interface Node {
	siteId: string;
	db: Database;
	transport: WsTransport;
	bus: TypedEventEmitter;
	sent: Uint8Array[];
}

let nodes: Node[] = [];
afterEach(() => {
	setDurableWorkEventBus(null);
	for (const node of nodes) {
		node.transport.stop();
		node.db.close();
	}
	nodes = [];
});

function createNode(siteId: string, isHub = false, extra: Partial<WsTransportConfig> = {}): Node {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const bus = new TypedEventEmitter();
	const transport = new WsTransport({ db, siteId, eventBus: bus, isHub, ...extra });
	transport.start();
	const node = { siteId, db, transport, bus, sent: [] as Uint8Array[] };
	nodes.push(node);
	return node;
}

function knows(node: Node, ...siteIds: string[]): void {
	const now = new Date().toISOString();
	for (const siteId of siteIds)
		node.db.run(
			"INSERT INTO hosts (site_id, host_name, version, online_at, modified_at, deleted, work_spool_capable) VALUES (?, ?, ?, ?, ?, 0, 1)",
			[siteId, siteId, MIN_VERSION, now, now],
		);
}

function connect(node: Node, peerSiteId: string): void {
	node.transport.addPeer(
		peerSiteId,
		(frame) => {
			node.sent.push(frame);
			return true;
		},
		KEY,
	);
}

function act<T>(node: Node, fn: () => T): T {
	setDurableWorkEventBus(node.bus);
	try {
		return fn();
	} finally {
		setDurableWorkEventBus(null);
	}
}

function queue(node: Node, target: string, payload: string, hubSiteId: string | null): void {
	const ok = act(node, () =>
		queueExternalWake(
			node.db,
			{
				id: "wake-1",
				target_site_id: target,
				kind: "notify_wakeup",
				payload,
				idempotency_key: "notify:wake-1",
				expires_at: new Date(Date.now() + 60_000).toISOString(),
				source_site: node.siteId,
			},
			{ thread_id: "t-1", turn_kind: "message", owner_id: null },
			GATE(hubSiteId),
		),
	);
	expect(ok).toBe(true);
}

function transfers(node: Node): Array<{ bytes: number; payload: SpoolTransferPayload }> {
	return node.sent.flatMap((frame) => {
		const decoded = decodeFrame(frame, KEY);
		return decoded.ok && decoded.value.type === WsMessageType.SPOOL_TRANSFER
			? [{ bytes: frame.byteLength, payload: decoded.value.payload as SpoolTransferPayload }]
			: [];
	});
}

const durableState = (node: Node) =>
	(
		node.db.query("SELECT claim_state FROM durable_work WHERE id = 'wake-1'").get() as {
			claim_state: string;
		} | null
	)?.claim_state ?? null;

describe("external wake frame size on both hops (piece 13 step 8)", () => {
	it("adds a small, size-independent overhead on each hop and carries the payload byte-for-byte", () => {
		const overheads: number[] = [];
		for (const size of [64 * 1024, 4 * 1024 * 1024]) {
			const a = createNode("A");
			const hub = createNode("HUB", true);
			createNode("C");
			knows(a, "HUB", "C");
			knows(hub, "C");
			connect(a, "HUB");
			connect(hub, "A");
			connect(hub, "C");
			const payload = wakePayloadOfBytes(size);
			queue(a, "C", payload, "HUB");
			const [first] = transfers(a);
			if (!first) throw new Error("no frame from the starting host");
			act(hub, () => hub.transport.handleSpoolTransfer("A", first.payload));
			const [second] = transfers(hub);
			if (!second) throw new Error("no frame from the hub");
			for (const hop of [first, second]) {
				expect(JSON.stringify(hop.payload.entries[0]?.payload)).toBe(payload);
				overheads.push(hop.bytes - size);
			}
			for (const node of nodes.splice(0)) {
				node.transport.stop();
				node.db.close();
			}
		}
		// Bytes each hop adds: envelope + ids + token + timestamps + 41 crypto bytes.
		console.log(`external wake frame overhead per hop (bytes): ${overheads.join(", ")}`);
		for (const overhead of overheads) {
			expect(overhead).toBeGreaterThan(41);
			expect(overhead).toBeLessThan(2 * 1024);
		}
		expect(EXTERNAL_WAKE_MAX_PAYLOAD_BYTES + Math.max(...overheads)).toBeLessThan(
			SPOOL_TRANSFER_MAX_FRAME_BYTES,
		);
	});

	it("an oversized wake queued without the builder ends withdrawn; a resend ends uncertain", () => {
		const LIMIT = 256 * 1024;
		const a = createNode("A", false, {
			spoolTransferFrameBudgetBytes: 64 * 1024,
			spoolTransferMaxFrameBytes: LIMIT,
		});
		knows(a, "C");
		connect(a, "C");
		// Written-push path: the generation began in this call, no frame left.
		queue(a, "C", wakePayloadOfBytes(LIMIT), null);
		expect(transfers(a)).toEqual([]);
		expect(durableState(a)).toBe("dead_letter");
		expect(readExternalWakeSend(a.db, "wake-1")?.state).toBe("withdrawn");

		// A row already `transferring` when the drain starts is a resend: a frame
		// under its token may have left, so the record cannot be withdrawn.
		const b = createNode("B", false, {
			spoolTransferFrameBudgetBytes: 64 * 1024,
			spoolTransferMaxFrameBytes: LIMIT,
		});
		knows(b, "C");
		queue(b, "C", wakePayloadOfBytes(LIMIT), null);
		expect(beginDurableWorkTransfer(b.db, "wake-1")).toBeTruthy();
		connect(b, "C");
		b.transport.drainDurableWorkSpool("C", "reconnect");
		expect(transfers(b)).toEqual([]);
		expect(durableState(b)).toBe("dead_letter");
		expect(readExternalWakeSend(b.db, "wake-1")?.state).toBe("uncertain");
	});

	it("an oversized wake begun by a drain (not a resend) ends withdrawn", () => {
		const LIMIT = 256 * 1024;
		const a = createNode("A", false, {
			spoolTransferFrameBudgetBytes: 64 * 1024,
			spoolTransferMaxFrameBytes: LIMIT,
		});
		knows(a, "C");
		// No peer yet: the push finds nothing to send to and the row stays queued.
		queue(a, "C", wakePayloadOfBytes(LIMIT), null);
		expect(readExternalWakeSend(a.db, "wake-1")?.state).toBe("queued");
		connect(a, "C");
		a.transport.drainDurableWorkSpool("C", "reconnect");
		expect(transfers(a)).toEqual([]);
		expect(durableState(a)).toBe("dead_letter");
		expect(readExternalWakeSend(a.db, "wake-1")?.state).toBe("withdrawn");
	});
});
