/**
 * Host-name allowlist for the bms_bash guest's network (#551).
 *
 * The kernel runs on a worker thread (the watchdog relies on it), and worker
 * mode accepts only a plain-data `net` spec: a `policyBackend()` object cannot
 * cross to the worker. The guest is therefore booted with unkernel's `wisp`
 * backend pointed at this relay, a loopback-only WebSocket server on the
 * owner thread that speaks Wisp v1.
 *
 * Wisp carries the host *name*: the guest's DNS lookups are answered inside
 * the worker with placeholder addresses, and each TCP stream's CONNECT names
 * the host the guest looked up. The relay checks that name against the
 * allowlist and, when it matches, dials that same name itself, so the
 * connection always goes where the check said (no SNI or Host header to
 * spoof). Raw IPv4 connects carry the address string and match only an IPv4
 * entry. UDP streams are refused. Matching is by host name only; ports are
 * not restricted, and URLs, methods, and headers are never inspected.
 *
 * Internal routes (#615) map one `(name, port)` pair the guest dials, such as
 * `bound:80`, to a fixed loopback target on this host. They are checked before
 * the allowlist and match only their exact name and port, so `http://bound`
 * stays reachable under an empty external allowlist (a jailed guest) while
 * `bound` on any other port is refused. `allowAll` admits every external name
 * (an unrestricted guest that still needs the internal routes).
 *
 * The server binds 127.0.0.1 on an ephemeral port and accepts upgrades only on
 * a random per-relay path, so another local process cannot use it as a proxy
 * without reading this process's memory.
 */

import type { Server, ServerWebSocket, Socket } from "bun";

const TYPE_CONNECT = 1;
const TYPE_DATA = 2;
const TYPE_CONTINUE = 3;
const TYPE_CLOSE = 4;
const STREAM_TCP = 1;

const CLOSE_VOLUNTARY = 0x02;
const CLOSE_NETWORK_ERROR = 0x03;
const CLOSE_INVALID_INFO = 0x41;
const CLOSE_REFUSED = 0x44;
const CLOSE_BLOCKED = 0x48;

/** Packets a stream may send before the relay grants more (Wisp CONTINUE). */
const STREAM_CREDIT = 128;

/** Lower-case, no trailing dot: the form allowlist entries and names compare in. */
export function normalizeHostName(name: string): string {
	return name.trim().toLowerCase().replace(/\.$/, "");
}

/**
 * Whether `name` is on `allowedHosts`. An entry matches the identical name;
 * a `*.example.com` entry matches every subdomain of `example.com` but not
 * `example.com` itself.
 */
export function isHostAllowed(name: string, allowedHosts: readonly string[]): boolean {
	const host = normalizeHostName(name);
	if (host.length === 0) return false;
	for (const raw of allowedHosts) {
		const entry = normalizeHostName(raw);
		if (entry.startsWith("*.")) {
			const suffix = entry.slice(1);
			if (host.endsWith(suffix) && host.length > suffix.length) return true;
		} else if (host === entry) {
			return true;
		}
	}
	return false;
}

/** A guest-visible `(host, port)` the relay serves from a fixed host-side target. */
export interface HostRelayInternalRoute {
	/** The name the guest dials (e.g. `bound`), matched after normalization. */
	readonly host: string;
	/** The guest-side port (e.g. `80`); any other port on `host` is refused. */
	readonly port: number;
	/** Where the relay dials instead (a loopback listener). */
	readonly target: { readonly host: string; readonly port: number };
}

export interface HostAllowlistRelayOptions {
	allowedHosts: readonly string[];
	/** Admit every external name (the allowlist is ignored). Default false. */
	allowAll?: boolean;
	/** Fixed `(name, port)` routes checked before the allowlist (#615). */
	internalRoutes?: readonly HostRelayInternalRoute[];
	/** Where an allowed `(host, port)` is dialed; defaults to the same pair (tests). */
	dial?: (host: string, port: number) => { host: string; port: number };
	/** Called for each refused connect, with the requested name and port. */
	onBlocked?: (host: string, port: number) => void;
}

export interface HostAllowlistRelay {
	/** The `ws://127.0.0.1:<port>/<token>` URL a wisp backend connects to. */
	readonly url: string;
	readonly allowedHosts: readonly string[];
	/** Stop accepting and close every relayed connection. */
	close(): void;
}

interface RelayStream {
	socket: Socket<undefined> | null;
	/** Bytes the guest sent before the outbound socket opened, or the socket would not take. */
	queue: Uint8Array[];
	received: number;
	closed: boolean;
}

interface Session {
	streams: Map<number, RelayStream>;
}

function packet(type: number, id: number, payload?: Uint8Array): Uint8Array {
	const out = new Uint8Array(5 + (payload?.length ?? 0));
	out[0] = type;
	new DataView(out.buffer).setUint32(1, id, true);
	if (payload) out.set(payload, 5);
	return out;
}

function continuePacket(id: number, credit: number): Uint8Array {
	const payload = new Uint8Array(4);
	new DataView(payload.buffer).setUint32(0, credit, true);
	return packet(TYPE_CONTINUE, id, payload);
}

export function startHostAllowlistRelay(options: HostAllowlistRelayOptions): HostAllowlistRelay {
	const allowedHosts = Object.freeze(options.allowedHosts.map(normalizeHostName));
	const allowAll = options.allowAll === true;
	const internalRoutes = (options.internalRoutes ?? []).map((route) => ({
		host: normalizeHostName(route.host),
		port: route.port,
		target: { host: route.target.host, port: route.target.port },
	}));
	const internalNames = new Set(internalRoutes.map((route) => route.host));
	const dial = options.dial ?? ((host: string, port: number) => ({ host, port }));
	const token = crypto.randomUUID();
	const sessions = new Set<ServerWebSocket<Session>>();
	const decoder = new TextDecoder();

	function sendClose(ws: ServerWebSocket<Session>, id: number, reason: number): void {
		ws.send(packet(TYPE_CLOSE, id, Uint8Array.of(reason)));
	}

	function dropStream(ws: ServerWebSocket<Session>, id: number, reason: number | null): void {
		const stream = ws.data.streams.get(id);
		if (!stream || stream.closed) return;
		stream.closed = true;
		ws.data.streams.delete(id);
		stream.socket?.end();
		if (reason !== null) sendClose(ws, id, reason);
	}

	/** Write queued guest bytes; grant more credit once the queue is empty. */
	function flush(ws: ServerWebSocket<Session>, id: number, stream: RelayStream): void {
		const socket = stream.socket;
		if (!socket || stream.closed) return;
		while (stream.queue.length > 0) {
			const head = stream.queue[0] as Uint8Array;
			const written = socket.write(head);
			if (written < head.length) {
				stream.queue[0] = head.subarray(Math.max(0, written));
				return;
			}
			stream.queue.shift();
		}
		if (stream.received >= STREAM_CREDIT / 2) {
			stream.received = 0;
			ws.send(continuePacket(id, STREAM_CREDIT));
		}
	}

	function onConnect(ws: ServerWebSocket<Session>, id: number, payload: Uint8Array): void {
		if (payload.length < 3 || ws.data.streams.has(id) || id === 0) {
			sendClose(ws, id, CLOSE_INVALID_INFO);
			return;
		}
		const streamType = payload[0];
		const port = new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint16(
			1,
			true,
		);
		const host = normalizeHostName(decoder.decode(payload.subarray(3)));
		if (streamType !== STREAM_TCP) {
			sendClose(ws, id, CLOSE_INVALID_INFO);
			return;
		}
		const internal = internalRoutes.find((route) => route.host === host && route.port === port);
		// An internal name is never dialed externally: off its route's port it is refused.
		const allowed =
			internal !== undefined ||
			(!internalNames.has(host) && (allowAll || isHostAllowed(host, allowedHosts)));
		if (!allowed) {
			options.onBlocked?.(host, port);
			sendClose(ws, id, CLOSE_BLOCKED);
			return;
		}
		const stream: RelayStream = { socket: null, queue: [], received: 0, closed: false };
		ws.data.streams.set(id, stream);
		const target = internal ? internal.target : dial(host, port);
		Bun.connect<undefined>({
			hostname: target.host,
			port: target.port,
			socket: {
				open(socket) {
					if (stream.closed) {
						socket.end();
						return;
					}
					stream.socket = socket;
					flush(ws, id, stream);
				},
				data(_socket, data) {
					if (!stream.closed) ws.send(packet(TYPE_DATA, id, data));
				},
				drain() {
					flush(ws, id, stream);
				},
				close() {
					dropStream(ws, id, CLOSE_VOLUNTARY);
				},
				error() {
					dropStream(ws, id, CLOSE_NETWORK_ERROR);
				},
				connectError() {
					dropStream(ws, id, CLOSE_REFUSED);
				},
			},
		}).catch(() => dropStream(ws, id, CLOSE_REFUSED));
	}

	function onPacket(ws: ServerWebSocket<Session>, message: Uint8Array): void {
		if (message.length < 5) return;
		const type = message[0];
		const id = new DataView(message.buffer, message.byteOffset, message.byteLength).getUint32(
			1,
			true,
		);
		const payload = message.subarray(5);
		if (type === TYPE_CONNECT) {
			onConnect(ws, id, payload);
			return;
		}
		const stream = ws.data.streams.get(id);
		if (!stream) return;
		if (type === TYPE_DATA) {
			stream.received++;
			stream.queue.push(payload.slice());
			flush(ws, id, stream);
		} else if (type === TYPE_CLOSE) {
			dropStream(ws, id, null);
		}
	}

	const server: Server<Session> = Bun.serve<Session>({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req, srv) {
			if (new URL(req.url).pathname !== `/${token}`) {
				return new Response("Not Found", { status: 404 });
			}
			if (srv.upgrade(req, { data: { streams: new Map() } })) return undefined;
			return new Response("Upgrade Required", { status: 426 });
		},
		websocket: {
			open(ws) {
				sessions.add(ws);
				ws.send(continuePacket(0, STREAM_CREDIT));
			},
			message(ws, message) {
				if (typeof message === "string") return;
				onPacket(ws, new Uint8Array(message.buffer, message.byteOffset, message.byteLength));
			},
			close(ws) {
				sessions.delete(ws);
				for (const id of [...ws.data.streams.keys()]) dropStream(ws, id, null);
			},
		},
	});

	return {
		url: `ws://127.0.0.1:${server.port}/${token}`,
		allowedHosts,
		close() {
			for (const ws of sessions) {
				for (const id of [...ws.data.streams.keys()]) dropStream(ws, id, null);
				ws.close();
			}
			sessions.clear();
			server.stop(true);
		},
	};
}
