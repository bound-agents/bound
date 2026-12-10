import { describe, expect, it } from "bun:test";
import {
	CLUSTER_REMOTE_MCP_KEY_PREFIX,
	clusterRemoteMcpKey,
	clusterRemoteMcpServerInputSchema,
	clusterRemoteMcpServerSchema,
	parseClusterRemoteMcpServer,
} from "../cluster-mcp";

describe("cluster remote MCP schemas (#492)", () => {
	it("rejects reserved built-in names in stored and input values (#563)", () => {
		const stored = clusterRemoteMcpServerSchema.safeParse({
			name: "bound-documents",
			transport: "http",
			url: "https://x.test/mcp",
		});
		expect(stored.success).toBe(false);
		expect(stored.error?.issues[0]?.message).toContain("reserved for a built-in MCP server");
		expect(
			clusterRemoteMcpServerInputSchema.safeParse({
				name: "bound-documents",
				url: "https://x.test/mcp",
			}).success,
		).toBe(false);
	});

	it("accepts a stored value carrying credential ids only", () => {
		const parsed = clusterRemoteMcpServerSchema.safeParse({
			name: "sentry",
			transport: "http",
			url: "https://mcp.sentry.dev/mcp",
			headers_credential_id: "mcp:sentry:headers",
			auth: {
				type: "oauth",
				scopes: ["read"],
				client_id: "c",
				client_secret_credential_id: "mcp:sentry:client",
			},
		});
		expect(parsed.success).toBe(true);
	});

	it("rejects plaintext headers and client_secret in the stored value", () => {
		expect(
			clusterRemoteMcpServerSchema.safeParse({
				name: "s",
				transport: "http",
				url: "https://x.test",
				headers: { Authorization: "Bearer x" },
			}).success,
		).toBe(false);
		expect(
			clusterRemoteMcpServerSchema.safeParse({
				name: "s",
				transport: "http",
				url: "https://x.test",
				auth: { type: "oauth", client_secret: "x" },
			}).success,
		).toBe(false);
	});

	it("rejects non-http transports, bad urls, and bad names", () => {
		const base = { name: "ok", transport: "http", url: "https://x.test" };
		expect(clusterRemoteMcpServerSchema.safeParse({ ...base, transport: "stdio" }).success).toBe(
			false,
		);
		expect(clusterRemoteMcpServerSchema.safeParse({ ...base, url: "nope" }).success).toBe(false);
		expect(clusterRemoteMcpServerSchema.safeParse({ ...base, name: "-bad" }).success).toBe(false);
		expect(clusterRemoteMcpServerSchema.safeParse({ ...base, name: "a b" }).success).toBe(false);
	});

	it("input schema accepts write-only plaintext and defaults transport", () => {
		const parsed = clusterRemoteMcpServerInputSchema.parse({
			url: "https://x.test",
			headers: { "X-Key": "v" },
			auth: { type: "oauth", client_id: "c", client_secret: "s" },
		});
		expect(parsed.transport).toBe("http");
		expect(parsed.headers).toEqual({ "X-Key": "v" });
		expect(
			clusterRemoteMcpServerInputSchema.safeParse({
				url: "https://x.test",
				headers_credential_id: "mcp:x:headers",
			}).success,
		).toBe(false);
	});

	it("parseClusterRemoteMcpServer requires the key to match the name", () => {
		const value = JSON.stringify({ name: "a", transport: "http", url: "https://x.test" });
		expect(clusterRemoteMcpKey("a")).toBe(`${CLUSTER_REMOTE_MCP_KEY_PREFIX}a`);
		expect(parseClusterRemoteMcpServer("mcp.remote:a", value)?.name).toBe("a");
		expect(parseClusterRemoteMcpServer("mcp.remote:b", value)).toBeNull();
		expect(parseClusterRemoteMcpServer("mcp.remote:a", "{not json")).toBeNull();
		expect(parseClusterRemoteMcpServer("other:a", value)).toBeNull();
	});
});
