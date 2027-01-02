/**
 * Antigravity host service wiring (2026-12-29-antigravity-external-turns.md
 * R-ET26, R-ET28, R-ET57–R-ET61, R-ET67–R-ET69, R-ET166).
 *
 * Builds the login controller, quota poller, kill gate, and the
 * `antigravity` leader election over one host's harness guest, and composes
 * them in an {@link AgyHostService}. The config schema accepts the
 * `antigravity` provider and `EXTERNAL_WAKE_MIN_VERSION` is `0.0.399`, so a
 * host with an `antigravity` entry joins the election and serves wakes.
 */
import {
	type AgyElectedService,
	type AgyElection,
	AgyHostService,
	AgyKillGate,
	AgyLoginController,
	type AgyLoginGuestHost,
	type AgyOAuthDeps,
	AgyQuotaPoller,
	agyLoginHarnesses,
	agySignInGuest,
	subscribeAgyLoginTombstone,
	verifyAgyBinary,
} from "@bound/agent";
import {
	type AppContext,
	deleteAntigravityLogin,
	ExternalWakeRouteWatch,
	findClusterConfigValueByKey,
	readAntigravityLogin,
	recoverStalePeerOpenExternalTurns,
	type SealingKey,
	sealAntigravityLogin,
	type VaultKeyResolver,
} from "@bound/core";
import type { AgyModel } from "@bound/llm";
import { PlatformLeaderElection } from "@bound/platforms";
import { DEFAULT_FAILOVER_THRESHOLD_MS, type PlatformConnectorConfig } from "@bound/shared";

type AntigravityElection = AgyElection & { reconcileCandidacy?: () => Promise<void> };

type AntigravityElectionFactory = (
	service: AgyElectedService,
	config: PlatformConnectorConfig,
	options: { isCandidate: () => boolean },
) => AntigravityElection;

export interface AntigravityServiceDeps {
	appContext: Pick<AppContext, "db" | "siteId" | "eventBus" | "logger">;
	guest: AgyLoginGuestHost;
	vaultKeyRing: { getKey: VaultKeyResolver; activeSealingKey: () => SealingKey | null };
	/** Whether this host's configuration has an `antigravity` backend (R-ET57). */
	isCandidate: () => boolean;
	/** Resolves once no external turn is open on this host (R-ET60). */
	waitForOpenTurns: () => Promise<void>;
	/** Prompts open in the harness guest, for the kill gate (R-ET164). */
	openPrompts: () => number;
	restartGuest: () => Promise<void>;
	/** Runs `agy usage --json` (R-ET28). */
	readUsage: () => Promise<string>;
	models: () => readonly AgyModel[];
	quotaInUse: () => boolean;
	/** Reports a model's route as rate limited until `until` (R-ET29). */
	reportRateLimited: (modelId: string, until: number) => void;
	/** Defaults to {@link verifyAgyBinary} over the guest. */
	verifyBinary?: () => ReturnType<typeof verifyAgyBinary>;
	/** Defaults to a {@link PlatformLeaderElection}; tests inject one. */
	createElection?: AntigravityElectionFactory;
	/**
	 * Whether a tombstone seen by the listener has anything on this host to
	 * sweep. False skips the sweep as done, so a host whose guest never ran
	 * boots no VM for it. Defaults to always sweeping.
	 */
	loginSweepNeeded?: () => boolean;
}

export interface AntigravityServiceResult {
	service: AgyHostService;
	login: AgyLoginController;
	quota: AgyQuotaPoller;
	killGate: AgyKillGate;
	/** Pass as `antigravity` to `createOAuthProvidersWiring`. */
	oauthDeps: AgyOAuthDeps;
	start: () => Promise<void>;
	/** Apply a candidacy change after a configuration reload (R-ET59). */
	reconcileCandidacy: () => Promise<void>;
	stop: () => Promise<void>;
}

const LEADER_KEY = "platform_leader:antigravity";

export function initAntigravityService(deps: AntigravityServiceDeps): AntigravityServiceResult {
	const { db, siteId, eventBus, logger } = deps.appContext;
	const resolveKey: VaultKeyResolver = (keyId) => deps.vaultKeyRing.getKey(keyId);
	const login = new AgyLoginController({
		exec: deps.guest,
		harnesses: agyLoginHarnesses(deps.guest, deps.waitForOpenTurns),
		readLogin: () => readAntigravityLogin(db, resolveKey),
		deleteCredential: () => deleteAntigravityLogin(db, siteId),
	});
	const quota = new AgyQuotaPoller({
		readUsage: deps.readUsage,
		models: deps.models,
		inUse: deps.quotaInUse,
		reportRateLimited: deps.reportRateLimited,
	});
	const killGate = new AgyKillGate({
		openPrompts: deps.openPrompts,
		restartGuest: deps.restartGuest,
	});
	const createElection: AntigravityElectionFactory =
		deps.createElection ??
		((service, config, options) =>
			new PlatformLeaderElection(service, config, db, siteId, undefined, logger, options));
	let election: AntigravityElection | null = null;

	const service = new AgyHostService({
		siteId,
		leaderSiteId: () => findClusterConfigValueByKey(db, LEADER_KEY)?.value ?? null,
		createElection: (hooks) => {
			election = createElection(
				hooks,
				{
					platform: hooks.platform,
					allowed_users: [],
					leadership: "auto",
					failover_threshold_ms: DEFAULT_FAILOVER_THRESHOLD_MS,
				},
				{ isCandidate: deps.isCandidate },
			);
			return election;
		},
		createRouteWatch: (staleMs) => new ExternalWakeRouteWatch(db, siteId, staleMs),
		login,
		subscribeTombstone: () =>
			subscribeAgyLoginTombstone({
				db,
				eventBus,
				controller: {
					onCredentialDeleted: () =>
						deps.loginSweepNeeded?.() === false ? Promise.resolve() : login.onCredentialDeleted(),
				},
				onError: (error) =>
					logger.warn("[antigravity] sweeping the login after sign-out failed", {
						error: error instanceof Error ? error.message : String(error),
					}),
			}),
		verifyBinary:
			deps.verifyBinary ?? (() => verifyAgyBinary((command) => deps.guest.exec(command))),
		quota,
		recoverStalePeers: (opts) =>
			recoverStalePeerOpenExternalTurns(db, { localSiteId: siteId, ...opts }),
		killGate,
		stopHarnesses: () => deps.guest.stopAll(),
		signIn: {
			guest: agySignInGuest(deps.guest),
			seal: (bundle) =>
				sealAntigravityLogin(db, siteId, bundle, deps.vaultKeyRing.activeSealingKey()),
			isSignedIn: () => readAntigravityLogin(db, resolveKey) !== null,
		},
		logger,
	});

	return {
		service,
		login,
		quota,
		killGate,
		oauthDeps: service.oauthDeps(),
		start: () => service.start(),
		reconcileCandidacy: () => election?.reconcileCandidacy?.() ?? Promise.resolve(),
		stop: () => service.stop(),
	};
}
