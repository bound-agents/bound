/**
 * The host's Antigravity runtime (2026-12-29-antigravity-external-turns.md
 * R-ET41, R-ET43, R-ET57, R-ET59, R-ET67, R-ET134, R-ET143).
 *
 * Composes the harness guest, the route host's wake handler, and the host
 * service of ./antigravity. The guest's executor is created at the first
 * command that needs it (a sign-in, a sign-out sweep, leadership, or a turn),
 * so a host that is not a candidate and never signs in boots no VM. The
 * guest's `bound:80` is routed to one loopback front, started with the guest,
 * which forwards each request to the bridge of the turn whose token it
 * carries; the route stays the same across turns and guest boots.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
	AgyBridge,
	type AgyBridgeTurn,
	type AgyGuestExecutor,
	AgyHarnessGuest,
	AgyOneOffBackend,
	type AgyTurnDispatcher,
	agyGuestExecutorOptions,
	agyLoginBundleTexts,
	createAgyWakeHandler,
	type RelayProcessor,
	redactAgySecrets,
	subscribeAgyErasures,
	sweepAgySessionsAtBoot,
	verifyAgyBinary,
} from "@bound/agent";
import {
	ANTIGRAVITY_LOGIN_CREDENTIAL_ID,
	type AppContext,
	findCredentialById,
	readAntigravityLogin,
	type SealingKey,
	type VaultKeyResolver,
} from "@bound/core";
import {
	type AgyModel,
	agyArgv,
	agyCommandEnv,
	type LLMBackend,
	LLMError,
	type ModelRouter,
} from "@bound/llm";
import {
	createUnkernelExecutor,
	type UnkernelExecutorOptions,
	type UnkernelNetworkPolicy,
} from "@bound/sandbox";
import type { ModelBackendsConfig } from "@bound/shared";
import {
	type AntigravityServiceDeps,
	type AntigravityServiceResult,
	initAntigravityService,
} from "./antigravity.js";

type AgyWakeHandler = ReturnType<typeof createAgyWakeHandler>;
type ExternalTurnProvider = NonNullable<Parameters<RelayProcessor["setExternalTurnProvider"]>[0]>;

/** R-ET57: a host is a candidate when its configuration has an `antigravity` backend. */
export function isAntigravityCandidate(config: Pick<ModelBackendsConfig, "backends">): boolean {
	// The schema does not accept the provider yet, so this is false on every live host.
	return config.backends.some((b) => (b as { provider: string }).provider === "antigravity");
}

export interface AntigravityRuntimeDeps {
	appContext: Pick<AppContext, "db" | "siteId" | "eventBus" | "logger">;
	/** Live getter: a reload reassigns the config in place. */
	getModelBackends: () => Pick<ModelBackendsConfig, "backends">;
	vaultKeyRing: { getKey: VaultKeyResolver; activeSealingKey: () => SealingKey | null };
	relayProcessor: Pick<RelayProcessor, "setExternalTurnProvider">;
	guestOptions: {
		clusterFs: UnkernelExecutorOptions["clusterFs"];
		distro: UnkernelExecutorOptions["distro"] & object;
		/** The host's `bms_bash` policy now (R-ET43). */
		bmsBashNetwork: () => UnkernelNetworkPolicy;
		dataDiskPath: string;
	};
	/**
	 * The dispatcher a turn's bridge calls run through, built per turn from its wake.
	 * Late-bound: read at each turn. Absent, or returning null: every call is refused.
	 */
	createBridgeDispatcher?: () => ((turn: AgyBridgeTurn) => AgyTurnDispatcher) | null;
	/** How long `agy usage` may run before it is killed (R-ET28). Defaults to 30 s. */
	usageTimeoutMs?: number;
	/** Rate-limit reports land on this host's Antigravity routes (R-ET29). */
	modelRouter?: Pick<ModelRouter, "recordRouteFailure"> | null;
	/** Defaults to `createUnkernelExecutor`; tests inject one. */
	createExecutor?: (options: UnkernelExecutorOptions) => AgyGuestExecutor;
	verifyBinary?: AntigravityServiceDeps["verifyBinary"];
	createElection?: AntigravityServiceDeps["createElection"];
	/** Defaults to {@link initAntigravityService}; tests observe the service's hooks. */
	initService?: typeof initAntigravityService;
	/** Defaults to {@link createAgyWakeHandler}; tests observe its options. */
	createWakeHandler?: typeof createAgyWakeHandler;
	/** Defaults to `Date.now`. */
	now?: () => number;
}

export interface AntigravityRuntime {
	wakeHandler: AgyWakeHandler;
	/** Pass as `antigravity` to `createOAuthProvidersWiring`. */
	oauthDeps: AntigravityServiceResult["oauthDeps"];
	isCandidate: () => boolean;
	start: () => Promise<void>;
	/** After a configuration reload (R-ET59). */
	reconcileCandidacy: () => Promise<void>;
	/** After a network policy reload (R-ET43). */
	applyNetworkPolicy: () => Promise<void>;
	stop: () => Promise<void>;
	/** What a one-off call's backend runs on: this host's guest, login, quota and digest check. */
	oneOff: Pick<
		ConstructorParameters<typeof AgyOneOffBackend>[0],
		"guest" | "login" | "quota" | "verify"
	>;
}

/** The entry of an `antigravity` backend that `initInference` hands over. */
export interface AntigravityBackendEntry {
	id: string;
	model: string;
	logicalModel?: string;
	contextWindow?: number;
}

const AGY_PROVIDER = "antigravity";

/**
 * Builds the one-off backend of an `antigravity` entry (R-ET9). The router is
 * built before the runtime exists, so each call reads the runtime then; until
 * it runs, a call fails as unavailable and starts nothing.
 */
export function createAntigravityBackendFactory(
	getRuntime: () => Pick<AntigravityRuntime, "oneOff"> | null,
): (entry: AntigravityBackendEntry) => LLMBackend {
	const deps = () => {
		const rt = getRuntime();
		if (!rt) throw new LLMError("Antigravity is not running on this host", AGY_PROVIDER, 503);
		return rt.oneOff;
	};
	return (entry) =>
		new AgyOneOffBackend({
			model: entry.model,
			...(entry.contextWindow !== undefined && { contextWindow: entry.contextWindow }),
			guest: {
				startHarness: (request) => deps().guest.startHarness(request),
				endNamespace: (runId, opts) => deps().guest.endNamespace(runId, opts),
			},
			login: { oneOffLoginFiles: () => deps().login.oneOffLoginFiles() },
			quota: { onFailure: () => getRuntime()?.oneOff.quota.onFailure() },
			verify: async () => {
				const rt = getRuntime();
				if (!rt) {
					return { available: false, reason: "the runtime is not running yet", transient: true };
				}
				return rt.oneOff.verify();
			},
		});
}

/** The harness guest's executor, created at its first command. */
class LazyGuestExecutor implements AgyGuestExecutor {
	private real: AgyGuestExecutor | null = null;

	constructor(private readonly create: () => AgyGuestExecutor) {}

	private get executor(): AgyGuestExecutor {
		this.real ??= this.create();
		return this.real;
	}

	/** Whether a command has created the executor yet. */
	get created(): boolean {
		return this.real !== null;
	}

	get network(): UnkernelNetworkPolicy {
		return this.real?.network ?? "deny";
	}

	get bootCount(): number {
		return this.real?.bootCount ?? 0;
	}

	get warm(): boolean {
		return this.real?.warm ?? false;
	}

	/** Before creation a change needs nothing: creation reads the current policy. */
	setNetwork(policy: UnkernelNetworkPolicy): Promise<void> {
		return this.real ? this.real.setNetwork(policy) : Promise.resolve();
	}

	exec(...args: Parameters<AgyGuestExecutor["exec"]>): ReturnType<AgyGuestExecutor["exec"]> {
		return this.executor.exec(...args);
	}

	spawn(...args: Parameters<AgyGuestExecutor["spawn"]>): ReturnType<AgyGuestExecutor["spawn"]> {
		return this.executor.spawn(...args);
	}

	syncWorkspace(): Promise<void> {
		return this.real ? this.real.syncWorkspace() : Promise.resolve();
	}

	/** Stops the warm VM; a later command boots a fresh one. */
	dispose(): Promise<void> {
		return this.real ? this.real.dispose() : Promise.resolve();
	}
}

const tokenKey = (token: string): string => createHash("sha256").update(token).digest("hex");

/** Per-hop headers the front does not pass on to a bridge. */
const HOP_BY_HOP = ["host", "connection", "transfer-encoding"] as const;

/**
 * The loopback listener the guest's `bound:80` reaches (R-ET134). A request
 * goes to the bridge whose token it carries; any other request is refused.
 * Each bridge checks the token again itself.
 */
export function createBridgeFront() {
	const ports = new Map<string, number>();
	let server: ReturnType<typeof Bun.serve> | null = null;
	const forward = async (req: Request): Promise<Response> => {
		const match = /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "");
		const port = match ? ports.get(tokenKey(match[1] as string)) : undefined;
		if (port === undefined) return new Response("unauthorized", { status: 401 });
		const url = new URL(req.url);
		const headers = new Headers(req.headers);
		for (const name of HOP_BY_HOP) headers.delete(name);
		try {
			return await fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, {
				method: req.method,
				headers,
				body: req.body,
				signal: req.signal,
				redirect: "manual",
			});
		} catch {
			// The turn's bridge closed between the lookup and the request.
			return new Response("bridge unavailable", { status: 502 });
		}
	};
	return {
		port(): number {
			server ??= Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: forward });
			return server.port as number;
		},
		register(token: string, port: number): () => void {
			const key = tokenKey(token);
			ports.set(key, port);
			return () => {
				if (ports.get(key) === port) ports.delete(key);
			};
		},
		stop(): void {
			server?.stop(true);
			server = null;
			ports.clear();
		},
	};
}

/** Until a dispatcher factory is wired, a bridge call is refused, never run. */
const refusingDispatcher: (turn: AgyBridgeTurn) => AgyTurnDispatcher = () => ({
	runInline: async (call) => ({
		content: `Error: tool "${call.name}" is not available to Antigravity turns on this host`,
		exitCode: 1,
		stored: false,
	}),
});

type AgyBackendEntry = { id: string; provider: string; model?: string };

/** This host's configured `antigravity` backends. */
function antigravityBackends(config: Pick<ModelBackendsConfig, "backends">): AgyBackendEntry[] {
	return (config.backends as AgyBackendEntry[]).filter((b) => b.provider === "antigravity");
}

/** A configured backend as a model the quota poller knows, until a session names it. */
function configuredModel(b: AgyBackendEntry): AgyModel {
	const modelId = b.model ?? b.id;
	return { modelId, name: modelId, family: modelId, level: null };
}

async function readStream(stream: ReadableStream<Uint8Array>): Promise<string> {
	const decoder = new TextDecoder();
	let out = "";
	for await (const chunk of stream) out += decoder.decode(chunk, { stream: true });
	return out + decoder.decode();
}

export function createAntigravityRuntime(deps: AntigravityRuntimeDeps): AntigravityRuntime {
	const { db, siteId, logger } = deps.appContext;
	const resolveKey: VaultKeyResolver = (keyId) => deps.vaultKeyRing.getKey(keyId);
	const isCandidate = () => isAntigravityCandidate(deps.getModelBackends());
	const front = createBridgeFront();
	const create = deps.createExecutor ?? createUnkernelExecutor;
	const executor = new LazyGuestExecutor(() =>
		create(
			agyGuestExecutorOptions({
				clusterFs: deps.guestOptions.clusterFs,
				distro: deps.guestOptions.distro,
				bmsBashNetwork: deps.guestOptions.bmsBashNetwork(),
				bridgePort: () => front.port(),
				dataDiskPath: deps.guestOptions.dataDiskPath,
			}),
		),
	);
	// R-ET114: each boot completes pending erasures and drops unnamed sessions before any holder starts.
	const guest: AgyHarnessGuest = new AgyHarnessGuest({
		executor,
		onBoot: async () => {
			await sweepAgySessionsAtBoot(db, guest, siteId, { logger });
		},
	});
	const verify = deps.verifyBinary ?? (() => verifyAgyBinary((command) => guest.exec(command)));
	const now = deps.now ?? Date.now;

	/** Models the harness advertised in a new session (R-ET27), by model ID. */
	const discovered = new Map<string, AgyModel>();
	const models = (): AgyModel[] => {
		const out = new Map<string, AgyModel>();
		for (const b of antigravityBackends(deps.getModelBackends())) {
			const m = configuredModel(b);
			out.set(m.modelId, m);
		}
		for (const m of discovered.values()) out.set(m.modelId, m);
		return [...out.values()];
	};

	/** R-ET29: every local Antigravity route serving `modelId` backs off until `until`. */
	const reportRateLimited = (modelId: string, until: number): void => {
		const retryAfterMs = Math.max(0, until - now());
		for (const b of antigravityBackends(deps.getModelBackends())) {
			if (b.id !== modelId && b.model !== modelId) continue;
			deps.modelRouter?.recordRouteFailure(b.id, { errorKind: "rate_limit", retryAfterMs });
		}
		logger.info("[antigravity] model rate limited", {
			modelId,
			until: new Date(until).toISOString(),
		});
	};

	/** R-ET28: `agy usage --json` in an ephemeral run with a one-off login copy. */
	const readUsage = async (): Promise<string> => {
		const login = service.login.oneOffLoginFiles();
		const runId = `usage-${crypto.randomUUID()}`;
		const timeoutMs = deps.usageTimeoutMs ?? 30_000;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const usage = await guest.startHarness({
				runId,
				ephemeral: true,
				agentsMd: "",
				command: agyArgv("usage", []),
				env: agyCommandEnv({ HOME: "/root" }),
				files: login.files,
			});
			const stdout = readStream(usage.stdout).catch(() => "");
			const stderr = readStream(usage.stderr).catch(() => "");
			try {
				// A sign-out or leadership loss while the start waited reads nothing.
				login.verify();
			} catch (error) {
				usage.kill("SIGKILL");
				await usage.ended;
				throw error;
			}
			await usage.stdin.close().catch(() => {});
			// A hung `agy usage` is killed, so the quota poller's read always ends.
			const deadline = new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					usage.kill("SIGKILL");
					reject(new Error(`agy usage did not finish within ${timeoutMs} ms`));
				}, timeoutMs);
			});
			const [text, end, tail] = await Promise.race([
				Promise.all([stdout, usage.ended, stderr]),
				deadline,
			]);
			if (end.exitCode !== 0) {
				// R-ET170: the harness may echo its login; none reaches an error.
				const shown = redactAgySecrets(tail, usageSecrets()).trim().slice(-500);
				throw new Error(`agy usage ended with ${end.kind} ${end.exitCode ?? ""}: ${shown}`);
			}
			return text;
		} finally {
			if (timer) clearTimeout(timer);
			// A cleanup failure never masks the read's own error.
			await guest
				.endNamespace(runId, { deleteLayer: true })
				.catch((err) =>
					logger.warn("[agy] usage namespace cleanup failed", { runId, error: String(err) }),
				);
		}
	};

	/** The current login's texts, for redaction (R-ET170). */
	const usageSecrets = (): string[] => {
		const login = readAntigravityLogin(db, resolveKey);
		return login === null ? [] : agyLoginBundleTexts(login);
	};

	let wake: AgyWakeHandler | null = null;
	const service = (deps.initService ?? initAntigravityService)({
		appContext: deps.appContext,
		guest,
		vaultKeyRing: deps.vaultKeyRing,
		isCandidate,
		waitForOpenTurns: () => wake?.waitForOpenTurns() ?? Promise.resolve(),
		openPrompts: () => guest.ledger.openPrompts,
		// R-ET164: a new VM ends every namespace; the next command boots it.
		restartGuest: () => executor.dispose(),
		readUsage,
		models,
		quotaInUse: () => (wake?.activeCount() ?? 0) > 0,
		reportRateLimited,
		// No guest has run here and no data disk exists: no login copy to sweep.
		loginSweepNeeded: () => executor.created || existsSync(deps.guestOptions.dataDiskPath),
		verifyBinary: verify,
		...(deps.createElection && { createElection: deps.createElection }),
	});

	const bridges = new WeakMap<object, { bridge: AgyBridge; token: string }>();
	/** R-ET112: erasures reach this host whether or not it leads; a host that never held a session boots nothing. */
	let erasures: ReturnType<typeof subscribeAgyErasures> | null = null;
	const mayHoldSessions = () => executor.created || existsSync(deps.guestOptions.dataDiskPath);
	const dispatcherFor = (turn: AgyBridgeTurn): AgyTurnDispatcher =>
		(deps.createBridgeDispatcher?.() ?? refusingDispatcher)(turn);
	const wakeHandler = (deps.createWakeHandler ?? createAgyWakeHandler)({
		db,
		siteId,
		guest,
		killGate: service.killGate,
		login: service.login,
		loginTexts: () => {
			const login = readAntigravityLogin(db, resolveKey);
			return login === null ? [] : agyLoginBundleTexts(login);
		},
		credentialId: () => {
			const row = findCredentialById(db, ANTIGRAVITY_LOGIN_CREDENTIAL_ID);
			return row && row.deleted !== 1 ? `${row.id}@${row.modified_at}` : "";
		},
		dispatcher: (turn) => dispatcherFor(turn),
		onModelsDiscovered: (found) => {
			for (const m of found) discovered.set(m.modelId, m);
		},
		createBridge: (token) => {
			const bridge = new AgyBridge({ token });
			bridges.set(bridge, { bridge, token });
			return bridge;
		},
		attachBridge: async (handle) => {
			const entry = bridges.get(handle);
			if (!entry) throw new Error("the bridge was not created by this host");
			const listener = await entry.bridge.listen();
			const unregister = front.register(entry.token, listener.port);
			return () => {
				unregister();
				listener.stop();
			};
		},
		sessionAffected: (threadId) => erasures?.sessionAffected(threadId) ?? false,
		logger,
	});
	wake = wakeHandler;

	/**
	 * The relay's view of the wake handler. A steer whose running model is not
	 * known is refused, so the notification stays held for the turn (R-ET156).
	 */
	const turnProvider: ExternalTurnProvider = {
		start: (w) => wakeHandler.start(w),
		stop: (target) => wakeHandler.stop(target),
		steer: async (threadId, prompt) =>
			prompt.model === undefined
				? { accepted: false, reason: "model-unknown" }
				: wakeHandler.steer(threadId, {
						text: prompt.text,
						modelId: prompt.model,
						messageId: prompt.messageId,
					}),
	};

	let stopped = false;
	return {
		wakeHandler,
		oauthDeps: service.oauthDeps,
		oneOff: { guest, login: service.login, quota: service.quota, verify },
		isCandidate,
		start: async () => {
			deps.relayProcessor.setExternalTurnProvider(turnProvider);
			erasures ??= subscribeAgyErasures({
				db,
				siteId,
				eventBus: deps.appContext.eventBus,
				guest,
				mayHoldSessions,
				runningTurn: (threadId) => wakeHandler.runningTurn(threadId),
				logger,
			});
			await service.start();
		},
		reconcileCandidacy: () => service.reconcileCandidacy(),
		applyNetworkPolicy: () => guest.applyNetworkPolicy(deps.guestOptions.bmsBashNetwork()),
		stop: async () => {
			if (stopped) return;
			stopped = true;
			deps.relayProcessor.setExternalTurnProvider(null);
			try {
				// In-flight erasures stop before the guest goes, so none boots a VM after it.
				await erasures?.stop();
				await service.stop();
			} finally {
				try {
					await executor.dispose();
				} finally {
					front.stop();
				}
			}
		},
	};
}
