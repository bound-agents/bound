/**
 * The Antigravity provider's lifecycle on one host
 * (2026-12-29-antigravity-external-turns.md R-ET26, R-ET28, R-ET57–R-ET61,
 * R-ET67–R-ET69, R-ET166).
 *
 * Every host subscribes to the login tombstone, so a host that never led, a
 * former leader, and a host whose guest is stopped all sweep at sign-out
 * (R-ET69). A candidate joins the `antigravity` election; on leadership it
 * marks the login controller leader, checks the `agy` binary (R-ET26), starts
 * quota polling (R-ET28), and aborts the open turns of peers that are no
 * longer live (R-ET166). On loss it stops that work, lets its open turns end,
 * stops its harnesses, and deletes its login copies (R-ET60, R-ET61).
 */
import type { Logger } from "@bound/shared";
import { type AgyTimers, realAgyTimers } from "../agy-guest/memory";
import type { AgyLoginController } from "../agy-login/login";
import {
	AGY_TELEMETRY_NOTICE,
	type AgySignInGuest,
	AgySignInSession,
	type AgySignInState,
} from "../agy-login/sign-in";
import type { AgyAvailability } from "./availability";

/** The election seat: `platform_leader:antigravity`. */
export const AGY_LEADER_PLATFORM = "antigravity";

/** The hooks the election drives; every one is set, see `ElectedService` in `@bound/platforms`. */
export interface AgyElectedService {
	platform: string;
	connect: () => Promise<void>;
	disconnect: () => Promise<void>;
	drain: () => Promise<void>;
	afterLeadershipEnded: () => Promise<void>;
}

/** The slice of `PlatformLeaderElection` the service drives. */
export interface AgyElection {
	start(): Promise<void>;
	stop(): void;
	isLeader(): boolean;
	/** The staleness threshold the election applies (R-ET166 uses the same rule). */
	readonly failoverThresholdMs: number;
}

/** The slice of `ExternalWakeRouteWatch` that decides whether a pass may judge peers. */
export interface AgyRouteWatch {
	readonly intervalMs: number;
	tick(now: number): void;
	mayJudge(now: number): boolean;
}

/** One sign-in, shaped as the web route's `AntigravitySignIn`. */
interface AgyOAuthSignIn {
	readonly state: AgySignInState;
	begin(): Promise<{ url: string; notice: string }>;
	submitCode(code: string): Promise<{ account: string; notice: string }>;
	confirm(account: string): Promise<void>;
	cancel(): Promise<void>;
}

/** Shaped as `AntigravityOAuthDeps` in `@bound/web`, for `createOAuthProvidersWiring`. */
export interface AgyOAuthDeps {
	siteId: string;
	leaderSiteId: () => string | null;
	createSignIn: (runId: string) => AgyOAuthSignIn;
	signOut: () => Promise<void>;
	isSignedIn: () => boolean;
	notice: string;
}

export interface AgyHostServiceOptions {
	siteId: string;
	/** The seat holder, or null while none is elected. */
	leaderSiteId: () => string | null;
	createElection: (service: AgyElectedService) => AgyElection;
	/** Built once with the election's threshold. */
	createRouteWatch: (staleMs: number) => AgyRouteWatch;
	login: Pick<AgyLoginController, "becameLeader" | "onLeadershipLost" | "signOut" | "isLeader">;
	/** Subscribe the login controller to the credential tombstone; returns the unsubscribe. */
	subscribeTombstone: () => () => void;
	verifyBinary: () => Promise<AgyAvailability>;
	quota: { start(): void; stop(): void };
	/** `recoverStalePeerOpenExternalTurns` bound to this host's database and site. */
	recoverStalePeers: (opts: { stalenessMs: number; mayJudge: boolean; now: number }) => number;
	killGate: { dispose(): void };
	/** Stop every harness at shutdown. */
	stopHarnesses: () => Promise<void>;
	signIn: {
		guest: AgySignInGuest;
		/** Seal the captured login (R-ET62, R-ET64). */
		seal: (login: string) => void;
		isSignedIn: () => boolean;
	};
	timers?: AgyTimers;
	logger?: Pick<Logger, "warn" | "info">;
}

type Phase = "new" | "running" | "stopped";

export class AgyHostService {
	private phase: Phase = "new";
	private election: AgyElection | null = null;
	private watch: AgyRouteWatch | null = null;
	private unsubscribe: (() => void) | null = null;
	private leader = false;
	/** Bumped whenever leader work stops, so a check that outlived its term changes nothing. */
	private term = 0;
	private stalenessTimer: unknown = null;
	/** The sweep after the last loss; shared by `drain` and `afterLeadershipEnded`. */
	private loss: Promise<void> | null = null;
	private current: AgyAvailability | null = null;
	private readonly timers: AgyTimers;

	constructor(private readonly options: AgyHostServiceOptions) {
		this.timers = options.timers ?? realAgyTimers;
	}

	get isLeader(): boolean {
		return this.leader;
	}

	/** The binary check of the current term, or null while not leader (R-ET26). */
	get availability(): AgyAvailability | null {
		return this.current;
	}

	async start(): Promise<void> {
		if (this.phase !== "new") return;
		this.phase = "running";
		// Every host, candidate or not, sweeps at sign-out (R-ET69).
		this.unsubscribe = this.options.subscribeTombstone();
		const election = this.options.createElection({
			platform: AGY_LEADER_PLATFORM,
			connect: () => this.onBecameLeader(),
			// The election skips `drain` when a rival replaces the seat while `connect`
			// is pending, so a login still marked leader relinquishes here (R-ET60,
			// R-ET61). Shutdown sets `stopped` first and is left to `stop()`.
			disconnect: async () => {
				const relinquish = this.phase === "running" && this.options.login.isLeader;
				this.stopLeaderWork();
				if (relinquish) await this.relinquish();
			},
			drain: () => {
				this.stopLeaderWork();
				return this.relinquish();
			},
			afterLeadershipEnded: () => {
				if (this.leader) return Promise.resolve();
				return this.relinquish();
			},
		});
		this.election = election;
		this.watch = this.options.createRouteWatch(election.failoverThresholdMs);
		await election.start();
	}

	async stop(): Promise<void> {
		if (this.phase === "stopped") return;
		const wasRunning = this.phase === "running";
		this.phase = "stopped";
		this.unsubscribe?.();
		this.unsubscribe = null;
		this.election?.stop();
		if (wasRunning) this.stopLeaderWork();
		this.options.killGate.dispose();
		await this.options.stopHarnesses();
	}

	/** Operator sign-in deps (R-ET67–R-ET69), ready for `createOAuthProvidersWiring`. */
	oauthDeps(): AgyOAuthDeps {
		const { siteId, leaderSiteId, login, signIn } = this.options;
		return {
			siteId,
			leaderSiteId,
			notice: AGY_TELEMETRY_NOTICE,
			createSignIn: (runId) =>
				new AgySignInSession({
					guest: signIn.guest,
					runId,
					isLeader: () => this.leader && login.isLeader,
					seal: signIn.seal,
				}),
			signOut: () => login.signOut(),
			isSignedIn: signIn.isSignedIn,
		};
	}

	private async onBecameLeader(): Promise<void> {
		// A previous loss finishes sweeping before this term stages a login again.
		if (this.loss) await this.loss.catch(() => {});
		if (this.phase !== "running") throw new Error("the Antigravity service is stopped");
		this.loss = null;
		const term = ++this.term;
		this.leader = true;
		this.options.login.becameLeader();
		this.scheduleStalenessPass(0);
		// The digest check runs after the seat is taken, so a slow guest never holds up `connect`.
		void this.checkBinary(term);
	}

	/** R-ET26, then R-ET28 when the binary matches; a check that outlived its term changes nothing. */
	private async checkBinary(term: number): Promise<void> {
		try {
			const availability = await this.options.verifyBinary();
			if (term !== this.term) return;
			this.current = availability;
			if (!availability.available) {
				this.options.logger?.warn("[antigravity] provider unavailable", {
					reason: availability.reason,
				});
				return;
			}
			this.options.quota.start();
		} catch (error) {
			if (term !== this.term) return;
			this.options.logger?.warn("[antigravity] binary check failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/** Stop the leader's own work at once: quota, staleness passes, the binary verdict. */
	private stopLeaderWork(): void {
		this.leader = false;
		this.term++;
		this.current = null;
		this.options.quota.stop();
		if (this.stalenessTimer !== null) this.timers.clearTimeout(this.stalenessTimer);
		this.stalenessTimer = null;
	}

	/** Open turns end, harnesses stop, login copies go (R-ET60, R-ET61), once per loss. */
	private relinquish(): Promise<void> {
		this.loss ??= this.options.login.onLeadershipLost().catch((error) => {
			this.loss = null;
			throw error;
		});
		return this.loss;
	}

	private scheduleStalenessPass(ms: number): void {
		const watch = this.watch;
		if (!this.leader || !watch) return;
		if (this.stalenessTimer !== null) this.timers.clearTimeout(this.stalenessTimer);
		this.stalenessTimer = this.timers.setTimeout(() => {
			this.stalenessTimer = null;
			this.stalenessPass(watch);
			this.scheduleStalenessPass(watch.intervalMs);
		}, ms);
	}

	/** R-ET166: only on a pass the route watch lets judge, with the election's threshold. */
	private stalenessPass(watch: AgyRouteWatch): void {
		const now = this.timers.now();
		watch.tick(now);
		try {
			if (!watch.mayJudge(now)) return;
			const aborted = this.options.recoverStalePeers({
				stalenessMs: this.election?.failoverThresholdMs ?? 0,
				mayJudge: true,
				now,
			});
			if (aborted > 0) {
				this.options.logger?.info("[antigravity] aborted open turns of stale peers", { aborted });
			}
		} catch (error) {
			this.options.logger?.warn("[antigravity] stale peer turn recovery failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}
