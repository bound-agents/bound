import { afterEach, describe, expect, test } from "bun:test";
import { networkInterfaces } from "node:os";
import type { Socket, TCPSocketListener } from "bun";
import { wispBackend } from "unkernel";
import {
	type HostAllowlistRelay,
	isHostAllowed,
	normalizeHostName,
	startHostAllowlistRelay,
} from "../unkernel/host-allowlist-relay";

/** A documentation-range (TEST-NET-3) answer the fake resolver gives by default. */
const PUBLIC = "203.0.113.9";

describe("isHostAllowed (#551)", () => {
	test("exact names match case- and trailing-dot-insensitively", () => {
		expect(isHostAllowed("API.GitHub.com.", ["api.github.com"])).toBe(true);
		expect(isHostAllowed("github.com", ["api.github.com"])).toBe(false);
		expect(normalizeHostName(" Example.COM. ")).toBe("example.com");
	});

	test("*. wildcards match subdomains but not the apex or lookalikes", () => {
		const hosts = ["*.githubusercontent.com"];
		expect(isHostAllowed("raw.githubusercontent.com", hosts)).toBe(true);
		expect(isHostAllowed("a.b.githubusercontent.com", hosts)).toBe(true);
		expect(isHostAllowed("githubusercontent.com", hosts)).toBe(false);
		expect(isHostAllowed("evilgithubusercontent.com", hosts)).toBe(false);
	});

	test("an IPv4 connect matches only an IPv4 entry; empty never matches", () => {
		expect(isHostAllowed("10.0.0.5", ["10.0.0.5"])).toBe(true);
		expect(isHostAllowed("10.0.0.5", ["*.example.com"])).toBe(false);
		expect(isHostAllowed("", ["*.example.com"])).toBe(false);
	});
});

type Ev = {
	connected: boolean;
	data: string;
	closed: Promise<Error | null>;
};

function events(): { ev: Ev; handlers: Parameters<ReturnType<typeof wispBackend>["connect"]>[1] } {
	let resolveClose!: (e: Error | null) => void;
	const ev: Ev = {
		connected: false,
		data: "",
		closed: new Promise((r) => {
			resolveClose = r;
		}),
	};
	return {
		ev,
		handlers: {
			onConnect: () => {
				ev.connected = true;
			},
			onData: (d: Uint8Array) => {
				ev.data += new TextDecoder().decode(d);
			},
			onEnd: () => {},
			onDrain: () => {},
			onClose: (e: Error | null) => resolveClose(e),
		},
	};
}

async function until(predicate: () => boolean, ms = 5_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("timed out");
		await Bun.sleep(10);
	}
}

describe("host allowlist relay over unkernel's wisp client (#551)", () => {
	let echo: TCPSocketListener<undefined> | undefined;
	let relay: HostAllowlistRelay | undefined;
	let backend: ReturnType<typeof wispBackend> | undefined;
	afterEach(() => {
		backend?.close();
		relay?.close();
		echo?.stop(true);
		backend = relay = echo = undefined;
	});

	function setup(
		allowedHosts: string[],
		extra: {
			allowAll?: boolean;
			answers?: Record<string, string[]>;
			isRefusedAddress?: (address: string) => boolean;
			resolve?: (host: string) => Promise<readonly string[]>;
			connectDeadlineMs?: number;
			connect?: typeof Bun.connect<undefined>;
		} = {},
	) {
		const dialed: string[] = [];
		const blocked: string[] = [];
		const lookups: string[] = [];
		echo = Bun.listen<undefined>({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				data(socket: Socket<undefined>, data) {
					socket.write(`echo:${new TextDecoder().decode(data)}`);
				},
			},
		});
		const echoPort = echo.port;
		relay = startHostAllowlistRelay({
			allowedHosts,
			...(extra.allowAll && { allowAll: true }),
			...(extra.isRefusedAddress && { isRefusedAddress: extra.isRefusedAddress }),
			connectDeadlineMs: extra.connectDeadlineMs,
			connect: extra.connect,
			resolve: async (host) => {
				lookups.push(host);
				return extra.resolve ? extra.resolve(host) : (extra.answers?.[host] ?? [PUBLIC]);
			},
			dial: (host, port, address) => {
				dialed.push(`${host}:${port}@${address}`);
				return { host: "127.0.0.1", port: echoPort };
			},
			onBlocked: (host, port) => blocked.push(`${host}:${port}`),
		});
		backend = wispBackend(relay.url);
		return { dialed, blocked, lookups, backend };
	}

	test("an allowed name connects and dials the checked address; data flows both ways", async () => {
		const { dialed, backend } = setup(["Echo.Test"]);
		const { ev, handlers } = events();
		const conn = backend.connect({ host: "echo.test", port: 443 }, handlers);
		conn.write(new TextEncoder().encode("ping"));
		await until(() => ev.data === "echo:ping");
		expect(ev.connected).toBe(true);
		expect(dialed).toEqual([`echo.test:443@${PUBLIC}`]);
		conn.destroy();
	});

	test("a name looked up through the backend is checked by that name", async () => {
		const { dialed, backend } = setup(["*.allowed.test"]);
		const [ip] = await backend.lookup("api.allowed.test");
		const { ev, handlers } = events();
		const conn = backend.connect({ host: ip as string, port: 80 }, handlers);
		conn.write(new TextEncoder().encode("x"));
		await until(() => ev.data === "echo:x");
		expect(dialed).toEqual([`api.allowed.test:80@${PUBLIC}`]);
		conn.destroy();
	});

	test("a name off the list is refused without dialing", async () => {
		const { dialed, blocked, backend } = setup(["echo.test"]);
		const { ev, handlers } = events();
		backend.connect({ host: "evil.test", port: 443 }, handlers);
		const error = await ev.closed;
		expect(error?.message).toContain("blocked by the proxy");
		expect(blocked).toEqual(["evil.test:443"]);
		expect(dialed).toEqual([]);
	});

	async function refusal(backend: ReturnType<typeof wispBackend>, host: string, port = 3001) {
		const { ev, handlers } = events();
		backend.connect({ host, port }, handlers);
		return (await ev.closed)?.message ?? "";
	}

	test("an open guest cannot reach a name that resolves to host loopback, in any form", async () => {
		const answers = {
			"v4.rebind.test": ["127.0.0.1"],
			"v4b.rebind.test": ["127.8.9.10"],
			"v6.rebind.test": ["::1"],
			"mapped.rebind.test": ["::ffff:127.0.0.1"],
			"any.rebind.test": ["0.0.0.0"],
			"any6.rebind.test": ["::"],
			// One host-local answer among public ones still refuses the name.
			"mixed.rebind.test": [PUBLIC, "127.0.0.1"],
		};
		const { dialed, blocked, backend } = setup([], { allowAll: true, answers });
		for (const host of Object.keys(answers)) {
			expect(await refusal(backend, host)).toContain("blocked by the proxy");
		}
		expect(blocked).toEqual(Object.keys(answers).map((host) => `${host}:3001`));
		expect(dialed).toEqual([]);
	});

	test("raw host-local IP connects are refused without a lookup, even when allowlisted", async () => {
		const { dialed, lookups, backend } = setup(["127.0.0.1"], { allowAll: true });
		for (const host of ["127.0.0.1", "0.0.0.0"]) {
			expect(await refusal(backend, host)).toContain("blocked by the proxy");
		}
		expect(lookups).toEqual([]);
		expect(dialed).toEqual([]);
	});

	test("the host's own interface addresses are refused through the guard seam", async () => {
		const own = "192.0.2.7";
		const { dialed, backend } = setup([], {
			allowAll: true,
			answers: { "self.test": [own] },
			isRefusedAddress: (address) => address === own,
		});
		expect(await refusal(backend, "self.test")).toContain("blocked by the proxy");
		expect(dialed).toEqual([]);
	});

	test("each connect resolves once and dials that answer, so rebinding cannot swap it", async () => {
		let calls = 0;
		const answers: Record<string, string[]> = {};
		const { dialed, lookups, backend } = setup([], { allowAll: true, answers });
		// First answer public, any later answer loopback: only one lookup happens.
		Object.defineProperty(answers, "flip.test", {
			get: () => (calls++ === 0 ? [PUBLIC] : ["127.0.0.1"]),
		});
		const { ev, handlers } = events();
		const conn = backend.connect({ host: "flip.test", port: 80 }, handlers);
		conn.write(new TextEncoder().encode("y"));
		await until(() => ev.data === "echo:y");
		expect(lookups).toEqual(["flip.test"]);
		expect(dialed).toEqual([`flip.test:80@${PUBLIC}`]);
		conn.destroy();
	});

	test("private LAN answers stay reachable from an open guest", async () => {
		const { dialed, backend } = setup([], {
			allowAll: true,
			answers: { "nas.test": ["192.168.1.20"] },
			isRefusedAddress: () => false,
		});
		const { ev, handlers } = events();
		const conn = backend.connect({ host: "nas.test", port: 445 }, handlers);
		conn.write(new TextEncoder().encode("z"));
		await until(() => ev.data === "echo:z");
		expect(dialed).toEqual(["nas.test:445@192.168.1.20"]);
		conn.destroy();
	});

	test("a name that does not resolve closes as unreachable", async () => {
		const { dialed, backend } = setup([], { allowAll: true, answers: { "nx.test": [] } });
		expect(await refusal(backend, "nx.test")).toContain("host unreachable");
		expect(dialed).toEqual([]);
	});

	test("with the real resolver and guard, localhost and own-interface addresses never reach a host listener", async () => {
		const hits: string[] = [];
		const web = Bun.serve({
			hostname: "0.0.0.0",
			port: 0,
			fetch: (req) => {
				hits.push(new URL(req.url).pathname);
				return new Response("web-api");
			},
		});
		try {
			relay = startHostAllowlistRelay({ allowedHosts: [], allowAll: true });
			backend = wispBackend(relay.url);
			const own = Object.values(networkInterfaces())
				.flatMap((entries) => entries ?? [])
				.filter((entry) => entry.family === "IPv4" && !entry.internal)
				.map((entry) => entry.address);
			for (const host of ["localhost", "127.0.0.1", "0.0.0.0", ...own]) {
				expect(await refusal(backend, host, web.port as number)).toContain("blocked by the proxy");
			}
			expect(hits).toEqual([]);
		} finally {
			web.stop(true);
		}
	});

	/** A loopback port with no listener: dialing it is refused immediately. */
	function closedPort(): number {
		const probe = Bun.listen<undefined>({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
		const port = probe.port;
		probe.stop(true);
		return port;
	}

	function setupFallback(answers: string[], deadAddresses: string[], connectTimeoutMs = 5_000) {
		const dialed: string[] = [];
		const lookups: string[] = [];
		echo = Bun.listen<undefined>({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				data(socket: Socket<undefined>, data) {
					socket.write(`echo:${new TextDecoder().decode(data)}`);
				},
			},
		});
		const echoPort = echo.port;
		const dead = closedPort();
		relay = startHostAllowlistRelay({
			allowedHosts: [],
			allowAll: true,
			connectTimeoutMs,
			isRefusedAddress: () => false,
			resolve: async (host) => {
				lookups.push(host);
				return answers;
			},
			dial: (_host, _port, address) => {
				dialed.push(address);
				if (address === "192.0.2.1") return { host: "192.0.2.1", port: 9 };
				return { host: "127.0.0.1", port: deadAddresses.includes(address) ? dead : echoPort };
			},
		});
		backend = wispBackend(relay.url);
		return { dialed, lookups, backend };
	}

	test("a refused first address falls back to the next checked one, with one lookup", async () => {
		const { dialed, lookups, backend } = setupFallback([PUBLIC, "203.0.113.10"], [PUBLIC]);
		const { ev, handlers } = events();
		const conn = backend.connect({ host: "multi.test", port: 443 }, handlers);
		conn.write(new TextEncoder().encode("hi"));
		await until(() => ev.data === "echo:hi");
		expect(dialed).toEqual([PUBLIC, "203.0.113.10"]);
		expect(lookups).toEqual(["multi.test"]);
		conn.destroy();
	});

	test("an address that does not connect within the timeout falls back to the next", async () => {
		// 192.0.2.1 (TEST-NET-1) never answers on port 9: it either hangs until the
		// connect timeout or fails at once; both paths must reach the next address.
		const { dialed, backend } = setupFallback(["192.0.2.1", PUBLIC], [], 300);
		const { ev, handlers } = events();
		const conn = backend.connect({ host: "slow.test", port: 443 }, handlers);
		conn.write(new TextEncoder().encode("late"));
		await until(() => ev.data === "echo:late");
		expect(dialed).toEqual(["192.0.2.1", PUBLIC]);
		conn.destroy();
	});

	test("when every checked address fails the stream closes as refused", async () => {
		const { dialed, backend } = setupFallback([PUBLIC, "203.0.113.10"], [PUBLIC, "203.0.113.10"]);
		expect(await refusal(backend, "down.test", 443)).toContain("connection refused");
		expect(dialed).toEqual([PUBLIC, "203.0.113.10"]);
	});

	const manyAnswers = Array.from({ length: 20 }, (_, i) => `203.0.113.${i + 1}`);

	test("caps the number of checked addresses dialed even when they fail immediately", async () => {
		const { dialed, lookups, backend } = setupFallback(manyAnswers, manyAnswers);
		expect(await refusal(backend, "many.test", 443)).toContain("connection refused");
		expect(lookups).toEqual(["many.test"]);
		expect(dialed).toEqual(manyAnswers.slice(0, 4));
	});

	test("a host-local answer beyond the dial cap still blocks the whole name", async () => {
		const { dialed, backend } = setup([], {
			allowAll: true,
			answers: { "late-loop.test": [...manyAnswers, "::1"] },
		});
		expect(await refusal(backend, "late-loop.test")).toContain("blocked by the proxy");
		expect(dialed).toEqual([]);
	});

	test("a pending DNS lookup expires without dialing, even if it later resolves", async () => {
		const dns = Promise.withResolvers<readonly string[]>();
		const { dialed, lookups, backend } = setup(["slow.test"], {
			resolve: () => dns.promise,
			connectDeadlineMs: 100,
		});
		expect(await refusal(backend, "slow.test")).toContain("host unreachable");
		expect(lookups).toEqual(["slow.test"]);
		dns.resolve([PUBLIC]);
		await Bun.sleep(0);
		expect(dialed).toEqual([]);
	}, 2_000);

	for (const ending of ["deadline", "guest close", "relay close"] as const) {
		test(`terminates a TCP socket that opens after ${ending}`, async () => {
			const release = Promise.withResolvers<void>();
			const started = Promise.withResolvers<void>();
			const socketClosed = Promise.withResolvers<void>();
			const { backend, dialed } = setup(["slow.test"], {
				answers: { "slow.test": manyAnswers },
				connectDeadlineMs: ending === "deadline" ? 150 : 5_000,
				connect: async (options) => {
					started.resolve();
					await release.promise;
					return Bun.connect<undefined>({
						...options,
						socket: {
							...options.socket,
							close(socket, error) {
								options.socket.close?.(socket, error);
								socketClosed.resolve();
							},
						},
					});
				},
			});
			const { ev, handlers } = events();
			const conn = backend.connect({ host: "slow.test", port: 443 }, handlers);
			conn.write(new TextEncoder().encode("must not reach the socket"));
			await started.promise;
			if (ending === "deadline") {
				expect((await ev.closed)?.message).toContain("host unreachable");
			} else if (ending === "guest close") {
				conn.destroy();
				// Send another CONNECT on the same WebSocket as a barrier for CLOSE.
				expect(await refusal(backend, "barrier.test")).toContain("blocked by the proxy");
			} else {
				relay?.close();
				relay = undefined;
			}
			release.resolve();
			await socketClosed.promise;
			expect(dialed).toEqual([`slow.test:443@${manyAnswers[0]}`]);
			expect(ev.data).toBe("");
		}, 2_000);
	}

	test("checked addresses are dialed in canonical form, never as the guest spelled them", async () => {
		const { dialed, lookups, backend } = setup(["012.0.0.5"], {
			allowAll: true,
			answers: {
				"spell.test": ["::FFFF:203.0.113.9", "203.0.113.9", "2001:DB8:0:0::0A"],
				"word.test": ["not-an-address"],
			},
			isRefusedAddress: () => false,
		});
		// A leading-zero literal is decimal 12.0.0.5 to the guard, so it must be
		// dialed as 12.0.0.5, not left for a dialer to read as octal 10.0.0.5.
		const raw = events();
		const rawConn = backend.connect({ host: "012.0.0.5", port: 80 }, raw.handlers);
		rawConn.write(new TextEncoder().encode("o"));
		await until(() => raw.ev.data === "echo:o");
		expect(dialed).toEqual(["012.0.0.5:80@12.0.0.5"]);
		expect(lookups).toEqual([]);
		rawConn.destroy();

		// Answers are canonicalized and de-duplicated; the first one connects.
		const named = events();
		const namedConn = backend.connect({ host: "spell.test", port: 443 }, named.handlers);
		namedConn.write(new TextEncoder().encode("s"));
		await until(() => named.ev.data === "echo:s");
		expect(dialed.slice(1)).toEqual([`spell.test:443@${PUBLIC}`]);
		namedConn.destroy();

		// An answer that is not an IP literal is refused, never handed to a resolver.
		expect(await refusal(backend, "word.test")).toContain("blocked by the proxy");
		expect(dialed).toHaveLength(2);
	});

	test("UDP flows are refused", async () => {
		const { dialed, backend } = setup(["echo.test"]);
		const closed = new Promise<Error | null>((resolve) => {
			backend.udp(
				{ host: "echo.test", port: 53 },
				{ onMessage: () => {}, onClose: (e: Error | null) => resolve(e) },
			);
		});
		expect((await closed)?.message).toContain("invalid info");
		expect(dialed).toEqual([]);
	});

	test("the relay rejects WebSocket upgrades off its random path", async () => {
		setup(["echo.test"]);
		const base = (relay as HostAllowlistRelay).url.replace(/^ws/, "http").replace(/\/[^/]+$/, "");
		const res = await fetch(`${base}/not-the-token`);
		expect(res.status).toBe(404);
		expect((relay as HostAllowlistRelay).url.startsWith("ws://127.0.0.1:")).toBe(true);
	});

	function setupInternal(options: { allowedHosts: string[]; allowAll?: boolean }) {
		const dialed: string[] = [];
		const blocked: string[] = [];
		echo = Bun.listen<undefined>({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				data(socket: Socket<undefined>, data) {
					socket.write(`internal:${new TextDecoder().decode(data)}`);
				},
			},
		});
		const echoPort = echo.port;
		relay = startHostAllowlistRelay({
			...options,
			internalRoutes: [{ host: "Bound", port: 80, target: { host: "127.0.0.1", port: echoPort } }],
			resolve: async () => [PUBLIC],
			dial: (host, port) => {
				dialed.push(`${host}:${port}`);
				return { host: "127.0.0.1", port: echoPort };
			},
			onBlocked: (host, port) => blocked.push(`${host}:${port}`),
		});
		backend = wispBackend(relay.url);
		return { dialed, blocked, backend };
	}

	test("an internal route reaches its target under an empty allowlist without dialing externally (#615)", async () => {
		const { dialed, blocked, backend } = setupInternal({ allowedHosts: [] });
		const { ev, handlers } = events();
		const conn = backend.connect({ host: "bound", port: 80 }, handlers);
		conn.write(new TextEncoder().encode("ping"));
		await until(() => ev.data === "internal:ping");
		expect(dialed).toEqual([]);
		expect(blocked).toEqual([]);
		conn.destroy();

		const other = events();
		backend.connect({ host: "example.com", port: 443 }, other.handlers);
		expect((await other.ev.closed)?.message).toContain("blocked by the proxy");
		expect(blocked).toEqual(["example.com:443"]);
	});

	test("an internal name on another port is refused, even with allowAll (#615)", async () => {
		const { dialed, blocked, backend } = setupInternal({ allowedHosts: [], allowAll: true });
		const offPort = events();
		backend.connect({ host: "bound", port: 3001 }, offPort.handlers);
		expect((await offPort.ev.closed)?.message).toContain("blocked by the proxy");
		expect(blocked).toEqual(["bound:3001"]);

		// allowAll admits any external name, dialed by its checked address.
		const external = events();
		const conn = backend.connect({ host: "anything.test", port: 443 }, external.handlers);
		conn.write(new TextEncoder().encode("x"));
		await until(() => external.ev.data === "internal:x");
		expect(dialed).toEqual(["anything.test:443"]);
		conn.destroy();
	});
});
