// `bound doctor`: read-only health and configuration checks across config,
// database, daemon/service, model backends, sync, MCP/platforms, and sandbox
// readiness (#468). Every check reports pass / warn / fail / skip with the
// follow-up command to run. Output is redacted: no API key, OAuth token, PSK,
// or service.env value ever reaches the human or `--json` report.

import { Database } from "bun:sqlite";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve, win32 } from "node:path";
import {
	type ConfigError,
	countLiveCredentials,
	findActionableChallenges,
	findHostDoctorRowById,
	getSiteId,
	getSyncCryptoStatus,
	listClusterRemoteMcpServers,
	listMalformedClusterRemoteMcpKeys,
	listSyncState,
	loadVaultKeyRingFile,
	type OptionalConfigMap,
	readDatabaseHealth,
	selectActiveSealingKey,
} from "@bound/core";
import { resolveTokenStorePath } from "@bound/llm";
import { checkUnkernelSupport } from "@bound/sandbox";
import {
	type BuildInfo,
	getBuildInfo,
	loadBuildInfo,
	type ModelBackendsConfig,
	ok,
	type Result,
	resolveKeyringPublicKey,
} from "@bound/shared";
import { loadLocalPsk } from "@bound/sync";
import { type CliIO, defaultCliIO, errorMessage } from "../lib/cli-app.js";
import { resolveDataDir } from "../lib/db.js";
import { isPidAlive } from "../lib/pid.js";
import { parseServiceEnv } from "./service/env-file.js";
import { bunCommandRunner, type CommandRunner, type ServiceStatus } from "./service/manager.js";
import { serviceBinary, serviceBinDir } from "./service/paths.js";

type DoctorStatus = "pass" | "warn" | "fail" | "skip";

type DoctorGroup = "config" | "database" | "daemon" | "models" | "sync" | "mcp" | "sandbox";

interface DoctorCheck {
	readonly group: DoctorGroup;
	/** Stable machine id, e.g. `config.allowlist` or `models.backend.<id>`. */
	readonly id: string;
	readonly status: DoctorStatus;
	readonly summary: string;
	/** The exact follow-up an operator should run, when there is one. */
	readonly remediation?: string;
}

export interface DoctorReport {
	readonly ok: boolean;
	readonly counts: Record<DoctorStatus, number>;
	readonly checks: DoctorCheck[];
}

export interface DoctorArgs {
	readonly configDir: string;
	/** Web API base URL of the local daemon. Defaults to `http://localhost:${WEB_PORT ?? 3001}`. */
	readonly url?: string;
	readonly json: boolean;
}

/** Everything the loaders return; `modelBackends` errors are flattened to a message. */
interface DoctorConfigs {
	allowlist: Result<unknown, ConfigError>;
	modelBackends: Result<ModelBackendsConfig, string>;
	optional: OptionalConfigMap;
}

interface UnkernelSupportProbe {
	supported: boolean;
	target: string;
	reason?: string;
}

export interface DoctorDeps {
	io: CliIO;
	platform: NodeJS.Platform;
	env: NodeJS.ProcessEnv;
	execPath: string;
	now: () => number;
	fetch: (url: string, init?: RequestInit) => Promise<Response>;
	kill: (pid: number, signal: 0) => void;
	runner: CommandRunner;
	/** Read-only executable lookup in the supplied PATH. */
	which: (name: string, path: string) => string | null;
	loadConfigs: (configDir: string) => Promise<DoctorConfigs>;
	/** Service manager status, or an error string when the platform has no supported manager. */
	serviceStatus: () => Promise<Result<ServiceStatus, string>>;
	buildInfo: () => Promise<BuildInfo>;
	unkernelSupport: () => UnkernelSupportProbe;
	/** Per-request timeout for HTTP probes. */
	httpTimeoutMs: number;
}

const DEFAULT_HTTP_TIMEOUT_MS = 2_000;
/** A peer that has not synced within this window is reported as stale. */
const SYNC_STALE_MS = 15 * 60 * 1000;
/** WAL files above this size suggest checkpoints are not keeping up. */
const WAL_WARN_BYTES = 512 * 1024 * 1024;
const REDACTED = "[redacted]";

async function defaultLoadConfigs(configDir: string): Promise<DoctorConfigs> {
	const [core, shared, agent] = await Promise.all([
		import("@bound/core"),
		import("@bound/shared"),
		import("@bound/agent"),
	]);
	const allowlist = await core.loadConfigWithPrecedence(
		configDir,
		"allowlist",
		shared.allowlistSchema,
	);
	let modelBackends: Result<ModelBackendsConfig, string>;
	try {
		modelBackends = shared.ok(await agent.loadModelBackendsConfig(configDir));
	} catch (error) {
		modelBackends = shared.err(errorMessage(error));
	}
	return { allowlist, modelBackends, optional: await core.loadOptionalConfigs(configDir) };
}

async function defaultServiceStatus(platform: NodeJS.Platform, runner: CommandRunner) {
	const { selectServiceManager } = await import("./service/manager.js");
	const selected = selectServiceManager(platform, runner, process.getuid?.() ?? 0, {
		home: undefined,
		user: undefined,
	});
	if (!selected.ok) return selected;
	return ok(await selected.value.status());
}

async function defaultBuildInfo(): Promise<BuildInfo> {
	await loadBuildInfo();
	return getBuildInfo();
}

function resolveDeps(overrides: Partial<DoctorDeps>): DoctorDeps {
	const platform = overrides.platform ?? process.platform;
	const runner = overrides.runner ?? bunCommandRunner;
	return {
		io: defaultCliIO(),
		platform,
		env: process.env,
		execPath: process.execPath,
		now: () => Date.now(),
		fetch: (url, init) => fetch(url, init),
		kill: process.kill.bind(process),
		runner,
		which: (name, path) => Bun.which(name, { PATH: path }),
		loadConfigs: defaultLoadConfigs,
		serviceStatus: () => defaultServiceStatus(platform, runner),
		buildInfo: defaultBuildInfo,
		unkernelSupport: () => checkUnkernelSupport(),
		httpTimeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

/** Env var names whose values are treated as secrets. */
const SECRET_ENV_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PSK|AUTH)/i;

/** Shapes of credentials that must never appear even when not collected explicitly. */
const SECRET_PATTERNS: RegExp[] = [
	/\bBearer\s+[^\s"']+/gi,
	/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g,
	/\bgh[opsur]_[A-Za-z0-9]{8,}/g,
	/\bgithub_pat_[A-Za-z0-9_]{8,}/g,
	/\bAKIA[0-9A-Z]{12,}/g,
	/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g,
];

/** Long base64 runs: PSKs, SPKI keys, opaque tokens. */
const BASE64_RUN = /[A-Za-z0-9+/]{40,}={0,2}/g;

/**
 * A filesystem path is also a long `[A-Za-z0-9/]` run; base64 has a `/` only
 * once per ~64 characters and nearly always a digit, so a path's dense
 * slashes or missing digits keep it readable.
 */
function looksLikeBase64(run: string): boolean {
	const slashes = run.split("/").length - 1;
	return /[0-9]/.test(run) && slashes / run.length < 0.06;
}

/** URL userinfo (`scheme://user:pass@host`) keeps the scheme and host. */
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi;

/**
 * Builds a redactor that strips every collected secret value plus any
 * credential-shaped token. Values shorter than 6 characters are not
 * substring-replaced (they would shred ordinary words); the pattern pass
 * still catches real credentials.
 */
export function createRedactor(secrets: Iterable<string>): (text: string) => string {
	const values = [...new Set([...secrets].filter((s) => s.length >= 6))].sort(
		(a, b) => b.length - a.length,
	);
	return (text: string) => {
		let out = text;
		for (const value of values) out = out.split(value).join(REDACTED);
		out = out.replace(URL_USERINFO, `$1${REDACTED}@`);
		for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, REDACTED);
		return out.replace(BASE64_RUN, (run) => (looksLikeBase64(run) ? REDACTED : run));
	};
}

function collectStringLeaves(value: unknown, out: string[]): void {
	if (typeof value === "string") out.push(value);
	else if (Array.isArray(value)) for (const v of value) collectStringLeaves(v, out);
	else if (value !== null && typeof value === "object")
		for (const v of Object.values(value)) collectStringLeaves(v, out);
}

// ---------------------------------------------------------------------------
// Check runner
// ---------------------------------------------------------------------------

interface DoctorState {
	readonly args: DoctorArgs;
	readonly deps: DoctorDeps;
	readonly configDir: string;
	readonly dataDir: string;
	readonly checks: DoctorCheck[];
	readonly secrets: Set<string>;
	configs: DoctorConfigs | null;
	db: Database | null;
	siteId: string | null;
	daemonPidAlive: boolean;
	webReachable: boolean;
	webUrl: string;
}

function add(
	state: DoctorState,
	group: DoctorGroup,
	id: string,
	status: DoctorStatus,
	summary: string,
	remediation?: string,
): void {
	state.checks.push(
		remediation === undefined
			? { group, id, status, summary }
			: { group, id, status, summary, remediation },
	);
}

async function probeHttp(
	deps: DoctorDeps,
	url: string,
): Promise<{ ok: true; response: Response } | { ok: false; error: string }> {
	try {
		const response = await deps.fetch(url, { signal: AbortSignal.timeout(deps.httpTimeoutMs) });
		return { ok: true, response };
	} catch (error) {
		return { ok: false, error: errorMessage(error) };
	}
}

function configErrorText(error: ConfigError): string {
	const fields = Object.entries(error.fieldErrors)
		.filter(([, msgs]) => msgs.length > 0)
		.map(([field, msgs]) => `${field}: ${msgs.join("; ")}`);
	return fields.length > 0 ? `${error.message} (${fields.join(", ")})` : error.message;
}

// 1. Config & schema validation ---------------------------------------------

const OPTIONAL_CONFIG_KEYS = [
	"sync",
	"keyring",
	"psk",
	"mcp",
	"platforms",
	"network",
	"sandbox",
	"memory",
	"service",
] as const;

async function checkConfig(state: DoctorState): Promise<void> {
	const { configDir } = state;
	if (!existsSync(configDir)) {
		add(
			state,
			"config",
			"config.dir",
			"fail",
			`config directory ${configDir} does not exist`,
			"bound init --ollama (or another preset)",
		);
		return;
	}
	add(state, "config", "config.dir", "pass", `config directory ${configDir}`);

	let configs: DoctorConfigs;
	try {
		configs = await state.deps.loadConfigs(configDir);
	} catch (error) {
		add(state, "config", "config.load", "fail", `config loaders threw: ${errorMessage(error)}`);
		return;
	}
	state.configs = configs;

	if (configs.allowlist.ok) {
		add(state, "config", "config.allowlist", "pass", "allowlist loads and validates");
	} else {
		const e = configs.allowlist.error;
		add(
			state,
			"config",
			"config.allowlist",
			"fail",
			`${e.filename}: ${configErrorText(e)}`,
			e.notFound ? "bound init" : `fix ${join(configDir, e.filename)}`,
		);
	}

	if (configs.modelBackends.ok) {
		for (const b of configs.modelBackends.value.backends)
			if (b.api_key) state.secrets.add(b.api_key);
		add(
			state,
			"config",
			"config.model_backends",
			"pass",
			`model_backends loads (${configs.modelBackends.value.backends.length} backend(s))`,
		);
	} else {
		add(
			state,
			"config",
			"config.model_backends",
			"fail",
			configs.modelBackends.error,
			"fix config/model_backends.js or model_backends.json (bound init writes a template)",
		);
	}

	const psk = configs.optional.psk;
	if (psk?.ok) for (const value of Object.values(psk.value.peers)) state.secrets.add(value);

	for (const key of OPTIONAL_CONFIG_KEYS) {
		const result = configs.optional[key];
		if (result === undefined) {
			add(state, "config", `config.${key}`, "skip", `${key}.js/.json not present`);
		} else if (result.ok) {
			add(state, "config", `config.${key}`, "pass", `${key} loads and validates`);
		} else {
			add(
				state,
				"config",
				`config.${key}`,
				"fail",
				`${result.error.filename}: ${configErrorText(result.error)}`,
				`fix ${join(configDir, result.error.filename)}`,
			);
		}
	}
}

// 2. Database & paths -------------------------------------------------------

function checkDatabase(state: DoctorState): void {
	const dbPath = join(state.dataDir, "bound.db");
	if (!existsSync(dbPath)) {
		add(
			state,
			"database",
			"database.file",
			"warn",
			`${dbPath} does not exist yet`,
			"bound start (creates the database on first boot)",
		);
	} else {
		let db: Database | null = null;
		try {
			db = new Database(dbPath, { readonly: true });
			const health = readDatabaseHealth(db);
			const verdict = health.quickCheck;
			if (verdict === "ok") {
				add(
					state,
					"database",
					"database.integrity",
					"pass",
					`${dbPath} opens read-only; quick_check ok`,
				);
			} else {
				add(
					state,
					"database",
					"database.integrity",
					"fail",
					`quick_check reported: ${verdict}`,
					"stop bound and restore from a backup (boundctl restore)",
				);
			}
			const mode = health.journalMode;
			if (mode.toLowerCase() === "wal") {
				add(state, "database", "database.wal", "pass", "journal_mode=wal");
			} else {
				add(
					state,
					"database",
					"database.wal",
					"warn",
					`journal_mode=${mode} (bound runs in WAL mode)`,
					"bound start (re-applies WAL mode)",
				);
			}
			state.db = db;
			db = null;
		} catch (error) {
			add(
				state,
				"database",
				"database.integrity",
				"fail",
				`cannot open ${dbPath}: ${errorMessage(error)}`,
				"check file permissions and free disk space",
			);
		} finally {
			db?.close();
		}
		const walPath = `${dbPath}-wal`;
		if (existsSync(walPath)) {
			const size = statSync(walPath).size;
			if (size > WAL_WARN_BYTES) {
				add(
					state,
					"database",
					"database.wal_size",
					"warn",
					`${walPath} is ${Math.round(size / 1024 / 1024)} MiB`,
					"restart bound to checkpoint the WAL (bound service restart)",
				);
			}
		}
		if (state.db) {
			try {
				const siteId = getSiteId(state.db);
				state.siteId = siteId === "unknown" ? null : siteId;
			} catch {
				state.siteId = null;
			}
		}
	}

	const envFile = join(state.dataDir, "service.env");
	if (!existsSync(envFile)) {
		add(
			state,
			"database",
			"database.service_env",
			"skip",
			"service.env not present (service not installed or no variables)",
		);
		return;
	}
	try {
		const parsed = parseServiceEnv(readFileSync(envFile, "utf-8"));
		if (parsed.ok) for (const value of parsed.value.values()) state.secrets.add(value);
	} catch {
		// Permission errors surface below.
	}
	if (state.deps.platform === "win32") {
		add(state, "database", "database.service_env", "pass", `${envFile} present`);
		return;
	}
	const mode = statSync(envFile).mode & 0o777;
	if (mode === 0o600) {
		add(state, "database", "database.service_env", "pass", `${envFile} is 0600`);
	} else {
		add(
			state,
			"database",
			"database.service_env",
			"fail",
			`${envFile} is 0${mode.toString(8)}; it holds secrets and must be 0600`,
			`chmod 600 ${envFile}`,
		);
	}
}

// 3. Daemon & service liveness ----------------------------------------------

/**
 * Vault readiness (#493, R-CS3/R-CS8/R-CS31): `<data_dir>/vault.key` exists,
 * parses, is owner-only, and holds an active sealing key when live credentials
 * exist. Reports key ids and counts only, never key material.
 */
function checkVault(state: DoctorState): void {
	const path = join(state.dataDir, "vault.key");
	let liveCredentials: number | null = null;
	if (state.db) {
		try {
			liveCredentials = countLiveCredentials(state.db);
		} catch {
			// A pre-#493 database has no credentials table yet.
			liveCredentials = 0;
		}
	}
	const sync = state.configs?.optional.sync;
	const isSpoke = Boolean(sync?.ok && (sync.value as { hub?: string }).hub);
	const credentialsText =
		liveCredentials === null ? "credential count unknown" : `${liveCredentials} live credential(s)`;

	if (!existsSync(path)) {
		if (liveCredentials !== null && liveCredentials > 0) {
			add(
				state,
				"database",
				"database.vault_key",
				isSpoke ? "warn" : "fail",
				isSpoke
					? `${path} is absent with ${credentialsText}; this spoke cannot decrypt them until it syncs a key from the hub`
					: `${path} is absent but ${credentialsText} exist; bound start fails closed`,
				isSpoke
					? "start bound and let it connect to the hub (VAULT_KEY_SYNC supplies the key)"
					: "restore vault.key from a backup of this data dir",
			);
			return;
		}
		add(
			state,
			"database",
			"database.vault_key",
			"skip",
			isSpoke
				? `${path} not present yet (a spoke receives its key from the hub)`
				: `${path} not present yet (bound start creates it)`,
		);
		return;
	}

	let ring: ReturnType<typeof loadVaultKeyRingFile>;
	try {
		ring = loadVaultKeyRingFile(path);
	} catch (error) {
		// VaultKeyRingError messages name the failing field, never key bytes.
		add(
			state,
			"database",
			"database.vault_key",
			"fail",
			`${path} is unreadable or malformed: ${errorMessage(error)}`,
			"restore vault.key from a backup; bound start refuses to run with a corrupted ring",
		);
		return;
	}
	if (!ring) return;
	const entries = Object.values(ring.keys);
	const active = entries.filter((e) => e.status === "active").length;
	const pruned = entries.length - active;
	const sealing = selectActiveSealingKey(ring);
	if (!sealing && liveCredentials !== null && liveCredentials > 0) {
		add(
			state,
			"database",
			"database.vault_key",
			isSpoke ? "warn" : "fail",
			`${path} has no active sealing key but ${credentialsText} exist`,
			isSpoke
				? "start bound and let it sync the vault key from the hub"
				: "restore vault.key from a backup",
		);
	} else {
		add(
			state,
			"database",
			"database.vault_key",
			"pass",
			`${path} valid: ${active} active, ${pruned} pruned key(s); sealing key ${sealing?.keyId ?? "none"}; ${credentialsText}`,
		);
	}

	if (state.deps.platform === "win32") return;
	const mode = statSync(path).mode & 0o777;
	if (mode !== 0o600) {
		add(
			state,
			"database",
			"database.vault_key_mode",
			"warn",
			`${path} is mode ${mode.toString(8).padStart(4, "0")}, expected 0600`,
			`chmod 600 ${path}`,
		);
	}
}

async function checkDaemon(state: DoctorState): Promise<void> {
	const { deps } = state;
	const pidFile = join(state.dataDir, "bound.pid");
	let pid: number | null = null;
	if (existsSync(pidFile)) {
		const parsed = Number.parseInt(readFileSync(pidFile, "utf-8").trim(), 10);
		pid = Number.isInteger(parsed) && parsed > 0 ? parsed : null;
	}
	if (pid === null) {
		add(
			state,
			"daemon",
			"daemon.pid",
			"warn",
			`no daemon PID in ${pidFile}`,
			"bound start (or bound service install)",
		);
	} else {
		if (isPidAlive(pid, deps.kill)) {
			state.daemonPidAlive = true;
			add(state, "daemon", "daemon.pid", "pass", `daemon pid ${pid} is running`);
		} else {
			add(
				state,
				"daemon",
				"daemon.pid",
				"warn",
				`stale PID file: pid ${pid} is not running`,
				"bound start (or bound service restart)",
			);
		}
	}

	const probe = await probeHttp(deps, `${state.webUrl}/api/status`);
	if (probe.ok && probe.response.ok) {
		state.webReachable = true;
		let uptime = "";
		try {
			const body = (await probe.response.json()) as { host_info?: { uptime_seconds?: number } };
			if (typeof body.host_info?.uptime_seconds === "number")
				uptime = `, uptime ${body.host_info.uptime_seconds}s`;
		} catch {
			// Reachability is what matters.
		}
		add(state, "daemon", "daemon.web", "pass", `web API reachable at ${state.webUrl}${uptime}`);
	} else {
		const why = probe.ok ? `HTTP ${probe.response.status}` : probe.error;
		add(
			state,
			"daemon",
			"daemon.web",
			state.daemonPidAlive ? "fail" : "warn",
			`web API not reachable at ${state.webUrl} (${why})`,
			state.daemonPidAlive
				? "check logs/bound.log; WEB_PORT / WEB_BIND_HOST may differ (pass --url)"
				: "bound start",
		);
	}

	let service: Result<ServiceStatus, string>;
	try {
		service = await deps.serviceStatus();
	} catch (error) {
		service = { ok: false, error: errorMessage(error) };
	}
	if (!service.ok) {
		add(state, "daemon", "daemon.service", "skip", `service manager unavailable: ${service.error}`);
	} else if (!service.value.installed) {
		add(
			state,
			"daemon",
			"daemon.service",
			"skip",
			`no ${service.value.manager} service installed`,
			"bound service install (optional: start at login and restart on crash)",
		);
	} else if (service.value.active) {
		add(
			state,
			"daemon",
			"daemon.service",
			"pass",
			`${service.value.manager} service active (${service.value.detail})`,
		);
	} else {
		add(
			state,
			"daemon",
			"daemon.service",
			"warn",
			`${service.value.manager} service installed but inactive (${service.value.detail})`,
			"bound service restart (or bound service status for details)",
		);
	}

	const info = await deps.buildInfo();
	const host = state.db && state.siteId ? findHostRow(state.db, state.siteId) : null;
	if (info.version === "dev") {
		add(
			state,
			"daemon",
			"daemon.version",
			"skip",
			`binary is a source build (${info.commitHash}); version comparison skipped`,
		);
	} else if (!host?.version) {
		add(
			state,
			"daemon",
			"daemon.version",
			"skip",
			`binary ${info.version}; daemon has not recorded a version`,
		);
	} else if (host.version === info.version) {
		add(state, "daemon", "daemon.version", "pass", `binary and daemon both ${info.version}`);
	} else {
		add(
			state,
			"daemon",
			"daemon.version",
			"warn",
			`binary is ${info.version} but the daemon last booted ${host.version}`,
			"bound service restart (or restart bound start) to run the installed binary",
		);
	}
}

function findHostRow(db: Database, siteId: string) {
	try {
		return findHostDoctorRowById(db, siteId);
	} catch {
		return null;
	}
}

// 4. Model backends & credentials -------------------------------------------

function isLocalUrl(url: string): boolean {
	try {
		const host = new URL(url).hostname;
		return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
	} catch {
		return false;
	}
}

async function checkModels(state: DoctorState): Promise<void> {
	const config = state.configs?.modelBackends;
	if (!config?.ok) {
		add(state, "models", "models.config", "skip", "model_backends did not load; see config checks");
		return;
	}
	const backends = config.value.backends;
	if (backends.length === 0) {
		add(
			state,
			"models",
			"models.backends",
			"warn",
			"no local backends; add one to the models section, or use models on other cluster hosts",
		);
	}

	for (const b of backends) {
		const id = `models.backend.${b.id}`;
		if (b.provider === "chatgpt-oauth" || b.provider === "github-copilot") {
			const path = resolveTokenStorePath(state.configDir, b.provider, b.token_store_path);
			const flag = b.provider === "chatgpt-oauth" ? "--chatgpt" : "--copilot";
			const login = `bound login ${flag}${b.token_store_path ? ` --token-store-path ${b.token_store_path}` : ""}`;
			if (!existsSync(path)) {
				add(state, "models", id, "fail", `${b.id}: no OAuth token store at ${path}`, login);
				continue;
			}
			let tokens: Record<string, unknown> | null = null;
			try {
				const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
				if (parsed && typeof parsed === "object") tokens = parsed as Record<string, unknown>;
			} catch {
				tokens = null;
			}
			if (tokens) {
				const leaves: string[] = [];
				collectStringLeaves(tokens, leaves);
				for (const leaf of leaves) state.secrets.add(leaf);
			}
			if (
				!tokens ||
				typeof tokens.accessToken !== "string" ||
				typeof tokens.accessTokenExpiresAt !== "number"
			) {
				add(
					state,
					"models",
					id,
					"fail",
					`${b.id}: token store ${path} is not a valid ${b.provider} token bundle`,
					login,
				);
				continue;
			}
			const expired = tokens.accessTokenExpiresAt <= state.deps.now();
			const refreshable = typeof tokens.refreshToken === "string" && tokens.refreshToken.length > 0;
			if (!expired) {
				add(
					state,
					"models",
					id,
					"pass",
					`${b.id}: ${b.provider} token valid until ${new Date(tokens.accessTokenExpiresAt).toISOString()}`,
				);
			} else if (refreshable) {
				add(
					state,
					"models",
					id,
					"pass",
					`${b.id}: ${b.provider} access token expired; the refresh token renews it on next use`,
				);
			} else {
				add(
					state,
					"models",
					id,
					"fail",
					`${b.id}: ${b.provider} access token expired and no refresh token is stored`,
					login,
				);
			}
			continue;
		}
		if (b.api_key !== undefined && b.api_key.trim() === "") {
			add(
				state,
				"models",
				id,
				"fail",
				`${b.id}: api_key is empty`,
				"set api_key (or an environment reference to it) in model_backends; for a service, bound service install --env KEY",
			);
			continue;
		}
		if (b.base_url && isLocalUrl(b.base_url)) {
			const probe = await probeHttp(state.deps, b.base_url);
			if (probe.ok) {
				add(
					state,
					"models",
					id,
					"pass",
					`${b.id}: local endpoint ${b.base_url} reachable (HTTP ${probe.response.status})`,
				);
			} else {
				add(
					state,
					"models",
					id,
					"warn",
					`${b.id}: local endpoint ${b.base_url} unreachable (${probe.error})`,
					b.base_url.includes(":11434") ? "ollama serve" : `start the server behind ${b.base_url}`,
				);
			}
			continue;
		}
		add(
			state,
			"models",
			id,
			"pass",
			`${b.id}: ${b.provider}${b.model ? ` ${b.model}` : " namespace"} configured`,
		);
	}

	if (!state.webReachable) return;
	const probe = await probeHttp(state.deps, `${state.webUrl}/api/status/models`);
	if (!probe.ok || !probe.response.ok) return;
	let advertised: Set<string>;
	try {
		const body = (await probe.response.json()) as {
			models?: Array<{ id?: unknown; via?: unknown }>;
		};
		advertised = new Set(
			(body.models ?? [])
				.filter((m) => m.via === "local" && typeof m.id === "string")
				.map((m) => m.id as string),
		);
	} catch {
		return;
	}
	const unready = backends
		.filter((b) => b.model !== undefined && !advertised.has(b.id))
		.map((b) => b.id);
	if (unready.length > 0) {
		add(
			state,
			"models",
			"models.readiness",
			"warn",
			`running daemon does not serve: ${unready.join(", ")}`,
			"check logs/bound.log for backend readiness errors, then boundctl config-reload",
		);
	} else {
		add(
			state,
			"models",
			"models.readiness",
			"pass",
			`running daemon serves ${advertised.size} local model(s)`,
		);
	}
}

// 5. Multi-host sync --------------------------------------------------------

function sameUrl(a: string, b: string): boolean {
	const norm = (u: string) => u.trim().replace(/\/+$/, "").toLowerCase();
	return norm(a) === norm(b);
}

async function checkSync(state: DoctorState): Promise<void> {
	const optional = state.configs?.optional;
	const sync = optional?.sync;
	const keyring = optional?.keyring;
	if (!sync && !keyring) {
		add(state, "sync", "sync.config", "skip", "single host (no sync.json or keyring.json)");
		return;
	}
	if (sync && !sync.ok) {
		add(state, "sync", "sync.config", "skip", "sync config invalid; see config checks");
		return;
	}
	const syncValue = sync?.ok ? sync.value : undefined;
	const hub = syncValue?.hub;
	add(
		state,
		"sync",
		"sync.role",
		"pass",
		hub
			? `spoke of hub ${hub}; crypto suite ${syncValue?.crypto_suite}`
			: `hub (no sync.hub); crypto suite ${syncValue?.crypto_suite ?? "default"}`,
	);

	if (keyring?.ok) {
		const hosts = Object.entries(keyring.value.hosts);
		const missingKey = hosts
			.filter(([, h]) => resolveKeyringPublicKey(h, "ml-dsa-87") === null)
			.map(([n]) => n);
		if (missingKey.length > 0) {
			add(
				state,
				"sync",
				"sync.keyring",
				"fail",
				`keyring host(s) without a valid ml-dsa-87 public key: ${missingKey.join(", ")}`,
				"copy each host's public key (boundctl keygen prints it) into keyring.json",
			);
		} else {
			add(
				state,
				"sync",
				"sync.keyring",
				"pass",
				`keyring lists ${hosts.length} host(s) with ML-DSA-87 keys`,
			);
		}
		if (hub && !hosts.some(([, h]) => h.url !== undefined && sameUrl(h.url, hub))) {
			add(
				state,
				"sync",
				"sync.hub_keyring",
				"warn",
				`no keyring host has url ${hub}`,
				"set the hub entry's url in keyring.json to match sync.hub",
			);
		}
	} else if (hub && !keyring) {
		add(
			state,
			"sync",
			"sync.keyring",
			"warn",
			"spoke has no keyring.json; the hub's public key is not pinned",
			"add the hub's ML-DSA-87 public key to config/keyring.json",
		);
	}

	if (hub) {
		const pskPath = join(state.dataDir, "host.psk");
		if (existsSync(pskPath)) {
			try {
				const raw = readFileSync(pskPath, "utf-8").trim();
				if (raw) state.secrets.add(raw);
			} catch {
				// loadLocalPsk below reports it.
			}
		}
		try {
			const psk = loadLocalPsk(state.dataDir);
			add(
				state,
				"sync",
				"sync.psk",
				"pass",
				psk ? "host.psk present and well-formed" : "no host.psk (pre-shared key not configured)",
			);
		} catch (error) {
			add(
				state,
				"sync",
				"sync.psk",
				"fail",
				`host.psk is malformed: ${errorMessage(error)}`,
				`regenerate the pre-shared key and replace ${pskPath} (and the hub's psk.peers entry in config.{js,json})`,
			);
		}
	} else if (optional?.psk?.ok) {
		add(
			state,
			"sync",
			"sync.psk",
			"pass",
			`psk.json protects ${Object.keys(optional.psk.value.peers).length} peer(s)`,
		);
	}

	const db = state.db;
	if (!db) return;
	try {
		const recorded = getSyncCryptoStatus(db);
		if (recorded && syncValue && recorded.suite !== syncValue.crypto_suite) {
			add(
				state,
				"sync",
				"sync.crypto_suite",
				"warn",
				`sync.json sets ${syncValue.crypto_suite} but the daemon booted ${recorded.suite}`,
				"bound service restart (crypto suite changes need a restart)",
			);
		}
		const peers = listSyncState(db);
		if (peers.length === 0) {
			add(
				state,
				"sync",
				"sync.peers",
				hub ? "warn" : "skip",
				"no peer sync state recorded",
				hub ? "bound start, then boundctl sync-status" : undefined,
			);
			return;
		}
		const now = state.deps.now();
		for (const peer of peers) {
			const short = peer.peer_site_id.slice(0, 8);
			const last = peer.last_sync_at ? Date.parse(peer.last_sync_at) : Number.NaN;
			const errors = peer.sync_errors ?? 0;
			const reconnect = hub
				? "boundctl sync-reconnect"
				: "boundctl sync-status (on the spoke: boundctl sync-reconnect)";
			if (Number.isNaN(last)) {
				add(state, "sync", `sync.peer.${short}`, "warn", `peer ${short}: never synced`, reconnect);
			} else if (now - last > SYNC_STALE_MS) {
				add(
					state,
					"sync",
					`sync.peer.${short}`,
					"warn",
					`peer ${short}: last sync ${Math.round((now - last) / 60000)} min ago${errors > 0 ? `, ${errors} error(s)` : ""}`,
					reconnect,
				);
			} else if (errors > 0) {
				add(
					state,
					"sync",
					`sync.peer.${short}`,
					"warn",
					`peer ${short}: fresh but ${errors} sync error(s) recorded`,
					"boundctl sync-status; check logs/bound.log",
				);
			} else {
				add(
					state,
					"sync",
					`sync.peer.${short}`,
					"pass",
					`peer ${short}: synced ${Math.round((now - last) / 1000)}s ago`,
				);
			}
		}
	} catch (error) {
		add(state, "sync", "sync.peers", "warn", `could not read sync state: ${errorMessage(error)}`);
	}
}

// 6. MCP servers & platform connectors --------------------------------------

function parseServerNames(raw: string | null | undefined): string[] | null {
	if (!raw) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return null;
		return parsed
			.map((v) =>
				typeof v === "string"
					? v
					: v && typeof v === "object" && "name" in v
						? String(v.name)
						: null,
			)
			.filter((v): v is string => v !== null);
	} catch {
		return null;
	}
}

async function checkMcp(state: DoctorState): Promise<void> {
	const optional = state.configs?.optional;
	const mcp = optional?.mcp;
	const localNames = mcp?.ok ? mcp.value.servers.map((s) => s.name) : [];
	// Cluster-registered remote MCP servers (#492) connect on every host too.
	let clusterNames: string[] = [];
	if (state.db) {
		try {
			clusterNames = listClusterRemoteMcpServers(state.db)
				.map((entry) => entry.server.name)
				.filter((name) => !localNames.includes(name));
			const malformed = listMalformedClusterRemoteMcpKeys(state.db);
			if (malformed.length > 0) {
				add(
					state,
					"mcp",
					"mcp.cluster",
					"warn",
					`malformed cluster MCP registration(s): ${malformed.join(", ")}`,
					"re-register with boundctl mcp update <name>, or remove with boundctl mcp remove <name>",
				);
			}
		} catch {
			// Pre-#492 schema or unreadable DB: treat as no cluster servers.
		}
	}
	if (!mcp && clusterNames.length === 0) {
		add(state, "mcp", "mcp.config", "skip", "no mcp.json");
	} else if (!mcp || mcp.ok) {
		const names = [...localNames, ...clusterNames];
		const detail =
			clusterNames.length > 0
				? `${names.length} MCP server(s) configured (${localNames.length} local, ${clusterNames.length} cluster)`
				: `${names.length} MCP server(s) configured`;
		add(state, "mcp", "mcp.config", "pass", detail);
		const running = state.daemonPidAlive || state.webReachable;
		if (running && state.db && state.siteId) {
			const host = findHostRow(state.db, state.siteId);
			const connected = parseServerNames(host?.mcp_servers);
			if (connected) {
				const missing = names.filter((n) => !connected.includes(n));
				if (missing.length > 0) {
					add(
						state,
						"mcp",
						"mcp.connected",
						"warn",
						`configured but not connected: ${missing.join(", ")}`,
						`check logs/bound.log; for OAuth servers: bound login --mcp ${missing[0]}`,
					);
				} else {
					add(
						state,
						"mcp",
						"mcp.connected",
						"pass",
						`all ${names.length} configured server(s) connected`,
					);
				}
			}
		}
	}

	if (state.db) {
		try {
			const challenges = findActionableChallenges(state.db);
			if (challenges.length === 0) {
				add(state, "mcp", "mcp.oauth", "pass", "no pending MCP OAuth challenges");
			}
			for (const c of challenges) {
				add(
					state,
					"mcp",
					`mcp.oauth.${c.server_name}`,
					"warn",
					`MCP server ${c.server_name}: OAuth challenge ${c.status}${c.failure_reason ? ` (${c.failure_reason})` : ""}`,
					`bound login --challenge ${c.id}`,
				);
			}
		} catch {
			// Pre-OAuth schema: nothing to report.
		}
	}

	const platforms = optional?.platforms;
	if (!platforms) {
		add(state, "mcp", "mcp.platforms", "skip", "no platforms.json");
	} else if (platforms.ok) {
		const connectors = platforms.value.connectors as Array<{ platform?: unknown }>;
		const kinds = connectors.map((c) => String(c.platform ?? "connector"));
		add(
			state,
			"mcp",
			"mcp.platforms",
			"pass",
			`${connectors.length} platform connector(s) configured${kinds.length ? ` (${kinds.join(", ")})` : ""}`,
		);
		if (connectors.length > 0 && !state.webReachable && !state.daemonPidAlive) {
			add(
				state,
				"mcp",
				"mcp.platforms.leader",
				"warn",
				"connectors are configured but the daemon is not running, so none can hold leadership",
				"bound start",
			);
		}
	}
}

// 7. Sandbox readiness ------------------------------------------------------

function checkWindowsPath(state: DoctorState): void {
	const { deps, dataDir } = state;
	if (deps.platform !== "win32") return;
	const binDir = serviceBinDir(dataDir);
	const path = Object.entries(deps.env).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
	for (const name of ["bound", "boundctl", "boundless"]) {
		const canonical = serviceBinary(dataDir, name);
		if (!existsSync(canonical) || !statSync(canonical).isFile()) continue;
		const resolved = deps.which(name, path);
		const id = `daemon.path.${name}`;
		if (resolved === null) {
			add(state, "daemon", id, "skip", `${name} not found on PATH`);
			continue;
		}
		const matches =
			win32.normalize(resolved).toLowerCase() === win32.normalize(canonical).toLowerCase();
		add(
			state,
			"daemon",
			id,
			matches ? "pass" : "warn",
			matches
				? `PATH resolves ${name} to the canonical binary ${canonical}`
				: `PATH resolves ${name} to ${resolved}, outside the canonical directory ${binDir}; service upgrades do not update this copy`,
			matches
				? undefined
				: `rerun the Windows installer in PowerShell: irm https://bound-agents.github.io/bound/install.ps1 | iex ; use the same data directory ${dataDir}, put ${binDir} before stale copies on PATH, then open a new terminal and run bound doctor`,
		);
	}
}

async function checkSandbox(state: DoctorState): Promise<void> {
	const { deps } = state;
	const unkernel = deps.unkernelSupport();
	if (unkernel.supported) {
		add(
			state,
			"sandbox",
			"sandbox.unkernel",
			"pass",
			`bms_bash unkernel supported on ${unkernel.target}`,
		);
	} else {
		add(
			state,
			"sandbox",
			"sandbox.unkernel",
			"warn",
			`bms_bash unkernel unavailable on ${unkernel.target}: ${unkernel.reason ?? "unknown"}`,
			"run a Bun release with WebAssembly JSPI (upgrade bound)",
		);
	}

	if (deps.platform === "darwin") {
		if (existsSync("/usr/bin/sandbox-exec")) {
			add(
				state,
				"sandbox",
				"sandbox.boundless",
				"pass",
				"seatbelt (/usr/bin/sandbox-exec) available for boundless_shell",
			);
		} else {
			add(
				state,
				"sandbox",
				"sandbox.boundless",
				"warn",
				"/usr/bin/sandbox-exec missing; boundless_shell cannot confine writes",
				"reinstall the macOS command-line tools or use /sandbox off per thread",
			);
		}
	} else if (deps.platform === "linux") {
		const result = await deps.runner.run(["bwrap", "--ro-bind", "/", "/", "true"]);
		if (result.code === 0) {
			add(
				state,
				"sandbox",
				"sandbox.boundless",
				"pass",
				"bubblewrap available and user namespaces work",
			);
		} else if (result.code === 127) {
			add(
				state,
				"sandbox",
				"sandbox.boundless",
				"warn",
				"bubblewrap (bwrap) not installed; boundless_shell cannot confine writes",
				"install bubblewrap (apt install bubblewrap / dnf install bubblewrap)",
			);
		} else {
			add(
				state,
				"sandbox",
				"sandbox.boundless",
				"warn",
				`bwrap failed (exit ${result.code}): ${result.stderr.trim().split("\n")[0] ?? ""}`,
				"enable unprivileged user namespaces (sysctl kernel.unprivileged_userns_clone=1 or the AppArmor userns profile)",
			);
		}
	} else if (deps.platform === "win32") {
		const helper = join(dirname(deps.execPath), "bound-lowbox.exe");
		if (!existsSync(helper)) {
			add(
				state,
				"sandbox",
				"sandbox.boundless",
				"warn",
				`${helper} not found; boundless cannot start the lowbox sandbox`,
				"reinstall the release binaries (bound-lowbox.exe ships beside boundless.exe)",
			);
			return;
		}
		const result = await deps.runner.run([helper, "check-host"]);
		if (result.code === 0) {
			add(state, "sandbox", "sandbox.boundless", "pass", "AppContainer lowbox host grants present");
		} else {
			add(
				state,
				"sandbox",
				"sandbox.boundless",
				"warn",
				`lowbox check-host reported missing grants: ${result.stdout.trim() || result.stderr.trim()}`,
				"boundless --setup-sandbox (from an elevated terminal, once)",
			);
		}
	} else {
		add(
			state,
			"sandbox",
			"sandbox.boundless",
			"skip",
			`no boundless sandbox backend for ${deps.platform}`,
		);
	}
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const GROUP_TITLES: Record<DoctorGroup, string> = {
	config: "Configuration",
	database: "Database & paths",
	daemon: "Daemon & service",
	models: "Model backends",
	sync: "Multi-host sync",
	mcp: "MCP & platforms",
	sandbox: "Sandbox",
};

const MARKERS: Record<DoctorStatus, string> = {
	pass: "[pass]",
	warn: "[warn]",
	fail: "[FAIL]",
	skip: "[skip]",
};

export function renderHuman(report: DoctorReport): string {
	const lines: string[] = [];
	for (const group of Object.keys(GROUP_TITLES) as DoctorGroup[]) {
		const checks = report.checks.filter((c) => c.group === group);
		if (checks.length === 0) continue;
		lines.push(GROUP_TITLES[group]);
		for (const check of checks) {
			lines.push(`  ${MARKERS[check.status]} ${check.summary}`);
			if (check.remediation && check.status !== "pass")
				lines.push(`         -> ${check.remediation}`);
		}
		lines.push("");
	}
	const { pass, warn, fail, skip } = report.counts;
	lines.push(`${pass} passed, ${warn} warning(s), ${fail} failed, ${skip} skipped`);
	lines.push(report.ok ? "bound doctor: OK" : "bound doctor: problems found");
	return lines.join("\n");
}

/** Runs every check and returns the redacted report. Never writes. */
export async function collectDoctorReport(
	args: DoctorArgs,
	overrides: Partial<DoctorDeps> = {},
): Promise<DoctorReport> {
	const deps = resolveDeps(overrides);
	const configDir = resolve(args.configDir);
	const secrets = new Set<string>();
	for (const [name, value] of Object.entries(deps.env)) {
		if (value && SECRET_ENV_NAME.test(name)) secrets.add(value);
	}
	const state: DoctorState = {
		args,
		deps,
		configDir,
		dataDir: resolveDataDir(configDir),
		checks: [],
		secrets,
		configs: null,
		db: null,
		siteId: null,
		daemonPidAlive: false,
		webReachable: false,
		webUrl: (args.url ?? `http://localhost:${deps.env.WEB_PORT || "3001"}`).replace(/\/+$/, ""),
	};
	try {
		await checkConfig(state);
		checkDatabase(state);
		checkVault(state);
		checkWindowsPath(state);
		await checkDaemon(state);
		await checkModels(state);
		await checkSync(state);
		await checkMcp(state);
		await checkSandbox(state);
	} finally {
		state.db?.close();
	}
	const redact = createRedactor(state.secrets);
	const checks = state.checks.map((c) => ({
		...c,
		summary: redact(c.summary),
		...(c.remediation !== undefined ? { remediation: redact(c.remediation) } : {}),
	}));
	const counts: Record<DoctorStatus, number> = { pass: 0, warn: 0, fail: 0, skip: 0 };
	for (const c of checks) counts[c.status]++;
	return { ok: counts.fail === 0, counts, checks };
}

/** `bound doctor`: exit 0 when nothing failed (warnings allowed), 1 otherwise. */
export async function runDoctor(
	args: DoctorArgs,
	overrides: Partial<DoctorDeps> = {},
): Promise<number> {
	const io = overrides.io ?? defaultCliIO();
	let report: DoctorReport;
	try {
		report = await collectDoctorReport(args, { ...overrides, io });
	} catch (error) {
		const redact = createRedactor([]);
		io.error(`bound doctor failed: ${redact(errorMessage(error))}`);
		return 1;
	}
	io.log(args.json ? JSON.stringify(report, null, 2) : renderHuman(report));
	return report.ok ? 0 : 1;
}
