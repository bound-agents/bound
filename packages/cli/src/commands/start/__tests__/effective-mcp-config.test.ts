import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	type AppContext,
	applySchema,
	deleteClusterRemoteMcpServer,
	setChangelogEventBus,
	upsertClusterRemoteMcpServer,
} from "@bound/core";
import {
	type CredentialPayload,
	type McpConfig,
	type Result,
	TypedEventEmitter,
} from "@bound/shared";
import {
	createSerializedReloadQueue,
	type EffectiveMcpCredentialReader,
	resolveEffectiveMcpConfig,
	subscribeMcpConfigSources,
} from "../effective-mcp-config";

const SITE = "site-a";
let db: Database;
let logs: Array<{ level: string; msg: string }>;

function ctx(
	local: McpConfig["servers"] | null,
): Pick<AppContext, "db" | "optionalConfig" | "logger"> {
	const mk = (level: string) => (msg: string) => {
		logs.push({ level, msg });
	};
	return {
		db,
		optionalConfig: (local ? { mcp: { ok: true, value: { servers: local } } } : {}) as never,
		logger: { info: mk("info"), warn: mk("warn"), error: mk("error"), debug: () => {} },
	};
}

function reader(
	map: Record<string, Result<CredentialPayload, string>>,
): EffectiveMcpCredentialReader {
	return {
		getDecryptedCredential: (id) => map[id] ?? { ok: false, error: "not_found" },
	};
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	logs = [];
});
afterEach(() => db.close());

describe("resolveEffectiveMcpConfig (#492)", () => {
	it("merges cluster servers after local ones; local wins on collision", () => {
		upsertClusterRemoteMcpServer(
			db,
			{ name: "dup", transport: "http", url: "https://cluster.test" },
			SITE,
		);
		upsertClusterRemoteMcpServer(
			db,
			{ name: "remote", transport: "http", url: "https://r.test", confirm: ["write"] },
			SITE,
		);
		const cfg = resolveEffectiveMcpConfig(
			ctx([{ name: "dup", transport: "stdio", command: "x" }]),
			reader({}),
		);
		expect(cfg.servers.map((s) => s.name)).toEqual(["dup", "remote"]);
		expect(cfg.servers[0].transport).toBe("stdio");
		expect(cfg.servers[1]).toEqual({
			name: "remote",
			transport: "http",
			url: "https://r.test",
			confirm: ["write"],
		});
		expect(logs.some((l) => l.level === "info" && l.msg.includes("shadows"))).toBe(true);
	});

	it("decrypts header maps and oauth client secrets into the in-memory config", () => {
		upsertClusterRemoteMcpServer(
			db,
			{
				name: "s",
				transport: "http",
				url: "https://s.test",
				headers_credential_id: "mcp:s:headers",
				auth: { type: "oauth", scopes: ["a"], client_secret_credential_id: "mcp:s:client" },
			},
			SITE,
		);
		const cfg = resolveEffectiveMcpConfig(
			ctx(null),
			reader({
				"mcp:s:headers": { ok: true, value: { kind: "header_map", headers: { A: "b" } } },
				"mcp:s:client": {
					ok: true,
					value: { kind: "oauth_client", client_id: "cid", client_secret: "sec" },
				},
			}),
		);
		expect(cfg.servers[0]).toMatchObject({
			headers: { A: "b" },
			auth: { type: "oauth", scopes: ["a"], client_id: "cid", client_secret: "sec" },
		});
	});

	it("skips servers whose credential is unreadable (vault key not arrived) and reports them", () => {
		upsertClusterRemoteMcpServer(
			db,
			{
				name: "s",
				transport: "http",
				url: "https://s.test",
				headers_credential_id: "mcp:s:headers",
			},
			SITE,
		);
		const skipped = new Set<string>();
		const logOnce = new Set<string>();
		const read = reader({ "mcp:s:headers": { ok: false, error: "vault_key_unavailable" } });
		expect(resolveEffectiveMcpConfig(ctx(null), read, { skipped, logOnce }).servers).toEqual([]);
		expect(skipped.has("s")).toBe(true);
		resolveEffectiveMcpConfig(ctx(null), read, { logOnce });
		expect(logs.filter((l) => l.msg.includes("vault key")).length).toBe(1);
		// No credential service yet: skipped too.
		expect(resolveEffectiveMcpConfig(ctx(null), null).servers).toEqual([]);
	});

	it("reflects deletes on the next resolution", () => {
		upsertClusterRemoteMcpServer(db, { name: "r", transport: "http", url: "https://r.test" }, SITE);
		expect(resolveEffectiveMcpConfig(ctx(null), null).servers).toHaveLength(1);
		deleteClusterRemoteMcpServer(db, "r", SITE);
		expect(resolveEffectiveMcpConfig(ctx(null), null).servers).toHaveLength(0);
	});
});

describe("createSerializedReloadQueue", () => {
	it("serializes runs and coalesces bursts into one trailing run", async () => {
		let active = 0;
		let maxActive = 0;
		let runs = 0;
		const queue = createSerializedReloadQueue(
			async () => {
				active++;
				maxActive = Math.max(maxActive, active);
				runs++;
				await new Promise((r) => setTimeout(r, 5));
				active--;
			},
			() => {},
		);
		const first = queue.request();
		queue.request();
		queue.request();
		await first;
		await queue.idle();
		expect(maxActive).toBe(1);
		expect(runs).toBe(2);
	});

	it("reports task errors and keeps draining", async () => {
		const errors: unknown[] = [];
		let calls = 0;
		const queue = createSerializedReloadQueue(
			async () => {
				calls++;
				if (calls === 1) throw new Error("boom");
			},
			(e) => errors.push(e),
		);
		await queue.request();
		await queue.request();
		expect(errors).toHaveLength(1);
		expect(calls).toBe(2);
	});
});

describe("subscribeMcpConfigSources (live reload trigger)", () => {
	it("requests a reload on cluster_config / credentials changelog writes only, until unsubscribed", () => {
		const bus = new TypedEventEmitter();
		setChangelogEventBus(bus);
		try {
			let requests = 0;
			const unsubscribe = subscribeMcpConfigSources(bus, () => {
				requests++;
			});
			upsertClusterRemoteMcpServer(
				db,
				{ name: "r", transport: "http", url: "https://r.test" },
				SITE,
			);
			expect(requests).toBe(1);
			bus.emit("changelog:written", { hlc: "h", tableName: "threads", siteId: SITE });
			expect(requests).toBe(1);
			bus.emit("changelog:written", { hlc: "h", tableName: "credentials", siteId: "peer" });
			expect(requests).toBe(2);
			unsubscribe();
			deleteClusterRemoteMcpServer(db, "r", SITE);
			expect(requests).toBe(2);
		} finally {
			setChangelogEventBus(null);
		}
	});

	it("drives a reload that sees the new registration end to end", async () => {
		const bus = new TypedEventEmitter();
		setChangelogEventBus(bus);
		try {
			let current = resolveEffectiveMcpConfig(ctx(null), null);
			const applied: string[][] = [];
			const queue = createSerializedReloadQueue(
				async () => {
					const next = resolveEffectiveMcpConfig(ctx(null), null);
					if (JSON.stringify(next) === JSON.stringify(current)) return;
					current = next;
					applied.push(next.servers.map((s) => s.name));
				},
				() => {},
			);
			const unsubscribe = subscribeMcpConfigSources(bus, () => {
				void queue.request();
			});
			upsertClusterRemoteMcpServer(
				db,
				{ name: "late", transport: "http", url: "https://l.test" },
				SITE,
			);
			await queue.idle();
			deleteClusterRemoteMcpServer(db, "late", SITE);
			await queue.idle();
			unsubscribe();
			expect(applied).toEqual([["late"], []]);
		} finally {
			setChangelogEventBus(null);
		}
	});
});
