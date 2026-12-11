import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CredentialService } from "@bound/agent";
import {
	applySchema,
	emptyVaultKeyRing,
	findChallengeById,
	findCredentialById,
	getClusterRemoteMcpServer,
	isMcpServerDisabled,
	mintVaultKey,
	publishMcpLocalServerInventory,
	raiseChallenge,
	setMcpServerEnabled,
	VaultKeyRingManager,
} from "@bound/core";
import type { Logger } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { Hono } from "hono";
import { createMcpRoutes } from "../mcp";

const SITE = "hub-site";
const SECRET = "s3cr3t-header-never-returned";
const CLIENT_SECRET = "cl13nt-s3cr3t-never-returned";
const logger: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

let tmp: string;
let db: Database;
let service: CredentialService;
let app: Hono;

function mount(svc: CredentialService | null): Hono {
	return new Hono().route(
		"/api/mcp",
		createMcpRoutes(db, { siteId: SITE, credentialService: svc }),
	);
}

function request(path: string, method = "GET", body?: unknown): Promise<Response> {
	return Promise.resolve(
		app.request(`/api/mcp${path}`, {
			method,
			...(body !== undefined && {
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			}),
		}),
	);
}

function storedValue(name: string): string {
	return (
		db.query("SELECT value FROM cluster_config WHERE key = ?").get(`mcp.remote:${name}`) as {
			value: string;
		}
	).value;
}

describe("/api/mcp/remote routes (#492)", () => {
	beforeEach(() => {
		tmp = mkdtempSync(join(tmpdir(), "mcp-remote-routes-"));
		db = new Database(":memory:");
		applySchema(db);
		const vault = new VaultKeyRingManager(
			join(tmp, "vault.key"),
			mintVaultKey(emptyVaultKeyRing()).ring,
		);
		service = new CredentialService({
			db,
			siteId: SITE,
			logger,
			vaultKeyRing: vault,
			isHub: true,
			hubSiteId: () => SITE,
		});
		app = mount(service);
	});

	afterEach(() => {
		db.close();
		cleanupTmpDirSync(tmp);
	});

	it("registers a server, seals headers, and never returns plaintext", async () => {
		const created = await request("/remote/sentry", "PUT", {
			url: "https://mcp.sentry.dev/mcp",
			headers: { Authorization: `Bearer ${SECRET}` },
			allow_tools: ["search"],
		});
		expect(created.status).toBe(201);
		const text = await created.text();
		expect(text).not.toContain(SECRET);
		const body = JSON.parse(text);
		expect(body.server).toMatchObject({
			name: "sentry",
			has_headers: true,
			has_client_secret: false,
		});

		expect(storedValue("sentry")).not.toContain(SECRET);
		expect(getClusterRemoteMcpServer(db, "sentry")?.server.headers_credential_id).toBe(
			"mcp:sentry:headers",
		);
		const cred = findCredentialById(db, "mcp:sentry:headers");
		expect(cred?.kind).toBe("header_map");
		expect(cred?.scope_id).toBe("mcp:sentry");
		const opened = service.getDecryptedCredential("mcp:sentry:headers");
		expect(opened.ok && opened.value.kind === "header_map" && opened.value.headers).toEqual({
			Authorization: `Bearer ${SECRET}`,
		});

		const listed = await request("/remote");
		const listText = await listed.text();
		expect(listText).not.toContain(SECRET);
		expect(JSON.parse(listText).servers).toHaveLength(1);
	});

	it("seals an OAuth client secret and keeps it across updates that omit it", async () => {
		await request("/remote/linear", "PUT", {
			url: "https://mcp.linear.app/mcp",
			auth: { type: "oauth", client_id: "cid", client_secret: CLIENT_SECRET, scopes: ["read"] },
		});
		expect(storedValue("linear")).not.toContain(CLIENT_SECRET);
		const client = service.getDecryptedCredential("mcp:linear:client");
		expect(client.ok && client.value.kind === "oauth_client" && client.value.client_secret).toBe(
			CLIENT_SECRET,
		);

		const updated = await request("/remote/linear", "PUT", {
			url: "https://mcp.linear.app/mcp2",
			auth: { type: "oauth", client_id: "cid" },
		});
		expect(updated.status).toBe(200);
		const body = await updated.json();
		expect(body.server).toMatchObject({
			url: "https://mcp.linear.app/mcp2",
			has_client_secret: true,
		});

		// Dropping auth removes the client credential.
		await request("/remote/linear", "PUT", { url: "https://mcp.linear.app/mcp2" });
		expect(findCredentialById(db, "mcp:linear:client")?.deleted).toBe(1);
	});

	it("drops the stale client secret when client_id changes without a new secret", async () => {
		await request("/remote/linear", "PUT", {
			url: "https://mcp.linear.app/mcp",
			auth: { type: "oauth", client_id: "cid-old", client_secret: CLIENT_SECRET },
		});
		expect(findCredentialById(db, "mcp:linear:client")?.deleted).toBe(0);

		const updated = await request("/remote/linear", "PUT", {
			url: "https://mcp.linear.app/mcp",
			auth: { type: "oauth", client_id: "cid-new" },
		});
		expect(updated.status).toBe(200);
		const body = await updated.json();
		expect(body.server).toMatchObject({
			auth: { type: "oauth", client_id: "cid-new" },
			has_client_secret: false,
		});
		const stored = getClusterRemoteMcpServer(db, "linear")?.server;
		expect(stored?.auth?.client_id).toBe("cid-new");
		expect(stored?.auth?.client_secret_credential_id).toBeUndefined();
		expect(findCredentialById(db, "mcp:linear:client")?.deleted).toBe(1);
	});

	it("rejects invalid names, bodies, mismatched names, and a secret without client_id", async () => {
		expect((await request("/remote/-bad", "PUT", { url: "https://x.test" })).status).toBe(400);
		expect((await request("/remote/ok", "PUT", { url: "nope" })).status).toBe(400);
		expect(
			(await request("/remote/ok", "PUT", { name: "other", url: "https://x.test" })).status,
		).toBe(400);
		expect(
			(
				await request("/remote/ok", "PUT", {
					url: "https://x.test",
					auth: { type: "oauth", client_secret: "x" },
				})
			).status,
		).toBe(400);
		expect(
			(await request("/remote/ok", "PUT", { url: "https://x.test", headers_credential_id: "a" }))
				.status,
		).toBe(400);
	});

	it("needs the credential service to seal secrets but not for plain registrations", async () => {
		app = mount(null);
		expect(
			(await request("/remote/s", "PUT", { url: "https://x.test", headers: { A: "b" } })).status,
		).toBe(503);
		expect((await request("/remote/s", "PUT", { url: "https://x.test" })).status).toBe(201);
	});

	it("deletes the registration and its credentials", async () => {
		await request("/remote/sentry", "PUT", {
			url: "https://mcp.sentry.dev/mcp",
			headers: { Authorization: `Bearer ${SECRET}` },
		});
		const deleted = await request("/remote/sentry", "DELETE");
		expect(deleted.status).toBe(200);
		expect(getClusterRemoteMcpServer(db, "sentry")).toBeNull();
		expect(findCredentialById(db, "mcp:sentry:headers")?.deleted).toBe(1);
		expect((await request("/remote/sentry", "DELETE")).status).toBe(404);
	});

	it("rejects reserved built-in names at registration (#563)", async () => {
		const res = await request("/remote/bound-documents", "PUT", { url: "https://x.test/mcp" });
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: string; detail: string };
		expect(body.error).toBe("reserved_name");
		expect(body.detail).toContain("reserved for a built-in MCP server");
		expect(getClusterRemoteMcpServer(db, "bound-documents")).toBeNull();
	});

	it("prunes the removed server's on/off toggle (#557)", async () => {
		await request("/remote/sentry", "PUT", { url: "https://mcp.sentry.dev/mcp" });
		setMcpServerEnabled(db, "sentry", false, SITE);
		expect((await request("/remote/sentry", "DELETE")).status).toBe(200);
		expect(isMcpServerDisabled(db, "sentry")).toBe(false);
	});

	it("retires the removed server's auth challenges except where mcp.json still declares it (#609)", async () => {
		await request("/remote/sentry", "PUT", { url: "https://mcp.sentry.dev/mcp" });
		const demand = (owningSiteId: string) => ({
			serverName: "sentry",
			owningSiteId,
			serverUrl: "https://mcp.sentry.dev/mcp",
			scopeDemand: "read",
			grantedScopes: "",
		});
		const hubRow = raiseChallenge(db, demand(SITE), SITE);
		const shadowRow = raiseChallenge(db, demand("spoke-site"), "spoke-site");
		const otherRow = raiseChallenge(db, { ...demand(SITE), serverName: "linear" }, SITE);
		publishMcpLocalServerInventory(db, "spoke-site", ["sentry"]);
		expect((await request("/remote/sentry", "DELETE")).status).toBe(200);
		expect(findChallengeById(db, hubRow)).toBeNull();
		expect(findChallengeById(db, shadowRow)).not.toBeNull();
		expect(findChallengeById(db, otherRow)).not.toBeNull();
	});

	it("GET /servers includes unconnected cluster servers and annotates source", async () => {
		db.run(
			"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, mcp_servers) VALUES (?, 'alpha', '1', ?, 0, ?)",
			[SITE, new Date().toISOString(), JSON.stringify(["local-one", "sentry"])],
		);
		await request("/remote/sentry", "PUT", { url: "https://mcp.sentry.dev/mcp" });
		await request("/remote/unconnected", "PUT", { url: "https://u.test/mcp" });
		const body = await (await request("/servers")).json();
		const byName = Object.fromEntries(
			body.servers.map((s: { name: string; source: string; hosts: unknown[] }) => [s.name, s]),
		);
		expect(byName["local-one"].source).toBe("local");
		expect(byName.sentry.source).toBe("cluster");
		expect(byName.unconnected).toMatchObject({ source: "cluster", hosts: [] });
	});
});
