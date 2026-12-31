import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applySchema,
	createDatabase,
	emptyVaultKeyRing,
	mintVaultKey,
	setSyncCryptoStatus,
	writeVaultKeyRingFile,
} from "@bound/core";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { parseDoctorArgs } from "../bound-main.js";
import {
	collectDoctorReport,
	createRedactor,
	type DoctorDeps,
	type DoctorReport,
	renderHuman,
	runDoctor,
} from "../commands/doctor.js";
import type { CommandResult } from "../commands/service/manager.js";
import { serviceBinary, serviceBinDir } from "../commands/service/paths.js";

const SITE = "doctor-local-site-0001";
const API_KEY = "sk-live-abcdefghijklmnopqrstuvwxyz0123456789";
const ACCESS_TOKEN = "chatgpt-access-token-value-zzz-111";
const REFRESH_TOKEN = "chatgpt-refresh-token-value-yyy-222";
const PSK = Buffer.from(new Uint8Array(32).map((_, i) => (i * 7 + 3) % 256)).toString("base64");
const ENV_SECRET = "service-env-secret-value-42";

interface Captured {
	logs: string[];
	errors: string[];
}

function capture(): Captured & { io: DoctorDeps["io"] } {
	const logs: string[] = [];
	const errors: string[] = [];
	return { logs, errors, io: { log: (m) => logs.push(m), error: (m) => errors.push(m) } };
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

describe("bound doctor", () => {
	let root: string;
	let configDir: string;
	let dataDir: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "bound-doctor-"));
		configDir = join(root, "config");
		dataDir = join(root, "data");
		mkdirSync(configDir, { recursive: true });
		mkdirSync(dataDir, { recursive: true });
	});

	afterEach(async () => {
		await cleanupTmpDir(root);
	});

	function writeConfig(name: string, value: unknown): void {
		writeFileSync(join(configDir, name), JSON.stringify(value, null, 2));
	}

	function writeBaseConfigs(backends: unknown[] = []): void {
		writeConfig("allowlist.json", {
			default_web_user: "alice",
			users: { alice: { display_name: "Alice" } },
		});
		writeConfig("model_backends.json", { backends, default: "" });
	}

	function setupDb(seed?: (db: ReturnType<typeof createDatabase>) => void): void {
		const db = createDatabase(join(dataDir, "bound.db"));
		applySchema(db);
		db.run("INSERT OR REPLACE INTO host_meta (key, value) VALUES ('site_id', ?)", [SITE]);
		seed?.(db);
		db.close();
	}

	/** Hermetic deps: daemon down, no service, linux with bwrap, source build. */
	function deps(overrides: Partial<DoctorDeps> = {}): Partial<DoctorDeps> {
		const runner = {
			run: async (_argv: string[]): Promise<CommandResult> => ({ code: 0, stdout: "", stderr: "" }),
		};
		return {
			platform: "linux",
			env: {},
			execPath: join(root, "bin", "bound"),
			now: () => Date.parse("2026-12-07T08:00:00Z"),
			fetch: async () => {
				throw new Error("connect ECONNREFUSED");
			},
			kill: () => {
				throw new Error("ESRCH");
			},
			runner,
			serviceStatus: async () => ({
				ok: true,
				value: {
					manager: "systemd",
					installed: false,
					active: false,
					pid: null,
					detail: "inactive",
				},
			}),
			buildInfo: async () => ({ version: "dev", commitHash: "dev", buildTime: "unknown" }),
			unkernelSupport: () => ({ supported: true, target: "linux-x64" }),
			httpTimeoutMs: 50,
			...overrides,
		};
	}

	function byId(report: DoctorReport, id: string) {
		return report.checks.find((c) => c.id === id);
	}

	it("parses --config-dir, --url, and --json", async () => {
		const parsed = await parseDoctorArgs([
			"doctor",
			"--config-dir",
			configDir,
			"--url",
			"http://localhost:4000",
			"--json",
		]);
		expect(parsed).toEqual({ configDir, url: "http://localhost:4000", json: true });
		const defaults = await parseDoctorArgs(["doctor"]);
		expect(defaults.json).toBe(false);
		expect(defaults.url).toBeUndefined();
	});

	it("passes a healthy single-host install with warnings only and exits 0", async () => {
		writeBaseConfigs([
			{
				id: "remote",
				provider: "openai-compatible",
				model: "gpt-x",
				base_url: "https://api.example.com/v1",
				api_key: API_KEY,
			},
		]);
		setupDb();
		const out = capture();
		const code = await runDoctor({ configDir, json: false }, deps({ io: out.io }));
		const text = out.logs.join("\n");
		expect(code).toBe(0);
		expect(text).toContain("Configuration");
		expect(text).toContain("[pass] allowlist loads and validates");
		expect(text).toContain("quick_check ok");
		expect(text).toContain("[warn] no daemon PID");
		expect(text).toContain("-> bound start");
		expect(text).toContain("single host");
		expect(text).toContain("bound doctor: OK");
		expect(text).not.toContain("[FAIL]");
		expect(text).not.toContain(API_KEY);
	});

	it("falls back to the built-in service-status, build-info, fetch, and unkernel probes", async () => {
		writeBaseConfigs();
		setupDb();
		const base = deps();
		delete base.serviceStatus;
		delete base.buildInfo;
		delete base.fetch;
		delete base.unkernelSupport;
		const report = await collectDoctorReport(
			{ configDir, url: "http://127.0.0.1:9", json: true },
			base,
		);
		expect(report.checks.length).toBeGreaterThan(0);
		expect(byId(report, "config.allowlist")?.status).toBe("pass");
	});

	it("fails with exit 1 on an invalid required config and reports it in JSON", async () => {
		writeConfig("allowlist.json", { default_web_user: "nobody", users: {} });
		writeConfig("model_backends.json", { backends: [] });
		const out = capture();
		const code = await runDoctor({ configDir, json: true }, deps({ io: out.io }));
		expect(code).toBe(1);
		const report = JSON.parse(out.logs.join("\n")) as DoctorReport;
		expect(report.ok).toBe(false);
		expect(report.counts.fail).toBeGreaterThan(0);
		expect(byId(report, "config.allowlist")?.status).toBe("fail");
		expect(byId(report, "config.model_backends")?.status).toBe("pass");
		expect(byId(report, "models.backends")?.status).toBe("warn");
		// An empty backend list is also what a bare `bound init` writes, so it doesn't imply a hub.
		expect(byId(report, "models.backends")?.summary).not.toContain("hub-only");
		expect(byId(report, "database.file")?.status).toBe("warn");
	});

	it("reports broken model_backends and loadConfigs exceptions as config failures", async () => {
		writeConfig("allowlist.json", {
			default_web_user: "alice",
			users: { alice: { display_name: "Alice" } },
		});
		writeFileSync(join(configDir, "model_backends.json"), "{ invalid json");
		const brokenReport = await collectDoctorReport({ configDir, json: true }, deps());
		expect(byId(brokenReport, "config.model_backends")?.status).toBe("fail");

		const threwReport = await collectDoctorReport(
			{ configDir, json: true },
			deps({
				loadConfigs: async () => {
					throw new Error("disk unreadable");
				},
			}),
		);
		expect(byId(threwReport, "config.load")?.status).toBe("fail");
		expect(byId(threwReport, "config.load")?.summary).toContain("disk unreadable");
	});

	it("fails when the config directory is missing", async () => {
		const out = capture();
		const code = await runDoctor(
			{ configDir: join(root, "nope"), json: false },
			deps({ io: out.io }),
		);
		expect(code).toBe(1);
		expect(out.logs.join("\n")).toContain("[FAIL] config directory");
		expect(out.logs.join("\n")).toContain("bound init");
	});

	it("reports invalid optional configs as failures and absent ones as skipped", async () => {
		writeBaseConfigs();
		writeConfig("mcp.json", { servers: [{ name: "x", transport: "bogus" }] });
		const report = await collectDoctorReport({ configDir, json: true }, deps());
		expect(byId(report, "config.mcp")?.status).toBe("fail");
		expect(byId(report, "config.network")?.status).toBe("skip");
		expect(report.ok).toBe(false);
	});

	it("checks OAuth token stores and never prints token values", async () => {
		writeBaseConfigs([
			{ id: "gpt", provider: "chatgpt-oauth", model: "gpt-5" },
			{ id: "cop", provider: "github-copilot", model: "gpt-4o" },
		]);
		writeConfig("chatgpt-auth.json", {
			accessToken: ACCESS_TOKEN,
			refreshToken: REFRESH_TOKEN,
			idToken: "id-token-value-xyz-123456",
			accountId: "acct",
			accessTokenExpiresAt: Date.parse("2026-12-01T00:00:00Z"),
		});
		const out = capture();
		const code = await runDoctor({ configDir, json: true }, deps({ io: out.io }));
		const raw = out.logs.join("\n");
		const report = JSON.parse(raw) as DoctorReport;
		expect(code).toBe(1);
		const gpt = byId(report, "models.backend.gpt");
		expect(gpt?.status).toBe("pass");
		expect(gpt?.summary).toContain("refresh token renews it");
		const cop = byId(report, "models.backend.cop");
		expect(cop?.status).toBe("fail");
		expect(cop?.remediation).toBe("bound login --copilot");
		expect(raw).not.toContain(ACCESS_TOKEN);
		expect(raw).not.toContain(REFRESH_TOKEN);
	});

	it("fails an expired OAuth token with no refresh token", async () => {
		writeBaseConfigs([
			{ id: "gpt", provider: "chatgpt-oauth", model: "gpt-5", token_store_path: "work.json" },
		]);
		writeConfig("work.json", {
			accessToken: ACCESS_TOKEN,
			refreshToken: "",
			idToken: "x",
			accountId: "acct",
			accessTokenExpiresAt: 1,
		});
		const report = await collectDoctorReport({ configDir, json: true }, deps());
		const gpt = byId(report, "models.backend.gpt");
		expect(gpt?.status).toBe("fail");
		expect(gpt?.remediation).toBe("bound login --chatgpt --token-store-path work.json");
	});

	it("probes local endpoints and reports an unreachable Ollama as a warning", async () => {
		writeBaseConfigs([
			{
				id: "llama",
				provider: "openai-compatible",
				model: "llama3",
				base_url: "http://localhost:11434/v1",
			},
		]);
		const report = await collectDoctorReport({ configDir, json: true }, deps());
		const llama = byId(report, "models.backend.llama");
		expect(llama?.status).toBe("warn");
		expect(llama?.remediation).toBe("ollama serve");
	});

	it("reports a reachable daemon, version drift, unready backends, and disconnected MCP servers", async () => {
		writeBaseConfigs([
			{ id: "a", provider: "openai-compatible", model: "m", base_url: "https://a.example/v1" },
			{ id: "b", provider: "openai-compatible", model: "m", base_url: "https://b.example/v1" },
		]);
		writeConfig("mcp.json", {
			servers: [
				{ name: "github", transport: "stdio", command: "gh-mcp" },
				{ name: "notes", transport: "stdio", command: "notes-mcp" },
			],
		});
		writeFileSync(join(dataDir, "bound.pid"), "4242\n");
		setupDb((db) => {
			db.run(
				`INSERT INTO hosts (site_id, host_name, version, mcp_servers, modified_at, deleted, work_spool_capable)
				 VALUES (?, 'me', '0.0.270', ?, '2026-12-07T07:59:00Z', 0, 1)`,
				[SITE, JSON.stringify(["github"])],
			);
		});
		const fetched: string[] = [];
		const report = await collectDoctorReport(
			{ configDir, json: true, url: "http://127.0.0.1:3999/" },
			deps({
				kill: () => {},
				buildInfo: async () => ({ version: "0.0.280", commitHash: "abc", buildTime: "t" }),
				fetch: async (url) => {
					fetched.push(url);
					if (url.endsWith("/api/status"))
						return jsonResponse({ host_info: { uptime_seconds: 9 } });
					if (url.endsWith("/api/status/models"))
						return jsonResponse({
							models: [
								{ id: "a", via: "local" },
								{ id: "b", via: "relay" },
							],
						});
					return jsonResponse({});
				},
				serviceStatus: async () => ({
					ok: true,
					value: { manager: "systemd", installed: true, active: false, pid: null, detail: "dead" },
				}),
			}),
		);
		expect(fetched[0]).toBe("http://127.0.0.1:3999/api/status");
		expect(byId(report, "daemon.pid")?.status).toBe("pass");
		expect(byId(report, "daemon.web")?.summary).toContain("uptime 9s");
		expect(byId(report, "daemon.service")?.status).toBe("warn");
		const version = byId(report, "daemon.version");
		expect(version?.status).toBe("warn");
		expect(version?.summary).toContain("0.0.270");
		const ready = byId(report, "models.readiness");
		expect(ready?.status).toBe("warn");
		expect(ready?.summary).toContain("b");
		const mcp = byId(report, "mcp.connected");
		expect(mcp?.status).toBe("warn");
		expect(mcp?.summary).toContain("notes");
		expect(report.ok).toBe(true);
	});

	it("fails when the daemon pid is alive but the web API is unreachable", async () => {
		writeBaseConfigs();
		writeFileSync(join(dataDir, "bound.pid"), "4242");
		const report = await collectDoctorReport({ configDir, json: true }, deps({ kill: () => {} }));
		expect(byId(report, "daemon.web")?.status).toBe("fail");
		expect(report.ok).toBe(false);
	});

	it("flags pending MCP OAuth challenges with the login command", async () => {
		writeBaseConfigs();
		setupDb((db) => {
			db.run(
				`INSERT INTO mcp_auth_challenges (id, server_name, owning_site_id, server_url, scope_demand, granted_scopes, status, deleted, modified_at)
				 VALUES ('ch-1', 'linear', ?, 'https://mcp.linear.app', '[]', '[]', 'pending', 0, '2026-12-07T07:00:00Z')`,
				[SITE],
			);
		});
		const report = await collectDoctorReport({ configDir, json: true }, deps());
		const check = byId(report, "mcp.oauth.linear");
		expect(check?.status).toBe("warn");
		expect(check?.remediation).toBe("bound login --challenge ch-1");
	});

	it("checks service.env permissions and redacts its values", async () => {
		writeBaseConfigs();
		const envFile = join(dataDir, "service.env");
		writeFileSync(envFile, `OPENAI_API_KEY=${ENV_SECRET}\n`);
		chmodSync(envFile, 0o644);
		const report = await collectDoctorReport({ configDir, json: true }, deps());
		if (process.platform !== "win32") {
			const check = byId(report, "database.service_env");
			expect(check?.status).toBe("fail");
			expect(check?.remediation).toBe(`chmod 600 ${envFile}`);
			chmodSync(envFile, 0o600);
			const again = await collectDoctorReport({ configDir, json: true }, deps());
			expect(byId(again, "database.service_env")?.status).toBe("pass");
		}
		expect(JSON.stringify(report)).not.toContain(ENV_SECRET);
	});

	it("validates spoke sync: keyring/hub mismatch, malformed host.psk, stale peers, suite drift", async () => {
		writeBaseConfigs();
		writeConfig("sync.json", { hub: "https://hub.example", crypto_suite: "mlkem1024-mldsa87" });
		writeConfig("keyring.json", {
			hosts: { hub: { url: "https://other.example", public_keys: { "ml-dsa-87": "QUJDRA==" } } },
		});
		writeFileSync(join(dataDir, "host.psk"), "not-a-valid-psk");
		setupDb((db) => {
			setSyncCryptoStatus(db, { suite: "x25519-ed25519", pskPeers: [] });
			db.run("INSERT INTO sync_state (peer_site_id, last_sync_at, sync_errors) VALUES (?, ?, 3)", [
				"peer0001aaaa",
				"2026-12-07T06:00:00Z",
			]);
		});
		const report = await collectDoctorReport({ configDir, json: true }, deps());
		expect(byId(report, "sync.role")?.summary).toContain("spoke of hub https://hub.example");
		expect(byId(report, "sync.hub_keyring")?.status).toBe("warn");
		expect(byId(report, "sync.psk")?.status).toBe("fail");
		expect(byId(report, "sync.crypto_suite")?.status).toBe("warn");
		const peer = byId(report, "sync.peer.peer0001");
		expect(peer?.status).toBe("warn");
		expect(peer?.summary).toContain("3 error(s)");
		expect(peer?.remediation).toBe("boundctl sync-reconnect");
		expect(JSON.stringify(report)).not.toContain("not-a-valid-psk");
	});

	it("warns when the spoke's hub entry has no url, and passes once it matches", async () => {
		writeBaseConfigs();
		writeConfig("sync.json", { hub: "https://hub.example" });
		writeConfig("keyring.json", {
			hosts: { hub: { public_keys: { "ml-dsa-87": "QUJDRA==" } } },
		});
		const report = await collectDoctorReport({ configDir, json: true }, deps());
		expect(byId(report, "sync.keyring")?.status).toBe("pass");
		expect(byId(report, "sync.hub_keyring")?.status).toBe("warn");

		writeConfig("keyring.json", {
			hosts: {
				inbound: { public_keys: { "ml-dsa-87": "QUJDRA==" } },
				hub: { url: "https://hub.example", public_keys: { "ml-dsa-87": "QUJDRA==" } },
			},
		});
		const fixed = await collectDoctorReport({ configDir, json: true }, deps());
		expect(byId(fixed, "sync.keyring")?.status).toBe("pass");
		expect(byId(fixed, "sync.hub_keyring")).toBeUndefined();
	});

	it("never prints hub psk.json key material", async () => {
		writeBaseConfigs();
		writeConfig("sync.json", {});
		writeConfig("psk.json", { peers: { spoke1: PSK } });
		const out = capture();
		await runDoctor({ configDir, json: false }, deps({ io: out.io }));
		const text = out.logs.join("\n");
		expect(text).toContain("psk.json protects 1 peer(s)");
		expect(text).not.toContain(PSK);
	});

	it("warns when bubblewrap is missing on linux", async () => {
		writeBaseConfigs();
		const report = await collectDoctorReport(
			{ configDir, json: true },
			deps({ runner: { run: async () => ({ code: 127, stdout: "", stderr: "not found" }) } }),
		);
		const check = byId(report, "sandbox.boundless");
		expect(check?.status).toBe("warn");
		expect(check?.remediation).toContain("install bubblewrap");
	});

	describe("Windows PATH binaries (#808)", () => {
		const names = ["bound", "boundctl", "boundless"] as const;

		function installCanonical(): void {
			mkdirSync(serviceBinDir(dataDir), { recursive: true });
			for (const name of names) writeFileSync(serviceBinary(dataDir, name), `canonical ${name}`);
		}

		it("warns for each shadowed binary without changing files or PATH", async () => {
			writeBaseConfigs();
			installCanonical();
			const env = { Path: "C:\\old-bin;C:\\canonical-bin" };
			const lookedUp: string[] = [];
			const report = await collectDoctorReport(
				{ configDir, json: true },
				deps({
					platform: "win32",
					env,
					which: (name, path) => {
						lookedUp.push(name);
						expect(path).toBe(env.Path);
						return `C:\\old-bin\\${name}.exe`;
					},
				}),
			);
			expect(lookedUp).toEqual([...names]);
			for (const name of names) {
				const check = byId(report, `daemon.path.${name}`);
				expect(check?.status).toBe("warn");
				expect(check?.summary).toContain(`C:\\old-bin\\${name}.exe`);
				expect(check?.summary).toContain(serviceBinDir(dataDir));
				expect(check?.remediation).toContain("https://bound-agents.github.io/bound/install.ps1");
				expect(check?.remediation).toContain("new terminal");
				expect(readFileSync(serviceBinary(dataDir, name), "utf8")).toBe(`canonical ${name}`);
			}
			expect(env).toEqual({ Path: "C:\\old-bin;C:\\canonical-bin" });
			expect(report.ok).toBe(true);
			expect(renderHuman(report)).toContain("Windows installer");
		});

		it("accepts canonical paths with Windows case and separator differences", async () => {
			writeBaseConfigs();
			installCanonical();
			const report = await collectDoctorReport(
				{ configDir, json: true },
				deps({
					platform: "win32",
					which: (name) => serviceBinary(dataDir, name).replaceAll("/", "\\").toUpperCase(),
				}),
			);
			for (const name of names) expect(byId(report, `daemon.path.${name}`)?.status).toBe("pass");
		});

		it("only probes binaries installed in the canonical directory", async () => {
			writeBaseConfigs();
			mkdirSync(serviceBinDir(dataDir), { recursive: true });
			writeFileSync(serviceBinary(dataDir, "boundctl"), "canonical");
			const lookedUp: string[] = [];
			const report = await collectDoctorReport(
				{ configDir, json: true },
				deps({
					platform: "win32",
					which: (name) => {
						lookedUp.push(name);
						return null;
					},
				}),
			);
			expect(lookedUp).toEqual(["boundctl"]);
			expect(byId(report, "daemon.path.boundctl")?.status).toBe("skip");
			expect(byId(report, "daemon.path.bound")).toBeUndefined();
			expect(byId(report, "daemon.path.boundless")).toBeUndefined();
		});

		it.each(["linux", "darwin", "win32"] as const)(
			"does not probe absent canonical binaries on %s",
			async (platform) => {
				writeBaseConfigs();
				if (platform !== "win32") installCanonical();
				const report = await collectDoctorReport(
					{ configDir, json: true },
					deps({
						platform,
						which: () => {
							throw new Error("unexpected PATH lookup");
						},
					}),
				);
				expect(report.checks.filter((c) => c.id.startsWith("daemon.path."))).toEqual([]);
			},
		);
	});

	it("runs the lowbox check-host helper on windows", async () => {
		writeBaseConfigs();
		mkdirSync(join(root, "bin"), { recursive: true });
		writeFileSync(join(root, "bin", "bound-lowbox.exe"), "");
		const argvs: string[][] = [];
		const report = await collectDoctorReport(
			{ configDir, json: true },
			deps({
				platform: "win32",
				runner: {
					run: async (argv) => {
						argvs.push(argv);
						return { code: 1, stdout: "missing: NUL", stderr: "" };
					},
				},
			}),
		);
		expect(argvs[0]?.[1]).toBe("check-host");
		const check = byId(report, "sandbox.boundless");
		expect(check?.status).toBe("warn");
		expect(check?.remediation).toContain("boundless --setup-sandbox");
	});

	it("warns when unkernel is unsupported", async () => {
		writeBaseConfigs();
		const report = await collectDoctorReport(
			{ configDir, json: true },
			deps({
				unkernelSupport: () => ({
					supported: false,
					target: "linux-x64",
					reason: "the runtime lacks WebAssembly JSPI",
				}),
			}),
		);
		expect(byId(report, "sandbox.unkernel")?.status).toBe("warn");
	});

	it("redacts env-var secrets that leak into config error messages", async () => {
		writeBaseConfigs();
		const secret = "super-secret-env-token-999";
		const report = await collectDoctorReport(
			{ configDir, json: true },
			deps({
				env: { MY_API_TOKEN: secret },
				loadConfigs: async () => ({
					allowlist: {
						ok: false,
						error: { filename: "allowlist.json", message: `bad value ${secret}`, fieldErrors: {} },
					},
					modelBackends: { ok: true, value: { backends: [], default: "" } as never },
					optional: {},
				}),
			}),
		);
		const text = renderHuman(report);
		expect(text).not.toContain(secret);
		expect(text).toContain("[redacted]");
	});

	describe("vault readiness (#493)", () => {
		function seedCredential(db: ReturnType<typeof createDatabase>): void {
			db.run(
				`INSERT INTO credentials (id, kind, scope_type, scope_id, ciphertext, nonce, key_id, generation, updated_by, status, created_at, modified_at, deleted)
				 VALUES ('custom:a', 'secret', 'custom', 'a', 'Y2lwaGVy', 'bm9uY2U=', 'vk_00000000000000000000000000000001', 1, ?, 'active', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z', 0)`,
				[SITE],
			);
		}

		it("skips when vault.key is absent and no credentials exist", async () => {
			writeBaseConfigs();
			setupDb();
			const report = await collectDoctorReport({ configDir, json: true }, deps());
			expect(byId(report, "database.vault_key")?.status).toBe("skip");
		});

		it("fails when vault.key is absent but live credentials exist", async () => {
			writeBaseConfigs();
			setupDb(seedCredential);
			const report = await collectDoctorReport({ configDir, json: true }, deps());
			const check = byId(report, "database.vault_key");
			expect(check?.status).toBe("fail");
			expect(check?.summary).toContain("1 live credential(s)");
		});

		it("passes a valid 0600 ring and never prints key material", async () => {
			writeBaseConfigs();
			setupDb(seedCredential);
			const { ring, keyId } = mintVaultKey(emptyVaultKeyRing());
			const path = join(dataDir, "vault.key");
			writeVaultKeyRingFile(path, ring);
			const report = await collectDoctorReport({ configDir, json: true }, deps());
			const check = byId(report, "database.vault_key");
			expect(check?.status).toBe("pass");
			expect(check?.summary).toContain(keyId);
			if (process.platform !== "win32") {
				expect(byId(report, "database.vault_key_mode")).toBeUndefined();
			}
			const keyBytes = (ring.keys[keyId] as { key: string }).key;
			expect(JSON.stringify(report)).not.toContain(keyBytes);

			if (process.platform !== "win32") {
				chmodSync(path, 0o644);
				const loose = await collectDoctorReport({ configDir, json: true }, deps());
				expect(byId(loose, "database.vault_key_mode")?.status).toBe("warn");
			}
		});

		it("fails a corrupted vault.key", async () => {
			writeBaseConfigs();
			setupDb();
			writeFileSync(join(dataDir, "vault.key"), "{not json", { mode: 0o600 });
			const report = await collectDoctorReport({ configDir, json: true }, deps());
			const check = byId(report, "database.vault_key");
			expect(check?.status).toBe("fail");
			expect(check?.summary).toContain("malformed");
		});
	});
});

describe("createRedactor", () => {
	it("strips collected secrets and credential-shaped tokens", () => {
		const redact = createRedactor(["hunter2-long-secret"]);
		const out = redact(
			"pw hunter2-long-secret auth Bearer abc.def ghp_ABCDEFGHIJKL1234 sk-ABCDEFGH12345678 https://user:pass@host.example/x eyJhbGciOi.eyJzdWIiOi.sig",
		);
		expect(out).not.toContain("hunter2-long-secret");
		expect(out).not.toContain("abc.def");
		expect(out).not.toContain("ghp_ABCDEFGHIJKL1234");
		expect(out).not.toContain("sk-ABCDEFGH12345678");
		expect(out).not.toContain("user:pass");
		expect(out).toContain("https://[redacted]@host.example/x");
		expect(out).not.toContain("eyJhbGciOi");
	});

	it("redacts long base64 key material but keeps filesystem paths", () => {
		const redact = createRedactor([]);
		const key = Buffer.from(new Uint8Array(48).map((_, i) => (i * 37 + 11) % 256)).toString(
			"base64",
		);
		expect(redact(`key ${key}`)).toBe("key [redacted]");
		const path = "/var/folders/ab/cdefghijkl/T/bound/config/model/backends/really/deep/path";
		expect(redact(path)).toBe(path);
	});

	it("leaves short values alone so ordinary words survive", () => {
		const redact = createRedactor(["abc"]);
		expect(redact("abc config")).toBe("abc config");
	});
});
