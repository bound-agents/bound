/**
 * The bridge's harness configuration and token (2026-12-29-antigravity-external-turns.md
 * R-ET130, R-ET131, R-ET132, R-ET134, R-ET135).
 */
import { describe, expect, it } from "bun:test";
import {
	BRIDGE_BACKGROUND_TOOLS,
	BRIDGE_EAGER_TOOLS,
	bridgeInternalRoute,
	buildBridgeMcpConfig,
	generateBridgeToken,
} from "../config";

describe("generateBridgeToken (R-ET135)", () => {
	it("is 256 random bits, base64url, new on every call", () => {
		const a = generateBridgeToken();
		const b = generateBridgeToken();
		expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(Buffer.from(a, "base64url")).toHaveLength(32);
		expect(a).not.toBe(b);
	});
});

describe("buildBridgeMcpConfig", () => {
	const token = generateBridgeToken();

	it("points the harness at the internal route with the token and no call time limit (R-ET132)", () => {
		const config = buildBridgeMcpConfig({ token });
		const server = config.mcpServers.bound;
		expect(server.serverUrl).toBe("http://bound/mcp");
		expect(server.headers).toEqual({ Authorization: `Bearer ${token}` });
		expect(server.timeoutSeconds).toBe(-1);
		expect(Object.keys(config.mcpServers)).toEqual(["bound"]);
	});

	it("marks every release-declared long tool background and every common tool eager (R-ET130, R-ET131)", () => {
		const { tools } = buildBridgeMcpConfig({ token }).mcpServers.bound;
		for (const name of BRIDGE_BACKGROUND_TOOLS) expect(tools[name]?.background).toBe("always");
		for (const name of BRIDGE_EAGER_TOOLS) expect(tools[name]?.eager).toBe(true);
		for (const name of ["bms_bash", "aux", "yard"]) expect(BRIDGE_BACKGROUND_TOOLS).toContain(name);
		expect(tools.memory).toEqual({ eager: true });
		expect(tools.bms_bash).toEqual({ background: "always", eager: true });
	});

	it("backgrounds boundless_copy and loads every platform's boundless shell tool eagerly", () => {
		expect(BRIDGE_BACKGROUND_TOOLS).toContain("boundless_copy");
		for (const name of ["boundless_shell", "boundless_bash", "boundless_pwsh", "boundless_cmd"]) {
			expect(BRIDGE_BACKGROUND_TOOLS).toContain(name);
			expect(BRIDGE_EAGER_TOOLS).toContain(name);
		}
	});

	it("names only the offered tools when the loop's tool list is given", () => {
		const { tools } = buildBridgeMcpConfig({ token, offeredTools: ["bms_bash", "memory", "other"] })
			.mcpServers.bound;
		expect(Object.keys(tools).sort()).toEqual(["bms_bash", "memory"]);
	});

	it("refuses an empty token", () => {
		expect(() => buildBridgeMcpConfig({ token: "" })).toThrow();
	});
});

describe("bridgeInternalRoute (R-ET134)", () => {
	it("maps the guest's bound:80 to the loopback listener", () => {
		expect(bridgeInternalRoute(4123)).toEqual({
			host: "bound",
			port: 80,
			target: { host: "127.0.0.1", port: 4123 },
		});
	});

	it("refuses a port that is not a listener port", () => {
		for (const port of [0, -1, 65536, 1.5, Number.NaN]) {
			expect(() => bridgeInternalRoute(port)).toThrow();
		}
	});
});
