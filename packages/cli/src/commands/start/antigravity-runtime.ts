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
	type AgyGuestExecutor,
	AgyHarnessGuest,
	agyGuestExecutorOptions,
	agyLoginBundleTexts,
	createAgyWakeHandler,
	type RelayProcessor,
	subscribeAgyErasures,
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

type WakeHandlerOptions = Parameters<typeof createAgyWakeHandler>[0];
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
	/** The tools of a turn's bridge calls. Defaults to one that refuses every call. */
	dispatcher?: WakeHandlerOptions["dispatcher"];
	/** Defaults to `createUnkernelExecutor`; tests inject one. */
	createExecutor?: (options: UnkernelExecutorOptions) => AgyGuestExecutor;
	verifyBinary?: AntigravityServiceDeps["verifyBinary"];
	createElection?: AntigravityServiceDeps["createElection"];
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

/** Until the loop's dispatcher is wired, a bridge call is refused, never run. */
const refusingDispatcher: WakeHandlerOptions["dispatcher"] = () => ({
	runInline: async (call) => ({
		content: `Error: tool "${call.name}" is not available to Antigravity turns on this host`,
		exitCode: 1,
		stored: false,
	}),
});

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
	const guest = new AgyHarnessGuest({ executor });

	let wake: AgyWakeHandler | null = null;
	const service = initAntigravityService({
		appContext: deps.appContext,
		guest,
		vaultKeyRing: deps.vaultKeyRing,
		isCandidate,
		waitForOpenTurns: () => wake?.waitForOpenTurns() ?? Promise.resolve(),
		openPrompts: () => (guest.ledger.busy ? 1 : 0),
		// R-ET164: a new VM ends every namespace; the next command boots it.
		restartGuest: () => executor.dispose(),
		readUsage: () => Promise.reject(new Error("quota readings are not wired on this host yet")),
		models: () => [],
		quotaInUse: () => (wake?.activeCount() ?? 0) > 0,
		reportRateLimited: (modelId, until) =>
			logger.info("[antigravity] model rate limited", {
				modelId,
				until: new Date(until).toISOString(),
			}),
		// No guest has run here and no data disk exists: no login copy to sweep.
		loginSweepNeeded: () => executor.created || existsSync(deps.guestOptions.dataDiskPath),
		...(deps.verifyBinary && { verifyBinary: deps.verifyBinary }),
		...(deps.createElection && { createElection: deps.createElection }),
	});

	const bridges = new WeakMap<object, { bridge: AgyBridge; token: string }>();
	/** R-ET112: erasures reach this host whether or not it leads; a host that never held a session boots nothing. */
	let erasures: ReturnType<typeof subscribeAgyErasures> | null = null;
	const mayHoldSessions = () => executor.created || existsSync(deps.guestOptions.dataDiskPath);
	const wakeHandler = createAgyWakeHandler({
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
		dispatcher: deps.dispatcher ?? refusingDispatcher,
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
