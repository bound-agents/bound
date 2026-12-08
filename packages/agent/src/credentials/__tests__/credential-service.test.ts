import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applyCredentialRowGenerationMonotonic,
	applySchema,
	challengeId,
	emptyVaultKeyRing,
	findChallengeById,
	findCredentialById,
	mintVaultKey,
	raiseChallenge,
	VaultKeyRingManager,
} from "@bound/core";
import type {
	CredentialMutatePayload,
	CredentialRefreshPayload,
	CredentialRow,
	Logger,
	OAuthBundlePayload,
} from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { CredentialService, type CredentialServiceOptions } from "../credential-service";

const HUB = "hub-site";
const SPOKE = "spoke-site";
const OTHER = "other-spoke";
const TOKEN_URL = "https://auth.example.com/token";

const logger: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

let tmp: string;
let clock: number;
let ring: ReturnType<typeof mintVaultKey>["ring"];

function newDb(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	return db;
}

function newVault(name: string): VaultKeyRingManager {
	return new VaultKeyRingManager(join(tmp, `${name}-${randomBytes(4).toString("hex")}.key`), ring);
}

function upsertHost(db: Database, siteId: string, ageMs = 0, capable = 1): void {
	db.run(
		`INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, credentials_capable)
		 VALUES (?, ?, '1.0.0', ?, 0, ?)
		 ON CONFLICT(site_id) DO UPDATE SET modified_at = excluded.modified_at, credentials_capable = excluded.credentials_capable`,
		[siteId, siteId, new Date(clock - ageMs).toISOString(), capable],
	);
}

interface FetchCall {
	url: string;
	body: URLSearchParams;
}

function mockFetch(responder: (call: FetchCall) => Response | Promise<Response>): {
	fetchFn: typeof fetch;
	calls: FetchCall[];
} {
	const calls: FetchCall[] = [];
	const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
		const call = { url: String(url), body: new URLSearchParams(String(init?.body ?? "")) };
		calls.push(call);
		return responder(call);
	}) as unknown as typeof fetch;
	return { fetchFn, calls };
}

const tokenResponse = (accessToken: string, refreshToken = "rt-next", expiresIn = 3600) =>
	Response.json({ access_token: accessToken, refresh_token: refreshToken, expires_in: expiresIn });

const errorResponse = (status: number, error?: string) =>
	Response.json(error ? { error } : {}, { status });

function service(
	db: Database,
	overrides: Partial<CredentialServiceOptions> = {},
): CredentialService {
	return new CredentialService({
		db,
		siteId: HUB,
		logger,
		vaultKeyRing: newVault("svc"),
		isHub: true,
		hubSiteId: () => HUB,
		now: () => clock,
		fetchFn: mockFetch(() => tokenResponse("never")).fetchFn,
		...overrides,
	});
}

function bundle(overrides: Partial<OAuthBundlePayload> = {}): OAuthBundlePayload {
	return {
		kind: "oauth_bundle",
		access_token: "at-1",
		refresh_token: "rt-1",
		scopes: "read",
		access_token_expires_at: clock + 10_000,
		token_endpoint: TOKEN_URL,
		client_id: "bundle-client",
		...overrides,
	};
}

async function putBundle(
	svc: CredentialService,
	id: string,
	owner: string,
	payload: OAuthBundlePayload = bundle(),
	scope: { scope_type: "mcp" | "custom"; scope_id: string } = {
		scope_type: "custom",
		scope_id: "x",
	},
): Promise<CredentialRow> {
	const put = await svc.putCredential({
		id,
		kind: "oauth_bundle",
		...scope,
		payload,
		refresh_owner: owner,
	});
	if (!put.ok) throw new Error(`put failed: ${JSON.stringify(put.error)}`);
	return findCredentialById((svc as unknown as { db: Database }).db, id) as CredentialRow;
}

function changeLogCount(db: Database): number {
	return (
		db.query("SELECT count(*) AS n FROM change_log WHERE table_name = 'credentials'").get() as {
			n: number;
		}
	).n;
}

beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "cred-svc-"));
	clock = Date.parse("2026-12-07T12:00:00.000Z");
	ring = mintVaultKey(emptyVaultKeyRing(), "2026-12-01T00:00:00.000Z").ring;
});

afterEach(() => cleanupTmpDirSync(tmp));

describe("CredentialService local reads", () => {
	it("decrypts static credentials and types read failures", async () => {
		const db = newDb();
		const svc = service(db);
		expect(svc.getDecryptedCredential("missing")).toEqual({ ok: false, error: "not_found" });

		const put = await svc.putCredential({
			id: "s1",
			kind: "secret",
			scope_type: "custom",
			scope_id: "x",
			payload: { kind: "secret", value: "hunter2" },
		});
		expect(put.ok).toBe(true);
		if (put.ok) expect(JSON.stringify(put.value)).not.toContain("hunter2");
		expect(svc.getDecryptedCredential("s1")).toEqual({
			ok: true,
			value: { kind: "secret", value: "hunter2" },
		});

		const noKey = service(db, {
			vaultKeyRing: new VaultKeyRingManager(join(tmp, "empty.key"), emptyVaultKeyRing()),
		});
		expect(noKey.getDecryptedCredential("s1")).toEqual({
			ok: false,
			error: "vault_key_unavailable",
		});

		db.run("UPDATE credentials SET generation = 9 WHERE id = 's1'");
		expect(svc.getDecryptedCredential("s1")).toEqual({ ok: false, error: "decrypt_failed" });
		db.run("UPDATE credentials SET generation = 1 WHERE id = 's1'");

		expect((await svc.deleteCredential("s1")).ok).toBe(true);
		expect(svc.getDecryptedCredential("s1")).toEqual({ ok: false, error: "tombstoned" });
		const row = findCredentialById(db, "s1");
		expect(row).toMatchObject({ ciphertext: "", nonce: "", key_id: "", generation: 2, deleted: 1 });
	});

	it("assigns refresh_owner to the hub by default (R-CS15)", async () => {
		const db = newDb();
		upsertHost(db, SPOKE);
		const svc = service(db, { siteId: SPOKE, isHub: false });
		upsertHost(db, HUB);
		const put = await svc.putCredential({
			id: "b",
			kind: "oauth_bundle",
			scope_type: "custom",
			scope_id: "x",
			payload: bundle(),
		});
		expect(put.ok && put.value.refresh_owner).toBe(HUB);
		expect(put.ok && put.value.expires_at).toBe(new Date(clock + 10_000).toISOString());
	});
});

describe("CredentialService owner refresh", () => {
	it("returns an unexpired token locally with zero fetches", async () => {
		const db = newDb();
		const { fetchFn, calls } = mockFetch(() => tokenResponse("at-2"));
		const svc = service(db, { fetchFn });
		await putBundle(svc, "b", HUB, bundle({ access_token_expires_at: clock + 3_600_000 }));
		expect(await svc.getValidOAuthToken("b")).toEqual({ ok: true, value: "at-1" });
		expect(calls).toHaveLength(0);
	});

	it("refreshes an expiring token once, coalescing concurrent callers", async () => {
		const db = newDb();
		const { fetchFn, calls } = mockFetch(async () => {
			await Bun.sleep(10);
			return tokenResponse("at-2", "rt-2");
		});
		const svc = service(db, { fetchFn });
		await putBundle(svc, "b", HUB);
		const [a, b] = await Promise.all([svc.getValidOAuthToken("b"), svc.getValidOAuthToken("b")]);
		expect(a).toEqual({ ok: true, value: "at-2" });
		expect(b).toEqual({ ok: true, value: "at-2" });
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe(TOKEN_URL);
		expect(calls[0]?.body.get("grant_type")).toBe("refresh_token");
		expect(calls[0]?.body.get("refresh_token")).toBe("rt-1");
		expect(calls[0]?.body.get("client_id")).toBe("bundle-client");
		const row = findCredentialById(db, "b") as CredentialRow;
		expect(row.generation).toBe(2);
		expect(row.status).toBe("active");
		expect(row.expires_at).toBe(new Date(clock + 3_600_000).toISOString());
		const opened = svc.getDecryptedCredential("b");
		expect(opened.ok && opened.value.kind === "oauth_bundle" && opened.value.refresh_token).toBe(
			"rt-2",
		);
	});

	it("short-circuits needs_reauth and a newer unexpired generation", async () => {
		const db = newDb();
		const { fetchFn, calls } = mockFetch(() => tokenResponse("at-2"));
		const svc = service(db, { fetchFn });
		await putBundle(svc, "b", HUB, bundle({ access_token_expires_at: clock + 3_600_000 }));
		// Advance once so local generation (2) > observed (1).
		await svc.putCredential({
			id: "b",
			kind: "oauth_bundle",
			scope_type: "custom",
			scope_id: "x",
			payload: bundle({ access_token: "at-op", access_token_expires_at: clock + 3_600_000 }),
		});
		const stale = await svc.handleCredentialRefresh({
			credential_id: "b",
			observed_generation: 1,
			reason: "expired",
		});
		expect(stale.status).toBe("refreshed");
		expect(stale.status === "refreshed" && stale.row.generation).toBe(2);

		db.run("UPDATE credentials SET status = 'needs_reauth', last_error = 'invalid_grant'");
		expect(
			await svc.handleCredentialRefresh({
				credential_id: "b",
				observed_generation: 2,
				reason: "unauthorized",
			}),
		).toEqual({ status: "needs_reauth", error: "invalid_grant", generation: 2 });
		expect(calls).toHaveLength(0);
	});

	it("enforces the unauthorized cooldown per generation", async () => {
		const db = newDb();
		const { fetchFn, calls } = mockFetch(() => errorResponse(400, "invalid_scope"));
		const svc = service(db, { fetchFn });
		await putBundle(svc, "b", HUB, bundle({ access_token_expires_at: clock + 3_600_000 }));
		const request: CredentialRefreshPayload = {
			credential_id: "b",
			observed_generation: 1,
			reason: "unauthorized",
		};
		expect((await svc.handleCredentialRefresh(request)).status).toBe("transient_error");
		expect(await svc.handleCredentialRefresh(request)).toEqual({
			status: "transient_error",
			error: "unauthorized_cooldown",
		});
		expect(calls).toHaveLength(1);
	});

	it("clears tokens and raises an advisory on invalid_grant for non-mcp scopes", async () => {
		const db = newDb();
		const svc = service(db, {
			fetchFn: mockFetch(() => errorResponse(400, "invalid_grant")).fetchFn,
		});
		await putBundle(svc, "b", HUB);
		const result = await svc.getValidOAuthToken("b");
		expect(result).toEqual({ ok: false, error: { code: "needs_reauth", detail: "invalid_grant" } });
		const row = findCredentialById(db, "b") as CredentialRow;
		expect(row).toMatchObject({
			generation: 2,
			status: "needs_reauth",
			last_error: "invalid_grant",
		});
		const opened = svc.getDecryptedCredential("b");
		expect(opened.ok && opened.value.kind === "oauth_bundle" && opened.value.access_token).toBe("");
		expect(opened.ok && opened.value.kind === "oauth_bundle" && opened.value.refresh_token).toBe(
			undefined,
		);
		const advisories = db.query("SELECT title FROM advisories").all() as Array<{ title: string }>;
		expect(advisories.map((a) => a.title)).toEqual([
			"Credential b needs re-authorization (invalid_grant)",
		]);
	});

	it("flips the mcp_auth_challenges row to pending for mcp scopes", async () => {
		const db = newDb();
		const svc = service(db, {
			fetchFn: mockFetch(() => errorResponse(400, "invalid_grant")).fetchFn,
		});
		await putBundle(svc, "mcp:linear:oauth", HUB, bundle(), {
			scope_type: "mcp",
			scope_id: "linear",
		});
		await svc.getValidOAuthToken("mcp:linear:oauth");
		const { challengeId } = await import("@bound/core");
		expect(findChallengeById(db, challengeId(HUB, "linear"))?.status).toBe("pending");
		expect(db.query("SELECT count(*) AS n FROM advisories").get()).toEqual({ n: 0 });
	});

	it("preserves tokens on invalid_client", async () => {
		const db = newDb();
		const svc = service(db, {
			fetchFn: mockFetch(() => errorResponse(401, "invalid_client")).fetchFn,
		});
		await putBundle(svc, "b", HUB);
		await svc.getValidOAuthToken("b");
		const row = findCredentialById(db, "b") as CredentialRow;
		expect(row).toMatchObject({
			generation: 2,
			status: "needs_reauth",
			last_error: "invalid_client",
		});
		const opened = svc.getDecryptedCredential("b");
		expect(opened.ok && opened.value.kind === "oauth_bundle" && opened.value.refresh_token).toBe(
			"rt-1",
		);
	});

	it("keeps the row untouched and backs off on transient failures", async () => {
		const db = newDb();
		let fail = true;
		const { fetchFn, calls } = mockFetch(() => (fail ? errorResponse(503) : tokenResponse("at-2")));
		const svc = service(db, { fetchFn });
		await putBundle(svc, "b", HUB);
		const request: CredentialRefreshPayload = {
			credential_id: "b",
			observed_generation: 1,
			reason: "expired",
		};
		expect(await svc.handleCredentialRefresh(request)).toEqual({
			status: "transient_error",
			error: "http_503",
		});
		expect(findCredentialById(db, "b")).toMatchObject({ generation: 1, status: "active" });
		expect(svc.getBackoff("b")?.nextAttemptAt).toBe(clock + 30_000);
		expect(await svc.handleCredentialRefresh(request)).toEqual({
			status: "transient_error",
			error: "backoff",
		});
		clock += 30_001;
		expect((await svc.handleCredentialRefresh(request)).status).toBe("transient_error");
		expect(svc.getBackoff("b")?.nextAttemptAt).toBe(clock + 60_000);
		clock += 60_001;
		await svc.handleCredentialRefresh(request);
		expect(svc.getBackoff("b")?.nextAttemptAt).toBe(clock + 120_000);
		clock += 120_001;
		await svc.handleCredentialRefresh(request);
		clock += 240_001;
		await svc.handleCredentialRefresh(request);
		expect(svc.getBackoff("b")?.nextAttemptAt).toBe(clock + 300_000);
		expect(calls).toHaveLength(5);

		const network = service(db, {
			fetchFn: (async () => {
				throw new TypeError("fetch failed");
			}) as unknown as typeof fetch,
		});
		expect(await network.handleCredentialRefresh(request)).toEqual({
			status: "transient_error",
			error: "network_error",
		});

		fail = false;
		clock += 300_001;
		expect((await svc.handleCredentialRefresh(request)).status).toBe("refreshed");
		expect(svc.getBackoff("b")).toBeNull();
	});

	describe("client_secret_ref (R-CS18)", () => {
		async function setup(clientIssuer?: string) {
			const db = newDb();
			const mock = mockFetch(() => tokenResponse("at-2"));
			const svc = service(db, { fetchFn: mock.fetchFn });
			await svc.putCredential({
				id: "client",
				kind: "oauth_client",
				scope_type: "custom",
				scope_id: "x",
				payload: {
					kind: "oauth_client",
					client_id: "real-client",
					client_secret: "shh",
					...(clientIssuer ? { issuer: clientIssuer } : {}),
				},
			});
			await putBundle(svc, "b", HUB, bundle({ client_secret_ref: "client" }));
			return { db, svc, calls: mock.calls };
		}

		it("prefers the oauth_client's client_id and sends its secret", async () => {
			const { svc, calls } = await setup("https://auth.example.com");
			expect(await svc.getValidOAuthToken("b")).toEqual({ ok: true, value: "at-2" });
			expect(calls[0]?.body.get("client_id")).toBe("real-client");
			expect(calls[0]?.body.get("client_secret")).toBe("shh");
		});

		it("treats an issuer origin mismatch as transient", async () => {
			const { svc, calls, db } = await setup("https://evil.example.com");
			expect(await svc.getValidOAuthToken("b")).toEqual({
				ok: false,
				error: { code: "transient_error", detail: "issuer_mismatch" },
			});
			expect(calls).toHaveLength(0);
			expect(findCredentialById(db, "b")?.generation).toBe(1);
		});

		it("marks missing_oauth_client when the ref is soft-deleted", async () => {
			const { svc, db, calls } = await setup();
			await svc.deleteCredential("client");
			await svc.getValidOAuthToken("b");
			expect(findCredentialById(db, "b")).toMatchObject({
				generation: 2,
				status: "needs_reauth",
				last_error: "missing_oauth_client",
			});
			const opened = svc.getDecryptedCredential("b");
			expect(opened.ok && opened.value.kind === "oauth_bundle" && opened.value.refresh_token).toBe(
				"rt-1",
			);
			expect(calls).toHaveLength(0);
			expect((db.query("SELECT count(*) AS n FROM advisories").get() as { n: number }).n).toBe(1);
		});

		it("treats an absent ref as transient without touching the row", async () => {
			const db = newDb();
			const svc = service(db);
			await putBundle(svc, "b", HUB, bundle({ client_secret_ref: "nope" }));
			expect(
				await svc.handleCredentialRefresh({
					credential_id: "b",
					observed_generation: 1,
					reason: "expired",
				}),
			).toEqual({ status: "transient_error", error: "oauth_client_unavailable" });
			expect(findCredentialById(db, "b")).toMatchObject({ generation: 1, status: "active" });
		});
	});

	it("gates spoke owners on catch-up and answers not_owner for others", async () => {
		const db = newDb();
		upsertHost(db, HUB);
		const svc = service(db, { siteId: SPOKE, isHub: false, isCatchUpComplete: () => false });
		await putBundle(svc, "mine", SPOKE);
		expect(
			await svc.handleCredentialRefresh({
				credential_id: "mine",
				observed_generation: 1,
				reason: "expired",
			}),
		).toEqual({ status: "transient_error", error: "owner_sync_pending" });
		await putBundle(service(db), "theirs", HUB);
		expect(
			await svc.handleCredentialRefresh({
				credential_id: "theirs",
				observed_generation: 1,
				reason: "expired",
			}),
		).toEqual({ status: "not_owner", current_owner: HUB });
	});

	it("fails closed on a spoke with a hub when isCatchUpComplete is omitted (R-CS9, R-CS17)", async () => {
		const db = newDb();
		upsertHost(db, HUB);
		const svc = service(db, { siteId: SPOKE, isHub: false });
		await putBundle(svc, "mine", SPOKE);
		expect(
			await svc.handleCredentialRefresh({
				credential_id: "mine",
				observed_generation: 1,
				reason: "expired",
			}),
		).toEqual({ status: "transient_error", error: "owner_sync_pending" });
		expect(await svc.rotateKey()).toEqual({
			ok: false,
			error: { status: "transient_error", error: "owner_sync_pending" },
		});
	});

	it("defaults catch-up to complete on a standalone host with no hub", async () => {
		const db = newDb();
		const svc = service(db, { siteId: SPOKE, isHub: false, hubSiteId: () => null });
		await putBundle(svc, "mine", SPOKE);
		const response = await svc.handleCredentialRefresh({
			credential_id: "mine",
			observed_generation: 1,
			reason: "unauthorized",
		});
		expect(response.status).not.toBe("transient_error");
	});
});

describe("CredentialService non-owner refresh (R-CS16, R-CS19, R-CS30)", () => {
	function cluster() {
		const hubDb = newDb();
		const spokeDb = newDb();
		for (const db of [hubDb, spokeDb]) {
			upsertHost(db, HUB);
			upsertHost(db, SPOKE);
		}
		const hubFetch = mockFetch(() => tokenResponse("at-2"));
		const hub = service(hubDb, { fetchFn: hubFetch.fetchFn });
		const spokeFetch = mockFetch(() => tokenResponse("WRONG"));
		const sent: Array<{ targetSiteId: string; kind: string; idempotencyKey: string }> = [];
		const spoke = service(spokeDb, {
			siteId: SPOKE,
			isHub: false,
			isCatchUpComplete: () => true,
			fetchFn: spokeFetch.fetchFn,
			sendRequest: async (request) => {
				sent.push(request);
				if (request.targetSiteId !== HUB) throw new Error("unreachable");
				return request.kind === "credential_refresh"
					? hub.handleCredentialRefresh(request.payload as CredentialRefreshPayload)
					: hub.handleCredentialMutate(request.payload as CredentialMutatePayload);
			},
		});
		return { hubDb, spokeDb, hub, spoke, hubFetch, spokeFetch, sent };
	}

	it("relays to the owner, applies the sealed row without a change_log echo", async () => {
		const { hubDb, spokeDb, hub, spoke, hubFetch, spokeFetch, sent } = cluster();
		const row = await putBundle(hub, "b", HUB);
		applyCredentialRowGenerationMonotonic(spokeDb, row);
		const before = changeLogCount(spokeDb);
		const events: unknown[] = [];
		const bus = new (require("@bound/shared").TypedEventEmitter)();
		bus.on("changelog:written", (e: unknown) => events.push(e));
		(spoke as unknown as { eventBus: unknown }).eventBus = bus;

		expect(await spoke.getValidOAuthToken("b")).toEqual({ ok: true, value: "at-2" });
		expect(hubFetch.calls).toHaveLength(1);
		expect(spokeFetch.calls).toHaveLength(0);
		expect(sent[0]?.idempotencyKey).toMatch(/^cred-refresh:b:1:[0-9a-f-]{36}$/);
		expect(findCredentialById(spokeDb, "b")?.generation).toBe(2);
		expect(findCredentialById(hubDb, "b")?.generation).toBe(2);
		expect(changeLogCount(spokeDb)).toBe(before);
		expect(events).toHaveLength(1);
	});

	it("falls back once to the hub when a spoke owner times out", async () => {
		const { spokeDb, hub, spoke, sent, hubDb } = cluster();
		upsertHost(hubDb, OTHER);
		upsertHost(spokeDb, OTHER);
		// OTHER owns the row; the hub's replica sees OTHER as stale so it adopts.
		const row = await putBundle(hub, "b", OTHER);
		applyCredentialRowGenerationMonotonic(spokeDb, row);
		upsertHost(hubDb, OTHER, 10 * 60_000);
		expect(await spoke.getValidOAuthToken("b")).toEqual({ ok: true, value: "at-2" });
		expect(sent.map((s) => s.targetSiteId)).toEqual([OTHER, HUB]);
		const final = findCredentialById(spokeDb, "b") as CredentialRow;
		expect(final.generation).toBe(3);
		expect(final.refresh_owner).toBe(HUB);
	});

	it("retries once against current_owner on not_owner", async () => {
		const db = newDb();
		upsertHost(db, HUB);
		upsertHost(db, OTHER);
		const owner = service(newDb(), { siteId: OTHER, isHub: false });
		const sent: string[] = [];
		const spoke = service(db, {
			siteId: SPOKE,
			isHub: false,
			sendRequest: async (request) => {
				sent.push(request.targetSiteId);
				if (request.targetSiteId === HUB) return { status: "not_owner", current_owner: OTHER };
				return { status: "needs_reauth", error: "invalid_grant", generation: 4 };
			},
		});
		await putBundle(owner, "b", HUB);
		applyCredentialRowGenerationMonotonic(
			db,
			findCredentialById((owner as unknown as { db: Database }).db, "b") as CredentialRow,
		);
		expect(await spoke.getValidOAuthToken("b")).toEqual({
			ok: false,
			error: { code: "needs_reauth", detail: "invalid_grant" },
		});
		expect(sent).toEqual([HUB, OTHER]);
	});

	it("fails closed when the hub owner is stale (no self-promotion)", async () => {
		const { spokeDb, hub, spoke, sent } = cluster();
		const row = await putBundle(hub, "b", HUB);
		applyCredentialRowGenerationMonotonic(spokeDb, row);
		upsertHost(spokeDb, HUB, 10 * 60_000);
		expect(await spoke.getValidOAuthToken("b")).toEqual({
			ok: false,
			error: { code: "refresh_owner_unreachable" },
		});
		expect(sent).toHaveLength(0);
		// Unexpired tokens keep serving locally while the hub is away.
		clock -= 60_000;
		expect(await spoke.getValidOAuthToken("b")).toEqual({ ok: true, value: "at-1" });
	});

	it("routes operator update, set-owner, and delete through the owner", async () => {
		const { spokeDb, hubDb, hub, spoke, sent } = cluster();
		const row = await putBundle(hub, "b", HUB);
		applyCredentialRowGenerationMonotonic(spokeDb, row);

		const update = await spoke.putCredential({
			id: "b",
			kind: "oauth_bundle",
			scope_type: "custom",
			scope_id: "x",
			payload: bundle({ access_token: "at-op" }),
		});
		expect(update.ok && update.value.generation).toBe(2);
		expect(sent[0]?.kind).toBe("credential_mutate");
		const opened = hub.getDecryptedCredential("b");
		expect(opened.ok && opened.value.kind === "oauth_bundle" && opened.value.access_token).toBe(
			"at-op",
		);

		const notCapable = await spoke.setOwner("b", SPOKE);
		expect(notCapable.ok).toBe(true);
		expect(findCredentialById(hubDb, "b")?.refresh_owner).toBe(SPOKE);
		expect(findCredentialById(spokeDb, "b")?.refresh_owner).toBe(SPOKE);

		upsertHost(spokeDb, OTHER, 0, 0);
		expect(await spoke.setOwner("b", OTHER)).toEqual({
			ok: false,
			error: { status: "rejected", error: "target_unavailable" },
		});

		// Now SPOKE owns it locally: delete runs in its own gate.
		const deleted = await spoke.deleteCredential("b");
		expect(deleted.ok && deleted.value.generation).toBe(4);
		expect(findCredentialById(spokeDb, "b")?.deleted).toBe(1);
	});

	it("fails set-owner closed while the hub is offline", async () => {
		const { spokeDb, hub, spoke } = cluster();
		applyCredentialRowGenerationMonotonic(spokeDb, await putBundle(hub, "b", HUB));
		upsertHost(spokeDb, HUB, 10 * 60_000);
		expect(await spoke.setOwner("b", SPOKE)).toEqual({
			ok: false,
			error: { status: "owner_unreachable" },
		});
	});
});

describe("CredentialService handleCredentialMutate", () => {
	it("re_seal returns vault_key_unavailable for an unknown target key", async () => {
		const db = newDb();
		const svc = service(db);
		await putBundle(svc, "b", HUB);
		expect(
			await svc.handleCredentialMutate({
				action: "re_seal",
				credential_id: "b",
				target_key_id: `vk_${"a".repeat(32)}`,
			}),
		).toEqual({ status: "transient_error", error: "vault_key_unavailable" });
	});

	it("rejects an update_bundle whose transit AAD does not match", async () => {
		const db = newDb();
		const svc = service(db);
		await putBundle(svc, "b", HUB);
		const { sealMutateTransitPayload, selectActiveSealingKey } = await import("@bound/core");
		const active = selectActiveSealingKey(ring);
		if (!active) throw new Error("no key");
		const transit = sealMutateTransitPayload("other-id", bundle(), active);
		expect(
			await svc.handleCredentialMutate({ action: "update_bundle", credential_id: "b", ...transit }),
		).toEqual({ status: "rejected", error: "decryption_failed" });
		expect(findCredentialById(db, "b")?.generation).toBe(1);
	});

	it("hub adopts a stale spoke owner before mutating (R-CS22)", async () => {
		const db = newDb();
		upsertHost(db, OTHER);
		const svc = service(db);
		await putBundle(svc, "b", OTHER);
		upsertHost(db, OTHER, 10 * 60_000);
		const result = await svc.handleCredentialMutate({ action: "delete", credential_id: "b" });
		expect(result.status).toBe("applied");
		expect(findCredentialById(db, "b")).toMatchObject({ generation: 3, deleted: 1 });
	});
});

describe("CredentialService key rotation and pruning", () => {
	it("rotates, re-seals local and remote rows, then prunes", async () => {
		const hubDb = newDb();
		const spokeDb = newDb();
		for (const db of [hubDb, spokeDb]) {
			upsertHost(db, HUB);
			upsertHost(db, SPOKE);
		}
		const hubVault = newVault("hub");
		const hub = service(hubDb, { vaultKeyRing: hubVault });
		let broadcasts = 0;
		const spokeVault = newVault("spoke");
		const spoke = service(spokeDb, {
			siteId: SPOKE,
			isHub: false,
			isCatchUpComplete: () => true,
			vaultKeyRing: spokeVault,
			broadcastVaultKeySync: () => {
				broadcasts++;
				// Gossip: the hub merges the spoke's ring.
				hubVault.merge(spokeVault.ring);
			},
			sendRequest: async (request) =>
				hub.handleCredentialMutate(request.payload as CredentialMutatePayload),
		});
		const oldKey = spokeVault.activeSealingKey()?.keyId;
		await spoke.putCredential({
			id: "s",
			kind: "secret",
			scope_type: "custom",
			scope_id: "x",
			payload: { kind: "secret", value: "v" },
		});
		applyCredentialRowGenerationMonotonic(spokeDb, await putBundle(hub, "remote", HUB));
		await putBundle(spoke, "local", SPOKE);

		expect(spoke.pruneKeys(oldKey)).toEqual({
			ok: true,
			value: { status: "rejected", error: "active_sealing_key" },
		});

		const rotated = await spoke.rotateKey();
		if (!rotated.ok) throw new Error("rotate failed");
		expect(broadcasts).toBe(1);
		expect(rotated.value.failed).toEqual([]);
		expect(rotated.value.resealed.sort()).toEqual(["local", "remote", "s"]);
		for (const id of ["local", "remote", "s"]) {
			expect(findCredentialById(spokeDb, id)?.key_id).toBe(rotated.value.keyId);
			expect(findCredentialById(spokeDb, id)?.generation).toBe(2);
		}
		expect(findCredentialById(hubDb, "remote")?.key_id).toBe(rotated.value.keyId);
		expect(spoke.getDecryptedCredential("s")).toEqual({
			ok: true,
			value: { kind: "secret", value: "v" },
		});

		const pruned = spoke.pruneKeys();
		expect(pruned).toEqual({ ok: true, value: { status: "pruned", key_ids: [oldKey as string] } });
		expect(spokeVault.ring.keys[oldKey as string]?.status).toBe("pruned");
		expect(broadcasts).toBe(2);
	});

	it("rejects pruning a key still referenced by a live row", async () => {
		const db = newDb();
		const vault = newVault("p");
		const svc = service(db, { vaultKeyRing: vault });
		const oldKey = vault.activeSealingKey()?.keyId as string;
		await svc.putCredential({
			id: "s",
			kind: "secret",
			scope_type: "custom",
			scope_id: "x",
			payload: { kind: "secret", value: "v" },
		});
		vault.rotate(new Date(clock).toISOString());
		expect(svc.pruneKeys()).toEqual({
			ok: true,
			value: { status: "rejected", error: "key_in_use", count: 1 },
		});
		expect(vault.ring.keys[oldKey]?.status).toBe("active");
	});
});

describe("CredentialService proactive sweep (R-CS21)", () => {
	it("refreshes due owned bundles, skips NULL expiry and other owners, and adopts stale spokes", async () => {
		const db = newDb();
		upsertHost(db, SPOKE);
		upsertHost(db, OTHER);
		const { fetchFn, calls } = mockFetch(() => tokenResponse("at-2"));
		const svc = service(db, { fetchFn });
		await putBundle(svc, "due", HUB, bundle({ access_token_expires_at: clock + 120_000 }));
		await putBundle(svc, "later", HUB, bundle({ access_token_expires_at: clock + 3_600_000 }));
		const noExpiry = bundle();
		delete noExpiry.access_token_expires_at;
		await putBundle(svc, "never", HUB, noExpiry);
		await putBundle(svc, "live-spoke", SPOKE, bundle({ access_token_expires_at: clock + 120_000 }));
		await putBundle(
			svc,
			"stale-spoke",
			OTHER,
			bundle({ access_token_expires_at: clock + 120_000 }),
		);
		upsertHost(db, OTHER, 10 * 60_000);

		const attempted = await svc.runProactiveRefreshSweep();
		expect(attempted.sort()).toEqual(["due", "stale-spoke"]);
		expect(calls).toHaveLength(2);
		expect(findCredentialById(db, "due")?.generation).toBe(2);
		expect(findCredentialById(db, "stale-spoke")).toMatchObject({
			generation: 3,
			refresh_owner: HUB,
		});
		expect(findCredentialById(db, "never")?.generation).toBe(1);
		expect(findCredentialById(db, "live-spoke")?.generation).toBe(1);
	});

	it("does not sweep on a spoke before catch-up", async () => {
		const db = newDb();
		const { fetchFn, calls } = mockFetch(() => tokenResponse("at-2"));
		let caughtUp = false;
		const svc = service(db, {
			siteId: SPOKE,
			isHub: false,
			fetchFn,
			isCatchUpComplete: () => caughtUp,
		});
		await putBundle(svc, "due", SPOKE, bundle({ access_token_expires_at: clock + 120_000 }));
		expect(await svc.runProactiveRefreshSweep()).toEqual([]);
		caughtUp = true;
		expect(await svc.runProactiveRefreshSweep()).toEqual(["due"]);
		expect(calls).toHaveLength(1);
	});

	it("starts and stops the interval sweep", async () => {
		const db = newDb();
		const { fetchFn, calls } = mockFetch(() => tokenResponse("at-2"));
		const svc = service(db, { fetchFn });
		await putBundle(svc, "due", HUB, bundle({ access_token_expires_at: clock + 120_000 }));
		const handle = svc.startProactiveRefreshSweep(10);
		await Bun.sleep(60);
		handle.stop();
		expect(calls.length).toBeGreaterThanOrEqual(1);
	});
});

describe("CredentialService MCP challenge naming and resolution", () => {
	it("strips the mcp: scope prefix when raising the challenge on invalid_grant", async () => {
		const db = newDb();
		const svc = service(db, {
			fetchFn: mockFetch(() => errorResponse(400, "invalid_grant")).fetchFn,
		});
		await putBundle(svc, "mcp:linear:oauth", HUB, bundle(), {
			scope_type: "mcp",
			scope_id: "mcp:linear",
		});
		await svc.getValidOAuthToken("mcp:linear:oauth");
		const row = findChallengeById(db, challengeId(HUB, "linear"));
		expect(row?.status).toBe("pending");
		expect(row?.server_name).toBe("linear");
		expect(findChallengeById(db, challengeId(HUB, "mcp:linear"))).toBeNull();
	});

	it("resolves a satisfied pending challenge after a successful refresh", async () => {
		const db = newDb();
		const svc = service(db, { fetchFn: mockFetch(() => tokenResponse("at-2")).fetchFn });
		await putBundle(svc, "mcp:linear:oauth", HUB, bundle({ scopes: "read write" }), {
			scope_type: "mcp",
			scope_id: "mcp:linear",
		});
		raiseChallenge(
			db,
			{
				serverName: "linear",
				owningSiteId: HUB,
				serverUrl: "https://mcp.linear.example/mcp",
				scopeDemand: "read",
				grantedScopes: "",
			},
			HUB,
		);
		const result = await svc.getValidOAuthToken("mcp:linear:oauth", { reason: "unauthorized" });
		expect(result).toEqual({ ok: true, value: "at-2" });
		const row = findChallengeById(db, challengeId(HUB, "linear"));
		expect(row?.status).toBe("resolved");
		expect(row?.granted_scopes).toBe("read write");
	});

	it("leaves a pending challenge whose demand the refreshed scopes do not cover", async () => {
		const db = newDb();
		const svc = service(db, { fetchFn: mockFetch(() => tokenResponse("at-2")).fetchFn });
		await putBundle(svc, "mcp:linear:oauth", HUB, bundle({ scopes: "read" }), {
			scope_type: "mcp",
			scope_id: "mcp:linear",
		});
		raiseChallenge(
			db,
			{
				serverName: "linear",
				owningSiteId: HUB,
				serverUrl: "https://mcp.linear.example/mcp",
				scopeDemand: "read admin",
				grantedScopes: "read",
			},
			HUB,
		);
		await svc.getValidOAuthToken("mcp:linear:oauth");
		expect(findChallengeById(db, challengeId(HUB, "linear"))?.status).toBe("pending");
	});
});
