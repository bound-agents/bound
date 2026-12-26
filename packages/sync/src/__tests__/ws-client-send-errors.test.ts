import { expect, test } from "bun:test";
import { WsSyncClient } from "../ws-client";

test("repeated thrown sends log once until success or a new socket", () => {
	const errors: string[] = [];
	const client = new WsSyncClient({
		hubUrl: "https://hub.example",
		hubSiteId: "hub",
		siteId: "spoke",
		privateKey: null as unknown as CryptoKey,
		keyManager: {} as never,
		logger: { error: (message: string) => errors.push(message) } as never,
	});
	let throwing = true;
	const socket = () => ({
		readyState: WebSocket.OPEN,
		bufferedAmount: 0,
		send() {
			if (throwing) throw new Error("refused");
		},
	});
	const internal = client as unknown as { ws: unknown };
	internal.ws = socket();
	const frame = new Uint8Array([0]);
	expect(client.send(frame)).toBe(false);
	expect(client.send(frame)).toBe(false);
	expect(errors).toHaveLength(1);
	throwing = false;
	expect(client.send(frame)).toBe(true);
	throwing = true;
	expect(client.send(frame)).toBe(false);
	expect(errors).toHaveLength(2);
	internal.ws = socket();
	expect(client.send(frame)).toBe(false);
	expect(client.send(frame)).toBe(false);
	expect(errors).toHaveLength(3);
	internal.ws = null;
	client.close();
});
