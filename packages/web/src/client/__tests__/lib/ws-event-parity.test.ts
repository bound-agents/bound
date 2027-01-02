// @scans-sources
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

const CLIENT_ROOT = join(import.meta.dir, "../..");
const SERVER_SOCKET = join(CLIENT_ROOT, "../server/websocket.ts");
/** Events BoundClient emits itself rather than relaying from the server. */
const CLIENT_LOCAL_EVENTS = new Set(["connection:state"]);

/** Every `client.on("a:b", ...)` in the web client, by event name. Names without a colon are local. */
function listenedEvents(): Map<string, string[]> {
	const found = new Map<string, string[]>();
	for (const file of new Glob("**/*.{ts,svelte}").scanSync(CLIENT_ROOT)) {
		if (file.includes("__tests__")) continue;
		const source = readFileSync(join(CLIENT_ROOT, file), "utf8");
		for (const [, name] of source.matchAll(/client\.on\(\s*"([a-z_]+:[a-z_]+)"/g)) {
			found.set(name, [...(found.get(name) ?? []), file]);
		}
	}
	return found;
}

describe("WebSocket event parity (#988)", () => {
	it("listens only for events the server sends", () => {
		const server = readFileSync(SERVER_SOCKET, "utf8");
		const listened = listenedEvents();
		expect(listened.has("message:created")).toBe(true);
		const neverSent = [...listened].filter(
			([name]) => !CLIENT_LOCAL_EVENTS.has(name) && !server.includes(`type: "${name}"`),
		);
		expect(neverSent).toEqual([]);
	});
});
