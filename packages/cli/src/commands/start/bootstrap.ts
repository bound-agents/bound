/**
 * Bootstrap phase: config loading, PID lockfile, AppContext creation,
 * ML-DSA-87 host keypair, user seeding, host registration, and crash recovery.
 */
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	copyFileSync,
	existsSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
	loadModelBackendsConfig,
	recoverRelayOwnedClientToolCalls,
	resolveTopologyRole,
	seedBundledSkills,
} from "@bound/agent";
import type { AppContext } from "@bound/core";
import {
	createAppContext,
	DEFERRED_ACK_KINDS,
	dangerouslyExecuteRawWrite,
	findHostRowForChangeLog,
	findUserIdById,
	INTERRUPTED_TOOL_USE_SCAN_SQL,
	insertRow,
	listInterruptedToolUseThreadIds,
	listThreadsWithPendingClientToolCalls,
	normalizeEdgeRelations,
	resetProcessingClientToolCalls,
	resetProcessingDurableWork,
	resetTransferringLocalDurableWork,
	updateRow,
	withChangeLog,
} from "@bound/core";
import { installAiSdkWarningHook } from "@bound/llm";
import {
	BOUND_NAMESPACE,
	createLogger,
	DEFAULT_CRYPTO_SUITE,
	deterministicUUID,
	formatError,
	getBuildInfo,
	loadBuildInfo,
} from "@bound/shared";
import { clearColumnCache, type HostKeypair, loadSuiteKeypair } from "@bound/sync";
import { prepareDataDir } from "../../lib/data-dir-acl";
import { resolveDataDir } from "../../lib/db";
import { isPidAlive } from "../../lib/pid.js";
import { timeStep, timeStepAsync } from "./phase-timing.js";

// Build metadata (generated at compile time, gitignored). The shared loader
// idempotently dynamically-imports the generated file with a "dev"/"unknown"
// fallback when running from source.
await loadBuildInfo();
const { commitHash: COMMIT_HASH, buildTime: BUILD_TIME, version: VERSION } = getBuildInfo();

const bootstrapLogger = createLogger("@bound/cli", "start-bootstrap");

/**
 * SQL run during crash recovery to release tasks the previous process left in
 * `status = 'running'` with a stale or missing heartbeat. Exported so tests can
 * prepare the exact same statement the bootstrap path uses — keeping production
 * and test in lockstep prevents the divergence that previously hid a syntax
 * error in this string.
 *
 * Executed via dangerouslyExecuteRawWrite (the sanctioned outbox-bypass seam),
 * so this constant no longer needs to keep the `UPDATE tasks` keyword on a
 * marked single line — the validator now only permits the chokepoint call.
 */
export const STALE_TASK_RESET_SQL =
	"UPDATE tasks SET status = 'pending', lease_id = NULL, claimed_by = NULL, claimed_at = NULL WHERE status = 'running' AND claimed_by = ?";

/**
 * Crash-recovery scan for threads whose last meaningful message is a tool_call
 * or tool_result written by this site, with no following assistant turn or
 * interrupt notice. Runs on every daemon boot.
 *
 * Scoping the trailing tool message to the booting site is the ownership gate:
 * boot proves this site's previous process is gone, but says nothing about a
 * peer that may still be executing its own trailing tool turn. Without this
 * predicate, any peer restart can inject a false interruption notice into a
 * healthy loop elsewhere in the cluster. `host_origin` carries the stable site
 * ID on agent-authored tool messages; the notice can therefore name this
 * booting host without misattributing a peer's work.
 *
 * Thread-centric form: one GROUP BY scan over `idx_messages_thread`, ~1k thread
 * groups on a typical deployment. The semantically-equivalent per-tool-message
 * form (DISTINCT m.thread_id with correlated NOT EXISTS) plans to ~150k indexed
 * lookups on a 185k-row messages table and runs in ~4s warm — historically a
 * meaningful chunk of bootstrap latency on slow disks. Profiled rewrite runs in
 * ~100ms.
 *
 * Excludes threads with a pending local `client_tool_call` dispatch row —
 * those are waiting for client execution, not crashed server tools. Also
 * excludes auxiliary-agent threads (`threads.agent_id IS NOT NULL`): foreground
 * aux loops are owned by the parent invocation and cannot be resumed by the
 * main-loop dispatcher, while background aux recovery rides its durable seed
 * and dispatch queue rather than this generic interrupted-turn notice.
 */

/**
 * The site id this boot runs under. A site id persisted in `host_meta` is the
 * host's durable identity and survives key rotation and crypto-suite changes.
 * The key-derived id is adopted only when this boot minted the placeholder, or
 * when the persisted value is still a minted `randomUUID` placeholder (dashed;
 * derived ids are 32 hex chars) left by a boot that stopped before adoption.
 */
export function resolveBootSiteId(persisted: string, minted: boolean, derived: string): string {
	if (minted || persisted.includes("-")) return derived;
	return persisted;
}

export interface StartArgs {
	configDir?: string;
	/** If true, wipes the local DB and requests a full reseed from the hub. */
	reseed?: boolean;
	/** With reseed, allow a wipe even if no verified backup can be made. */
	reseedWithoutBackup?: boolean;
}

export interface BootstrapResult {
	appContext: AppContext;
	keypair: HostKeypair;
	configDir: string;
	/**
	 * Removes this process's PID lockfile if it still owns it. Registered on
	 * `process.on("exit"|"SIGINT"|"SIGTERM")` by `runStart`; `startNode` calls
	 * it from `NodeHandle.stop()` instead, so an in-process boot leaves no
	 * process-level signal listeners behind.
	 */
	removePidFile: () => void;
}

export interface BootstrapOptions {
	/**
	 * When true (the `runStart` production path), register `process.on` exit /
	 * SIGINT / SIGTERM handlers that remove the PID lockfile and `process.exit`.
	 * When false (the default, used by `startNode` and the in-process boot
	 * tests), no signal or exit listeners are registered and a conflicting live
	 * PID throws instead of calling `process.exit(1)` — so a test harness can
	 * boot and tear down a node without killing its own process or leaking
	 * listeners across repeated boots.
	 */
	installSignalHandlers?: boolean;
	/** Aborted when the node stops; ends the background data-dir access check (#872). */
	signal?: AbortSignal;
}

async function unlinkReseedFile(path: string): Promise<void> {
	// Windows sharing violations can surface as any of these filesystem errors.
	// Limit the wait to three short retries per file; other failures are terminal.
	for (let attempt = 0; ; attempt++) {
		try {
			unlinkSync(path);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
			if (code === "ENOENT") return;
			if (attempt < 3 && (code === "EBUSY" || code === "EPERM" || code === "EACCES")) {
				await Bun.sleep(50);
				continue;
			}
			throw new Error(
				`--reseed: could not remove ${path} (${code ?? "unknown error"}): ${formatError(error)}. Startup stopped; the replica may be partially wiped. Stop any process using the file or correct its permissions, then retry with --reseed.`,
				{ cause: error },
			);
		}
	}
}

function pathExists(path: string): boolean {
	// Unlike existsSync, this propagates errors such as EACCES instead of
	// treating an inaccessible database or sidecar as absent.
	return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function syncPath(path: string, flags: "r" | "r+"): void {
	const fd = openSync(path, flags);
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function syncReseedDirectory(dbPath: string): void {
	// Node cannot open a directory for fsync on Windows. File flushes and the
	// sidecar-first removal order still apply there.
	if (process.platform !== "win32") syncPath(dirname(dbPath), "r");
}

function backupReseedDatabase(dbPath: string): string {
	const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
	const backupPath = `${dbPath}.backup.${timestamp}.${randomUUID()}`;
	const stagingDir = mkdtempSync(`${dbPath}.reseed-staging.`);
	try {
		const stagedDb = join(stagingDir, "snapshot.db");
		{
			// Open by plain path: Bun's bundled SQLite (Linux, Windows) does not enable
			// URI filenames, so a `file:` URL fails there with SQLITE_CANTOPEN.
			// A read-only open of a WAL-mode file needs its -wal, which it cannot
			// create. With no WAL or journal there is nothing to recover and the main
			// file holds every committed page, so read a private copy instead; the
			// copy can grow its own sidecars without touching the source.
			const hasJournal = pathExists(`${dbPath}-wal`) || pathExists(`${dbPath}-journal`);
			let sourcePath = dbPath;
			if (!hasJournal) {
				sourcePath = join(stagingDir, "source.db");
				copyFileSync(dbPath, sourcePath, constants.COPYFILE_EXCL);
				chmodSync(sourcePath, 0o600);
			}
			using source = new Database(sourcePath, { readonly: hasJournal, create: false });
			// SQLite reads the database and committed WAL frames as one snapshot.
			const vacuum = source.prepare("VACUUM INTO ?");
			try {
				vacuum.run(stagedDb);
			} finally {
				vacuum.finalize();
			}
		}
		chmodSync(stagedDb, 0o600);
		{
			using backup = new Database(stagedDb, { readonly: true });
			const quickCheck = backup.prepare<{ quick_check: string }, []>("PRAGMA quick_check");
			try {
				const check = quickCheck.all();
				if (check.length !== 1 || check[0]?.quick_check !== "ok") {
					throw new Error(
						`SQLite backup failed quick_check: ${check[0]?.quick_check ?? "no result"}`,
					);
				}
			} finally {
				quickCheck.finalize();
			}
		}
		// VACUUM INTO need not flush its output. Publish only after validation and
		// fsync; link fails on an existing destination instead of replacing it.
		syncPath(stagedDb, "r+");
		linkSync(stagedDb, backupPath);
		syncReseedDirectory(dbPath);
		return backupPath;
	} finally {
		try {
			rmSync(stagingDir, { recursive: true, force: true });
		} catch (error) {
			bootstrapLogger.warn("--reseed: could not remove backup staging directory", {
				stagingDir,
				error: formatError(error),
			});
		}
	}
}

async function prepareReseed(dbPath: string, args: StartArgs): Promise<void> {
	const marker = `${dbPath}.reseed-in-progress`;
	const sidecars = [`${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`];
	const dbExists = pathExists(dbPath);
	const interrupted = pathExists(marker);
	const orphaned = !dbExists && sidecars.some(pathExists);
	if (!args.reseed) {
		if (interrupted || orphaned) {
			const reason = interrupted ? "Interrupted reseed" : "Found SQLite sidecars without bound.db";
			throw new Error(
				`${reason}. Startup stopped; retry with --reseed before opening a new database.`,
			);
		}
		return;
	}

	try {
		if (orphaned) throw new Error("Found SQLite sidecars without bound.db; cannot back them up");
		if (dbExists) {
			const backupPath = backupReseedDatabase(dbPath);
			bootstrapLogger.info(`--reseed: backed up local database to ${backupPath}`);
		}
	} catch (error) {
		const reason = `--reseed: could not verify a backup: ${formatError(error)}`;
		if (!args.reseedWithoutBackup) {
			throw new Error(
				`${reason}. No database files were removed. Free disk space or fix the backup error and retry, or pass --reseed --reseed-without-backup to accept local data loss.`,
				{ cause: error },
			);
		}
		bootstrapLogger.warn(`${reason}. Proceeding because --reseed-without-backup was supplied.`);
	}

	// Write the intent before removing anything. A retry must be explicit even
	// if the main DB survives, because the wipe may already have removed sidecars.
	if (!interrupted) writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
	syncPath(marker, "r+");
	syncReseedDirectory(dbPath);
	for (const path of [...sidecars, dbPath]) await unlinkReseedFile(path);
	syncReseedDirectory(dbPath);
	await unlinkReseedFile(marker);
	bootstrapLogger.info("--reseed: wiped local database, will request full hub snapshot");
}

export async function loadStartupModelBackends(configDir: string) {
	return loadModelBackendsConfig(configDir);
}

export async function initBootstrap(
	args: StartArgs,
	options: BootstrapOptions = {},
): Promise<BootstrapResult> {
	if (args.reseedWithoutBackup && !args.reseed) {
		throw new Error("--reseed-without-backup requires --reseed");
	}
	const installSignalHandlers = options.installSignalHandlers ?? false;
	const configDir = args.configDir || "config";
	const dataDir = resolveDataDir(configDir);

	bootstrapLogger.info("Starting Bound orchestrator", {
		commit: COMMIT_HASH,
		buildTime: BUILD_TIME,
	});

	// Check PID ownership before touching the database files. On Windows a new
	// data dir is restricted before anything is written to it; the access check
	// then runs in the background (#872).
	await prepareDataDir(dataDir, {
		warn: (message) => bootstrapLogger.warn(message),
		...(options.signal && { signal: options.signal }),
	});

	// PID lockfile: prevent multiple bound processes from sharing the same data dir.
	// Two processes on the same DB + Discord bot token causes duplicate messages.
	const pidFile = join(dataDir, "bound.pid");
	if (existsSync(pidFile)) {
		const existingPid = Number.parseInt(readFileSync(pidFile, "utf-8").trim(), 10);
		if (!Number.isNaN(existingPid) && existingPid !== process.pid) {
			if (isPidAlive(existingPid)) {
				bootstrapLogger.error("Another bound process is already running", {
					existingPid,
					pidFile,
					hint: `If this is stale, remove ${pidFile} and try again.`,
				});
				// Throw instead of process.exit so startNode (and the in-process boot
				// tests) can surface a conflicting-PID failure as a catchable error
				// rather than killing the host process. runStart's catch path exits 1.
				throw new Error(
					`Another bound process (pid ${existingPid}) is already using ${pidFile}. If this is stale, remove it and try again.`,
				);
			}
			bootstrapLogger.warn("Cleaning up stale PID lockfile", { existingPid });
		}
	}
	writeFileSync(pidFile, String(process.pid), "utf-8");

	// Remove lockfile on clean shutdown
	const removePidFile = () => {
		try {
			// Only remove if it's still our PID (guard against race with a new process)
			if (existsSync(pidFile) && readFileSync(pidFile, "utf-8").trim() === String(process.pid)) {
				rmSync(pidFile);
			}
		} catch {
			// Best-effort cleanup
		}
	};

	const dbPath = join(dataDir, "bound.db");
	try {
		await prepareReseed(dbPath, args);
	} catch (error) {
		removePidFile();
		throw error;
	}

	// The production `runStart` path removes the lockfile on process exit.
	// `startNode` leaves no process-level listeners; NodeHandle.stop() calls
	// removePidFile directly. runStart owns SIGINT/SIGTERM and graceful teardown.
	if (installSignalHandlers) {
		process.on("exit", removePidFile);
	}

	bootstrapLogger.info("Loading configuration");

	let appContext: AppContext;
	try {
		const resolvedConfigDir = resolve(configDir);
		const modelBackends = await loadStartupModelBackends(resolvedConfigDir);
		appContext = await createAppContext(resolvedConfigDir, dbPath, modelBackends, {
			deferLargeIndexes: true,
		});
		// Clear the column cache after applySchema has run, so long-running
		// agent processes pick up the new memory_edges.context column without restart.
		clearColumnCache();
		// Route AI SDK warnings (previously spilled straight to stderr via
		// console.warn) through the pino logger so they land in logs/bound.log.
		// Companion: `createLoggingFetch` in @bound/llm routes raw AI SDK
		// request bodies through pino at LOG_LEVEL=debug (see inference.ts).
		installAiSdkWarningHook(createLogger("@bound/llm", "ai-sdk"));
	} catch (error) {
		// Print a friendly message for the CLI path, then rethrow so callers
		// (including tests) can observe the failure. The CLI entrypoint catches
		// this and exits with code 1.
		bootstrapLogger.error("Configuration error", { error: formatError(error) });
		throw error;
	}

	// 2. Load the host keypair for the boot-time crypto suite via @bound/sync.
	// The suite is latched here: SIGHUP never changes it (see sighup.ts).
	const syncConfigResult = appContext.optionalConfig.sync;
	const cryptoSuite = syncConfigResult?.ok
		? syncConfigResult.value.crypto_suite
		: DEFAULT_CRYPTO_SUITE;
	const keypair = await timeStepAsync(appContext.logger, "host keypair load", () =>
		loadSuiteKeypair(dataDir, cryptoSuite),
	);
	const siteId = resolveBootSiteId(
		appContext.siteId,
		appContext.siteIdMinted === true,
		keypair.siteId,
	);
	if (appContext.siteId !== siteId) {
		appContext.db.run("UPDATE host_meta SET value = ? WHERE key = 'site_id'", [siteId]);
		appContext.siteId = siteId;
		appContext.logger.info("Adopted site_id derived from the host public key", {
			siteId,
			cryptoSuite,
		});
	}

	// 3-4. Database: createAppContext above opened it and ran the schema
	// migrations, logging "Initializing database" before the open and
	// "Database ready" with open_ms / schema_ms after.

	// 5. User seeding
	appContext.logger.info("Seeding users from allowlist...");
	{
		const now = new Date().toISOString();
		for (const [username, entry] of Object.entries(appContext.config.allowlist.users)) {
			const userId = deterministicUUID(BOUND_NAMESPACE, username);
			const existingUser = findUserIdById(appContext.db, userId);

			if (!existingUser) {
				insertRow(
					appContext.db,
					"users",
					{
						id: userId,
						display_name: entry.display_name,
						platform_ids: entry.platforms ? JSON.stringify(entry.platforms) : null,
						first_seen_at: now,
						modified_at: now,
						deleted: 0,
					},
					appContext.siteId,
				);
			} else {
				// Update display_name and platforms if changed in allowlist
				updateRow(
					appContext.db,
					"users",
					userId,
					{
						display_name: entry.display_name,
						platform_ids: entry.platforms ? JSON.stringify(entry.platforms) : null,
						modified_at: now,
					},
					appContext.siteId,
				);
			}
		}
	}

	// 5.5. Bundled-skill seeding (skill-authoring, bound-reference, …)
	try {
		seedBundledSkills(appContext.db, appContext.siteId);
	} catch (error) {
		appContext.logger.warn("[skills] Failed to seed bundled skills", {
			error: String(error),
		});
	}

	// 5.6. Edge graph normalization (idempotent — no-op after first run)
	try {
		const normSummary = normalizeEdgeRelations(appContext.db, appContext.siteId);
		appContext.logger.info(
			"[edges] Normalized edge relations",
			normSummary as unknown as Record<string, unknown>,
		);
	} catch (error) {
		appContext.logger.warn("[edges] Failed to normalize edge relations", {
			error: error instanceof Error ? error.message : String(error),
		});
	}

	// 6. Host registration (via outbox for sync compliance)
	appContext.logger.info("Registering host...");
	{
		const now = new Date().toISOString();
		const existingHost = findHostRowForChangeLog<{ site_id: string }>(
			appContext.db,
			appContext.siteId,
		);

		if (existingHost) {
			withChangeLog(appContext.db, appContext.siteId, () => {
				appContext.db.run(
					"UPDATE hosts SET host_name = ?, commit_hash = ?, version = ?, work_spool_capable = 1, credentials_capable = 1, online_at = ?, modified_at = ? WHERE site_id = ?", // outbox-routed: withChangeLog(db, siteId, callback) emits the changelog entry
					[appContext.hostName, COMMIT_HASH, VERSION, now, now, appContext.siteId],
				);
				const updatedRow = findHostRowForChangeLog<Record<string, unknown>>(
					appContext.db,
					appContext.siteId,
				);
				if (!updatedRow) {
					throw new Error("Failed to read updated host row for changelog");
				}
				return {
					tableName: "hosts" as const,
					rowId: appContext.siteId,
					rowData: updatedRow,
					result: undefined,
				};
			});
		} else {
			const hostRow = {
				site_id: appContext.siteId,
				host_name: appContext.hostName,
				commit_hash: COMMIT_HASH,
				version: VERSION,
				work_spool_capable: 1,
				credentials_capable: 1,
				online_at: now,
				modified_at: now,
				deleted: 0,
			};
			withChangeLog(appContext.db, appContext.siteId, () => {
				appContext.db.run(
					"INSERT INTO hosts (site_id, host_name, commit_hash, version, work_spool_capable, credentials_capable, online_at, modified_at, deleted) VALUES (?, ?, ?, ?, 1, 1, ?, ?, 0)", // outbox-routed: withChangeLog(db, siteId, callback) emits the changelog entry
					[appContext.siteId, appContext.hostName, COMMIT_HASH, VERSION, now, now],
				);
				return {
					tableName: "hosts" as const,
					rowId: appContext.siteId,
					rowData: hostRow,
					result: undefined,
				};
			});
		}
	}

	// 7. Crash recovery scan
	appContext.logger.info("Scanning for crash recovery...");
	const recoveryStartedAt = performance.now();
	{
		// On boot, this host's scheduler is not yet running, so any row still marked
		// status='running' AND claimed_by=self is necessarily a crashed prior
		// incarnation — independent of how fresh its heartbeat looks. (A process that
		// died shortly after its last heartbeat write leaves a fresh-looking heartbeat;
		// a heartbeat-staleness filter here would refuse to reset it until the lease
		// aged out, wedging the task — the bootstrap-path analogue of the d2ecf42d
		// webhook wedge.) Peer-claimed stale rows are handled separately by the
		// scheduler's host-liveness eviction (R-LR2) plus its orphan-heartbeat arm.
		const staleRunning = appContext.db
			.query(
				`SELECT id FROM tasks
				 WHERE status = 'running'
				   AND claimed_by = ?`,
			)
			.all(appContext.siteId) as Array<{ id: string }>;

		if (staleRunning.length > 0) {
			dangerouslyExecuteRawWrite(appContext.db, {
				sql: STALE_TASK_RESET_SQL,
				params: [appContext.siteId],
				reason:
					"crash recovery scoped to the booting host (claimed_by = ?siteId); resets only this host's own stale claims, no cross-host invariant (R-LR10)",
			});
			appContext.logger.info(
				`[recovery] Reset ${staleRunning.length} stale running task(s) to pending`,
			);
		} else {
			appContext.logger.info("[recovery] No crashed tasks found");
		}

		// Relay-owned calls lost their awaiter with the previous process: answer
		// the producer and retire them so the reset below never redelivers them
		// to a reconnecting client (#786).
		const relayOwnedRecovered = recoverRelayOwnedClientToolCalls(
			appContext.db,
			appContext.siteId,
			resolveTopologyRole(appContext.optionalConfig),
		);
		if (relayOwnedRecovered > 0) {
			appContext.logger.info(
				`[recovery] Answered ${relayOwnedRecovered} relay-owned client tool call(s) without redelivery`,
			);
		}

		// Client tool calls sent to a connection that died with the previous
		// process go back to pending and unbound, so a reconnecting client is
		// re-assigned on its next connection. Runs before the generic reset,
		// which would otherwise return them to pending still bound to the dead
		// connection.
		const clientToolCallReset = resetProcessingClientToolCalls(appContext.db);
		if (clientToolCallReset > 0) {
			appContext.logger.info(
				`[recovery] Reset ${clientToolCallReset} orphaned client tool call(s) to pending`,
			);
		}

		// Inference request rows stay claimed while their stream runs; the relay
		// processor answers abandoned ones with a retriable error on start rather
		// than re-running them (re-running could replay delivered output).
		const durableDispatchReset = resetProcessingDurableWork(
			appContext.db,
			"local",
			DEFERRED_ACK_KINDS,
		);
		if (durableDispatchReset > 0) {
			appContext.logger.info(
				`[recovery] Reset ${durableDispatchReset} in-flight durable dispatch(es) to pending`,
			);
		}

		// A LOCAL_WORK_TARGET row can never legitimately be `transferring` — the
		// spool excludes the sentinel — so any such row was hijacked by the
		// pre-fix spool push and is a stranded wakeup. Reset it so the local
		// consumer claims it.
		const hijackedLocalReset = resetTransferringLocalDurableWork(appContext.db);
		if (hijackedLocalReset > 0) {
			appContext.logger.warn(
				`[recovery] Reset ${hijackedLocalReset} local-targeted durable row(s) stranded in 'transferring' to pending`,
			);
		}

		// Log pending client tool calls found during bootstrap
		const clientToolCallThreads = listThreadsWithPendingClientToolCalls(appContext.db);
		if (clientToolCallThreads.length > 0) {
			appContext.logger.info(
				`[recovery] Found pending client tool calls across ${clientToolCallThreads.length} thread(s) from prior server lifetime — will re-deliver on client reconnect`,
			);
		}

		// Scan for interrupted tool-use per R-E13. SQL is exported as
		// INTERRUPTED_TOOL_USE_SCAN_SQL so the regression tests can pin the same
		// query the daemon actually runs.
		const interruptedThreads = timeStep(appContext.logger, "interrupted tool-use scan", () =>
			listInterruptedToolUseThreadIds(appContext.db, appContext.siteId),
		);

		if (interruptedThreads.length > 0) {
			const now = new Date().toISOString();
			for (const { thread_id } of interruptedThreads) {
				try {
					insertRow(
						appContext.db,
						"messages",
						{
							id: randomUUID(),
							thread_id: thread_id,
							role: "developer",
							content: `Agent response was interrupted on host ${appContext.hostName}. The previous tool interaction may be incomplete.`,
							model_id: null,
							tool_name: null,
							created_at: now,
							modified_at: now,
							host_origin: appContext.hostName,
							deleted: 0,
							exit_code: null,
							metadata: null,
						},
						appContext.siteId,
					);
				} catch (error) {
					appContext.logger.warn(
						`[recovery] Failed to insert interrupted tool message for thread ${thread_id}`,
						{ error: formatError(error) },
					);
				}
			}
			appContext.logger.info(
				`[recovery] Inserted interruption notices for ${interruptedThreads.length} thread(s)`,
			);
		}
	}
	appContext.logger.info("[startup] crash-recovery scan", {
		step: "crash-recovery scan",
		duration_ms: Math.round(performance.now() - recoveryStartedAt),
	});

	return { appContext, keypair, configDir, removePidFile };
}

export { INTERRUPTED_TOOL_USE_SCAN_SQL };
