import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AppContext,
	applySchema,
	emptyVaultKeyRing,
	findLiveAdvisoryByTitle,
	insertRow,
	mintVaultKey,
	resolveWebhookSecret,
	VaultKeyRingManager,
	writeVaultKeyRingFile,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	type CredentialTransport,
	createCredentialService,
	createVaultKeyConflictHandler,
	openVaultKeyRing,
	startWebhookSecretMigrationSweep,
} from "../credentials";

const SITE = "site-this-host";
const HUB_SITE = "site-hub";

interface LogEntry {
	level: string;
	message: string;
	meta?: Record<string, unknown>;
}

function makeLogger(entries: LogEntry[]): AppContext["logger"] {
	const log = (level: string) => (message: string, meta?: Record<string, unknown>) => {
		entries.push({ level, message, meta });
	};
	return {
		debug: log("debug"),
		info: log("info"),
		warn: log("warn"),
		error: log("error"),
	} as unknown as AppContext["logger"];
}

type Role = "hub" | "spoke" | "standalone";

function optionalConfigFor(role: Role): AppContext["optionalConfig"] {
	if (role === "standalone") return {} as AppContext["optionalConfig"];
	const value = role === "spoke" ? { hub: "https://hub.example.com" } : {};
	return { sync: { ok: true, value } } as unknown as AppContext["optionalConfig"];
}

let db: Database;
let dataDir: string;
let logs: LogEntry[];

function ctx(role: Role) {
	return {
		db,
		siteId: SITE,
		logger: makeLogger(logs),
		eventBus: new TypedEventEmitter(),
		optionalConfig: optionalConfigFor(role),
	};
}

function seedLiveCredential(): void {
	const now = new Date().toISOString();
	insertRow(
		db,
		"credentials",
		{
			id: "cred-1",
			kind: "oauth",
			scope_type: "mcp_server",
			scope_id: "srv",
			ciphertext: "x",
			nonce: "y",
			key_id: "k",
			generation: 1,
			updated_by: SITE,
			refresh_owner: null,
			expires_at: null,
			status: "active",
			last_refreshed_at: null,
			last_error: null,
			created_at: now,
			modified_at: now,
			deleted: 0,
		},
		SITE,
	);
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	dataDir = mkdtempSync(join(tmpdir(), "bound-cli-credentials-"));
	logs = [];
});

afterEach(() => {
	db.close();
	cleanupTmpDirSync(dataDir);
});

describe("openVaultKeyRing", () => {
	it("mints and persists a first key on a hub with no live credentials", () => {
		const manager = openVaultKeyRing(ctx("hub"), dataDir);
		expect(existsSync(join(dataDir, "vault.key"))).toBe(true);
		const active = manager.activeSealingKey();
		expect(active).not.toBeNull();
		const loaded = logs.find((l) => l.message.includes("vault key ring loaded"));
		expect(loaded?.meta?.role).toBe("hub");
		expect(loaded?.meta?.keys).toBe(1);
		expect(loaded?.meta?.activeKeyId).toBe(active?.keyId);
	});

	it("treats a host without sync config as standalone and mints a key", () => {
		const manager = openVaultKeyRing(ctx("standalone"), dataDir);
		expect(manager.activeSealingKey()).not.toBeNull();
		expect(logs.find((l) => l.message.includes("loaded"))?.meta?.role).toBe("standalone");
	});

	it("starts a spoke with an empty ring and no file", () => {
		const manager = openVaultKeyRing(ctx("spoke"), dataDir);
		expect(manager.activeSealingKey()).toBeNull();
		expect(existsSync(join(dataDir, "vault.key"))).toBe(false);
		const loaded = logs.find((l) => l.message.includes("loaded"));
		expect(loaded?.meta?.role).toBe("spoke");
		expect(loaded?.meta?.keys).toBe(0);
		expect(loaded?.meta?.activeKeyId).toBeNull();
	});

	it("fails closed on a hub with a missing file and live credentials", () => {
		seedLiveCredential();
		expect(() => openVaultKeyRing(ctx("hub"), dataDir)).toThrow(/live credentials/);
	});

	it("loads an existing ring file", () => {
		const { ring, keyId } = mintVaultKey(emptyVaultKeyRing());
		writeVaultKeyRingFile(join(dataDir, "vault.key"), ring);
		seedLiveCredential();
		const manager = openVaultKeyRing(ctx("spoke"), dataDir);
		expect(manager.activeSealingKey()?.keyId).toBe(keyId);
	});
});

describe("createVaultKeyConflictHandler", () => {
	it("logs an error and raises one advisory per key id", () => {
		const handler = createVaultKeyConflictHandler(ctx("hub"));
		handler("key-a", "peer-1");
		const errors = logs.filter((l) => l.level === "error");
		expect(errors).toHaveLength(1);
		expect(errors[0]?.meta).toEqual({ keyId: "key-a", peerSiteId: "peer-1" });
		const advisory = findLiveAdvisoryByTitle(db, "Vault key conflict: key-a");
		expect(advisory?.status).toBe("proposed");
		expect(advisory?.detail).toContain("peer-1");
	});

	it("deduplicates against a live advisory with the same title", () => {
		const handler = createVaultKeyConflictHandler(ctx("hub"));
		handler("key-a", "peer-1");
		handler("key-a", "peer-2");
		handler("key-b", "peer-1");
		const rows = db
			.query("SELECT title FROM advisories WHERE deleted = 0 ORDER BY title")
			.all() as Array<{ title: string }>;
		expect(rows.map((r) => r.title)).toEqual([
			"Vault key conflict: key-a",
			"Vault key conflict: key-b",
		]);
		expect(logs.filter((l) => l.level === "error")).toHaveLength(3);
	});

	it("warns instead of throwing when the advisory write fails", () => {
		const handler = createVaultKeyConflictHandler(ctx("hub"));
		db.close();
		expect(() => handler("key-a", "peer-1")).not.toThrow();
		const warn = logs.find((l) => l.level === "warn");
		expect(warn?.message).toContain("failed to raise vault key conflict advisory");
		expect(typeof warn?.meta?.error).toBe("string");
		db = new Database(":memory:");
	});
});

interface ServiceInternals {
	catchUpComplete: () => boolean;
	broadcast: () => void;
}

function internals(service: unknown): ServiceInternals {
	return service as ServiceInternals;
}

describe("createCredentialService", () => {
	function ring(): VaultKeyRingManager {
		return new VaultKeyRingManager(
			join(dataDir, "vault.key"),
			mintVaultKey(emptyVaultKeyRing()).ring,
		);
	}

	it("builds a hub service that is catch-up complete before the transport exists", () => {
		const service = createCredentialService(ctx("hub"), ring(), () => undefined);
		expect(service.hubSiteId()).toBe(SITE);
		expect(internals(service).catchUpComplete()).toBe(true);
		expect(() => internals(service).broadcast()).not.toThrow();
	});

	it("builds a spoke service that fails closed until the transport exists", () => {
		let transport: CredentialTransport | undefined;
		let caughtUp = false;
		let broadcasts = 0;
		const service = createCredentialService(ctx("spoke"), ring(), () => transport, HUB_SITE);
		expect(service.hubSiteId()).toBe(HUB_SITE);
		expect(internals(service).catchUpComplete()).toBe(false);
		internals(service).broadcast();
		expect(broadcasts).toBe(0);

		transport = {
			isCredentialsCatchUpComplete: () => caughtUp,
			broadcastVaultKeySync: () => {
				broadcasts += 1;
				return 1;
			},
		};
		expect(internals(service).catchUpComplete()).toBe(false);
		caughtUp = true;
		expect(internals(service).catchUpComplete()).toBe(true);
		internals(service).broadcast();
		expect(broadcasts).toBe(1);
	});

	it("leaves the spoke hub unresolved when no hub site id is known", () => {
		const service = createCredentialService(ctx("spoke"), ring(), () => undefined);
		expect(service.hubSiteId()).not.toBe(HUB_SITE);
	});
});

describe("startWebhookSecretMigrationSweep (R-CS25)", () => {
	function insertPlaintextWebhook(id: string, secret: string): void {
		const now = new Date().toISOString();
		insertRow(
			db,
			"webhooks",
			{
				id,
				name: `hook-${id}`,
				secret,
				signature_format: "github",
				description: null,
				task_id: `task-${id}`,
				thread_id: `thread-${id}`,
				created_at: now,
				modified_at: now,
				deleted: 0,
			},
			SITE,
		);
	}

	it("seals plaintext secrets at startup and on later passes", () => {
		insertPlaintextWebhook("w1", "s1");
		const ring = new VaultKeyRingManager(
			join(dataDir, "vault.key"),
			mintVaultKey(emptyVaultKeyRing()).ring,
		);
		const appContext = { db, siteId: SITE, logger: makeLogger(logs) };
		const sweep = startWebhookSecretMigrationSweep(appContext, ring, 60_000);
		try {
			expect(resolveWebhookSecret(db, { id: "w1", secret: "" }, (k) => ring.getKey(k))).toBe("s1");
			expect(logs.some((l) => l.message.includes("sealed plaintext webhook secrets"))).toBe(true);
			insertPlaintextWebhook("w2", "s2");
			expect(sweep.runOnce()).toBe(1);
			expect(sweep.runOnce()).toBe(0);
		} finally {
			sweep.stop();
		}
	});

	it("skips passes while no sealing key is available", () => {
		insertPlaintextWebhook("w1", "s1");
		let active: ReturnType<VaultKeyRingManager["activeSealingKey"]> = null;
		const appContext = { db, siteId: SITE, logger: makeLogger(logs) };
		const sweep = startWebhookSecretMigrationSweep(
			appContext,
			{ activeSealingKey: () => active },
			60_000,
		);
		try {
			expect(sweep.runOnce()).toBe(0);
			active = {
				keyId: `vk_${"e".repeat(32)}`,
				key: new Uint8Array(32).fill(7),
				createdAt: new Date().toISOString(),
			};
			expect(sweep.runOnce()).toBe(1);
		} finally {
			sweep.stop();
		}
	});

	it("logs and survives a failing pass", () => {
		const appContext = { db, siteId: SITE, logger: makeLogger(logs) };
		const sweep = startWebhookSecretMigrationSweep(
			appContext,
			{
				activeSealingKey: () => {
					throw new Error("boom");
				},
			},
			60_000,
		);
		try {
			expect(sweep.runOnce()).toBe(0);
			expect(logs.some((l) => l.level === "warn" && l.meta?.error === "boom")).toBe(true);
		} finally {
			sweep.stop();
		}
	});
});
