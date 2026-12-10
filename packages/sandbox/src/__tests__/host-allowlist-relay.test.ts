import { afterEach, describe, expect, test } from "bun:test";
import type { Socket, TCPSocketListener } from "bun";
import { wispBackend } from "unkernel";
import {
	type HostAllowlistRelay,
	isHostAllowed,
	normalizeHostName,
	startHostAllowlistRelay,
} from "../unkernel/host-allowlist-relay";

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

	function setup(allowedHosts: string[]) {
		const dialed: string[] = [];
		const blocked: string[] = [];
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
			dial: (host, port) => {
				dialed.push(`${host}:${port}`);
				return { host: "127.0.0.1", port: echoPort };
			},
			onBlocked: (host, port) => blocked.push(`${host}:${port}`),
		});
		backend = wispBackend(relay.url);
		return { dialed, blocked, backend };
	}

	test("an allowed name connects and dials that same name; data flows both ways", async () => {
		const { dialed, backend } = setup(["Echo.Test"]);
		const { ev, handlers } = events();
		const conn = backend.connect({ host: "echo.test", port: 443 }, handlers);
		conn.write(new TextEncoder().encode("ping"));
		await until(() => ev.data === "echo:ping");
		expect(ev.connected).toBe(true);
		expect(dialed).toEqual(["echo.test:443"]);
		conn.destroy();
	});

	test("a name looked up through the backend is checked by that name", async () => {
		const { dialed, backend } = setup(["*.allowed.test"]);
		const [ip] = await backend.lookup("api.allowed.test");
		const { ev, handlers } = events();
		const conn = backend.connect({ host: ip as string, port: 80 }, handlers);
		conn.write(new TextEncoder().encode("x"));
		await until(() => ev.data === "echo:x");
		expect(dialed).toEqual(["api.allowed.test:80"]);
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
});
