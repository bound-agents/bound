/**
 * The Antigravity host lifecycle (2026-12-29-antigravity-external-turns.md
 * R-ET26, R-ET28, R-ET57–R-ET61, R-ET67–R-ET69, R-ET166).
 */
import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import type { UnkernelExecResult, UnkernelSubprocess, UnkernelSubprocessEnd } from "@bound/sandbox";
import { TypedEventEmitter } from "@bound/shared";
import { agyLayerPaths } from "../../agy-guest/namespace";
import { AgyLoginController, decodeAgyLogin, encodeAgyLogin } from "../../agy-login/login";
import { AGY_TELEMETRY_NOTICE, type AgySignInGuest } from "../../agy-login/sign-in";
import {
	AGY_LOGIN_CREDENTIAL_ID,
	subscribeAgyLoginTombstone,
} from "../../agy-login/tombstone-listener";
import type { AgyAvailability } from "../availability";
import {
	AGY_LEADER_PLATFORM,
	type AgyElectedService,
	type AgyElection,
	AgyHostService,
	type AgyRouteWatch,
} from "../service";

const ROOT = "/data/agy-layers";
const SITE = "site-a";
const TOKEN = Buffer.from("TOKEN-SECRET").toString("base64");
const LOGIN = encodeAgyLogin({
	"antigravity-cli/antigravity-oauth-token-unified": TOKEN,
	"antigravity-cli/antigravity-oauth-token-unified-session": TOKEN,
});

class Timers {
	t = 0;
	next = 1;
	pending = new Map<number, { at: number; fn: () => void }>();
	now = () => this.t;
	setTimeout = (fn: () => void, ms: number) => {
		const id = this.next++;
		this.pending.set(id, { at: this.t + ms, fn });
		return id;
	};
	clearTimeout = (h: unknown) => {
		this.pending.delete(h as number);
	};
	async advance(ms: number) {
		await flush();
		const end = this.t + ms;
		for (;;) {
			const due = [...this.pending.entries()]
				.filter(([, p]) => p.at <= end)
				.sort((a, b) => a[1].at - b[1].at)[0];
			if (!due) break;
			this.pending.delete(due[0]);
			this.t = due[1].at;
			due[1].fn();
			await flush();
		}
		this.t = end;
		await flush();
	}
}

async function flush() {
	for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** Drives the hooks the way PlatformLeaderElection does. */
class FakeElection implements AgyElection {
	leader = false;
	started = 0;
	stopped = 0;
	readonly failoverThresholdMs = 90_000;
	constructor(readonly hooks: AgyElectedService) {}
	async start() {
		this.started++;
	}
	stop() {
		this.stopped++;
		if (this.leader) {
			this.leader = false;
			void this.hooks.disconnect();
		}
	}
	isLeader() {
		return this.leader;
	}
	async win() {
		await this.hooks.connect();
		this.leader = true;
	}
	/** Lost to a rival: drain, stop, report (the election's endLeadership). */
	async lose() {
		this.leader = false;
		await this.hooks.drain();
		await this.hooks.disconnect();
		await this.hooks.afterLeadershipEnded();
	}
}

class FakeRouteWatch implements AgyRouteWatch {
	judge = false;
	ticks: number[] = [];
	constructor(readonly staleMs: number) {}
	get intervalMs() {
		return Math.floor(this.staleMs / 3);
	}
	tick(now: number) {
		this.ticks.push(now);
	}
	mayJudge() {
		return this.judge;
	}
}

function ok(stdout = ""): UnkernelExecResult {
	return { stdout, stderr: "", exitCode: 0, timedOut: false, aborted: false };
}

interface SetupOptions {
	verify?: () => Promise<AgyAvailability>;
	login?: string | null;
	waitForOpenTurns?: () => Promise<void>;
}

function setup(opts: SetupOptions = {}) {
	const order: string[] = [];
	const timers = new Timers();
	let election!: FakeElection;
	let watch!: FakeRouteWatch;
	const recovered: { stalenessMs: number; mayJudge: boolean; now: number }[] = [];
	let stored: string | null = opts.login === undefined ? LOGIN : opts.login;
	const sealed: string[] = [];
	let unsubscribed = 0;
	const login = new AgyLoginController({
		exec: {
			exec: async (cmd) => {
				order.push(cmd.includes("antigravity-oauth-token-unified*") ? "sweep" : "exec");
				return ok();
			},
		},
		harnesses: {
			waitForOpenTurns: async () => {
				order.push("wait");
				await opts.waitForOpenTurns?.();
				order.push("turns-ended");
			},
			stopAll: async () => {
				order.push("stopAll");
			},
		},
		readLogin: () => stored,
		deleteCredential: () => {
			order.push("tombstone");
			stored = null;
		},
		layerRoot: ROOT,
	});
	const becameLeader = login.becameLeader.bind(login);
	login.becameLeader = () => {
		order.push("becameLeader");
		becameLeader();
	};
	const service = new AgyHostService({
		siteId: SITE,
		leaderSiteId: () => (election?.leader ? SITE : "site-b"),
		createElection: (hooks) => {
			order.push("election");
			election = new FakeElection(hooks);
			return election;
		},
		createRouteWatch: (staleMs) => {
			watch = new FakeRouteWatch(staleMs);
			return watch;
		},
		login,
		subscribeTombstone: () => {
			order.push("subscribe");
			return () => {
				unsubscribed++;
			};
		},
		verifyBinary: async () => {
			order.push("verify");
			return opts.verify ? opts.verify() : { available: true };
		},
		quota: {
			start: () => order.push("quota.start"),
			stop: () => order.push("quota.stop"),
		},
		recoverStalePeers: (o) => {
			recovered.push(o);
			return 0;
		},
		killGate: { dispose: () => order.push("killGate.dispose") },
		stopHarnesses: async () => {
			order.push("stopHarnesses");
		},
		signIn: {
			guest: signInGuest(order),
			seal: (l) => {
				sealed.push(l);
				stored = l;
			},
			isSignedIn: () => stored !== null,
		},
		timers,
	});
	return {
		service,
		login,
		order,
		timers,
		recovered,
		sealed,
		election: () => election,
		watch: () => watch,
		unsubscribed: () => unsubscribed,
	};
}

function stream(text: string): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(c) {
			if (text) c.enqueue(new TextEncoder().encode(text));
			c.close();
		},
	});
}

function proc(out: string, exitOnClose: boolean): UnkernelSubprocess {
	let finish!: (e: UnkernelSubprocessEnd) => void;
	const ended = new Promise<UnkernelSubprocessEnd>((r) => {
		finish = r;
	});
	if (!exitOnClose) finish({ kind: "exit", exitCode: 0 });
	return {
		pid: 1,
		ended,
		stdout: stream(out),
		stderr: stream(""),
		stdin: new WritableStream({
			close: () => finish({ kind: "exit", exitCode: 0 }),
		}),
		kill: () => finish({ kind: "signal", exitCode: null, signal: 9 }),
		close: async () => {},
	} as unknown as UnkernelSubprocess;
}

function signInGuest(order: string[]): AgySignInGuest {
	return {
		paths: (runId) => agyLayerPaths(ROOT, runId),
		exec: async () => ok(TOKEN),
		start: async (_runId, command) => {
			order.push(command.join(" "));
			return command[2] === "--status"
				? proc("Signed in as ada@example.com\n", false)
				: proc("Open https://accounts.google.com/o/oauth2/auth?x=1 to sign in\n", true);
		},
		end: async () => {
			order.push("signin.end");
		},
	};
}

describe("AgyHostService candidacy and leadership (R-ET57–R-ET61)", () => {
	it("joins the `antigravity` election after subscribing to the tombstone", async () => {
		const s = setup();
		await s.service.start();
		expect(s.order).toEqual(["subscribe", "election"]);
		expect(s.election().hooks.platform).toBe(AGY_LEADER_PLATFORM);
		expect(AGY_LEADER_PLATFORM).toBe("antigravity");
		expect(s.election().started).toBe(1);
		await s.service.start();
		expect(s.election().started).toBe(1);
	});

	it("on leadership marks the login leader, checks the binary, then starts quota polling (R-ET26, R-ET28)", async () => {
		const s = setup();
		await s.service.start();
		await s.election().win();
		await flush();
		expect(s.order.slice(2)).toEqual(["becameLeader", "verify", "quota.start"]);
		expect(s.login.isLeader).toBe(true);
		expect(s.service.isLeader).toBe(true);
		expect(s.service.availability).toEqual({ available: true });
	});

	it("a digest mismatch keeps the seat but leaves the provider unavailable and unpolled (R-ET26)", async () => {
		const s = setup({ verify: async () => ({ available: false, reason: "does not match" }) });
		await s.service.start();
		await s.election().win();
		await flush();
		expect(s.order).not.toContain("quota.start");
		expect(s.service.availability).toEqual({ available: false, reason: "does not match" });
		expect(s.service.isLeader).toBe(true);
	});

	it("leadership lost while the binary is checked starts no quota polling", async () => {
		let release!: () => void;
		const s = setup({
			verify: () =>
				new Promise((r) => {
					release = () => r({ available: true });
				}),
		});
		await s.service.start();
		const winning = s.election().hooks.connect();
		await flush();
		await s.election().lose();
		release();
		await winning;
		expect(s.order).not.toContain("quota.start");
		expect(s.service.availability).toBeNull();
	});

	it("connect resolves while the binary is still checked; quota starts only once it matches (R-ET26, R-ET28)", async () => {
		let release!: () => void;
		const s = setup({
			verify: () =>
				new Promise((r) => {
					release = () => r({ available: true });
				}),
		});
		await s.service.start();
		await s.election().hooks.connect();
		expect(s.order).toContain("verify");
		expect(s.login.isLeader).toBe(true);
		expect(s.order).not.toContain("quota.start");
		expect(s.service.availability).toBeNull();
		release();
		await flush();
		expect(s.order).toContain("quota.start");
		expect(s.service.availability).toEqual({ available: true });
	});

	it("a binary check that throws is logged, not left unhandled, and starts no quota polling", async () => {
		const s = setup();
		const warnings: string[] = [];
		const service = new AgyHostService({
			...(s.service as unknown as { options: ConstructorParameters<typeof AgyHostService>[0] })
				.options,
			verifyBinary: async () => {
				throw new Error("guest gone");
			},
			logger: { warn: (m) => warnings.push(m), info: () => {} },
		});
		await service.start();
		await s.election().win();
		await flush();
		expect(warnings).toEqual(["[antigravity] binary check failed"]);
		expect(s.order).not.toContain("quota.start");
		await service.stop();
	});

	it("a rival replacing the seat (disconnect without drain) still relinquishes the login (R-ET60, R-ET61)", async () => {
		let release!: () => void;
		const s = setup({
			verify: () =>
				new Promise((r) => {
					release = () => r({ available: true });
				}),
		});
		await s.service.start();
		await s.election().hooks.connect();
		expect(s.login.isLeader).toBe(true);
		s.order.length = 0;
		// PlatformLeaderElection's ownership_replaced path: disconnect only.
		await s.election().hooks.disconnect();
		expect(s.login.isLeader).toBe(false);
		expect(s.service.isLeader).toBe(false);
		expect(s.order).toEqual(["quota.stop", "wait", "turns-ended", "stopAll", "sweep"]);
		release();
		await flush();
		expect(s.order).not.toContain("quota.start");
		expect(s.service.availability).toBeNull();
	});

	it("loss stops polling, waits for open turns, stops harnesses, then sweeps (R-ET60, R-ET61)", async () => {
		let releaseTurns!: () => void;
		const turns = new Promise<void>((r) => {
			releaseTurns = r;
		});
		const s = setup({ waitForOpenTurns: () => turns });
		await s.service.start();
		await s.election().win();
		s.order.length = 0;
		const losing = s.election().lose();
		await flush();
		expect(s.order).toEqual(["quota.stop", "wait"]);
		expect(s.login.isLeader).toBe(false);
		expect(s.service.isLeader).toBe(false);
		releaseTurns();
		await losing;
		expect(s.order).toEqual([
			"quota.stop",
			"wait",
			"turns-ended",
			"stopAll",
			"sweep",
			"quota.stop",
		]);
	});

	it("drain and the end hook share one loss", async () => {
		const s = setup();
		await s.service.start();
		await s.election().win();
		await s.election().lose();
		expect(s.order.filter((o) => o === "wait")).toHaveLength(1);
		expect(s.order.filter((o) => o === "sweep")).toHaveLength(1);
	});

	it("a non-candidate clearing a seat it held at startup sweeps its copies (R-ET59, R-ET61)", async () => {
		const s = setup();
		await s.service.start();
		await s.election().hooks.afterLeadershipEnded();
		expect(s.order).toEqual(["subscribe", "election", "wait", "turns-ended", "stopAll", "sweep"]);
	});

	it("regaining leadership waits for the previous loss to finish sweeping", async () => {
		let releaseTurns!: () => void;
		const turns = new Promise<void>((r) => {
			releaseTurns = r;
		});
		const s = setup({ waitForOpenTurns: () => turns });
		await s.service.start();
		await s.election().win();
		const losing = s.election().lose();
		await flush();
		s.order.length = 0;
		const rewinning = s.election().win();
		await flush();
		expect(s.order).not.toContain("becameLeader");
		releaseTurns();
		await Promise.all([losing, rewinning]);
		expect(s.order.indexOf("sweep")).toBeLessThan(s.order.indexOf("becameLeader"));
		expect(s.login.isLeader).toBe(true);
	});

	it("shutdown stops leader work without waiting for turns or sweeping", async () => {
		const s = setup();
		await s.service.start();
		await s.election().win();
		s.order.length = 0;
		await s.service.stop();
		expect(s.order).not.toContain("wait");
		expect(s.order).not.toContain("sweep");
	});
});

describe("AgyHostService stale peer turns (R-ET166)", () => {
	it("judges only on a pass the route watch allows, with the election's threshold", async () => {
		const s = setup();
		await s.service.start();
		expect(s.watch().staleMs).toBe(90_000);
		await s.election().win();
		const interval = s.watch().intervalMs;
		await s.timers.advance(interval * 3);
		expect(s.watch().ticks.length).toBeGreaterThanOrEqual(4);
		expect(s.recovered).toEqual([]);
		s.watch().judge = true;
		await s.timers.advance(interval);
		expect(s.recovered).toEqual([{ stalenessMs: 90_000, mayJudge: true, now: interval * 4 }]);
	});

	it("does not run before leadership or after it ends", async () => {
		const s = setup();
		await s.service.start();
		s.watch().judge = true;
		await s.timers.advance(s.watch().intervalMs * 3);
		expect(s.watch().ticks).toEqual([]);
		await s.election().win();
		await s.election().lose();
		const ticks = s.watch().ticks.length;
		await s.timers.advance(s.watch().intervalMs * 3);
		expect(s.watch().ticks.length).toBe(ticks);
		expect(s.timers.pending.size).toBe(0);
	});

	it("a failing pass is logged and the next pass still runs", async () => {
		const s = setup();
		let calls = 0;
		const warnings: string[] = [];
		const service = new AgyHostService({
			...(s.service as unknown as { options: ConstructorParameters<typeof AgyHostService>[0] })
				.options,
			recoverStalePeers: () => {
				calls++;
				throw new Error("db locked");
			},
			logger: { warn: (m) => warnings.push(m), info: () => {} },
		});
		await service.start();
		s.watch().judge = true;
		await s.election().win();
		await s.timers.advance(s.watch().intervalMs * 2);
		expect(calls).toBe(3);
		expect(warnings.length).toBe(3);
		await service.stop();
	});
});

describe("AgyHostService sign-out on every host (R-ET69)", () => {
	function tombstoneSetup() {
		const db = new Database(":memory:");
		applySchema(db);
		const bus = new TypedEventEmitter();
		const now = new Date().toISOString();
		const write = (deleted: 0 | 1) => {
			db.run(
				`INSERT INTO credentials (id, kind, scope_type, scope_id, ciphertext, nonce, key_id, updated_by, created_at, modified_at, deleted)
				 VALUES (?, 'secret', 'provider', 'antigravity', 'c', 'n', 'k', 'peer', ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET deleted = excluded.deleted`,
				[AGY_LOGIN_CREDENTIAL_ID, now, now, deleted],
			);
			bus.emit("changelog:written", { hlc: "h", tableName: "credentials", siteId: "peer" });
		};
		const s = setup();
		const service = new AgyHostService({
			...(s.service as unknown as { options: ConstructorParameters<typeof AgyHostService>[0] })
				.options,
			subscribeTombstone: () =>
				subscribeAgyLoginTombstone({ db, eventBus: bus, controller: s.login }),
		});
		return { ...s, service, write };
	}

	it("a host that never led stops its harnesses and sweeps when the tombstone arrives", async () => {
		const t = tombstoneSetup();
		t.write(0);
		await t.service.start();
		t.order.length = 0;
		t.write(1);
		await flush();
		expect(t.order).toEqual(["stopAll", "sweep"]);
	});

	it("a former leader sweeps too", async () => {
		const t = tombstoneSetup();
		t.write(0);
		await t.service.start();
		await t.election().win();
		await t.election().lose();
		t.order.length = 0;
		t.write(1);
		await flush();
		expect(t.order).toEqual(["stopAll", "sweep"]);
	});

	it("stop() unsubscribes, so a later tombstone does nothing here", async () => {
		const t = tombstoneSetup();
		t.write(0);
		await t.service.start();
		await t.service.stop();
		t.order.length = 0;
		t.write(1);
		await flush();
		expect(t.order).toEqual([]);
	});
});

describe("AgyHostService operator sign-in (R-ET67–R-ET69)", () => {
	it("forwards this host's site and the live leader", async () => {
		const s = setup();
		await s.service.start();
		const deps = s.service.oauthDeps();
		expect(deps.siteId).toBe(SITE);
		expect(deps.notice).toBe(AGY_TELEMETRY_NOTICE);
		expect(deps.leaderSiteId()).toBe("site-b");
		await s.election().win();
		expect(deps.leaderSiteId()).toBe(SITE);
	});

	it("a sign-in on the leader runs agy login, confirms the account, and seals the login", async () => {
		const s = setup({ login: null });
		await s.service.start();
		await s.election().win();
		const deps = s.service.oauthDeps();
		expect(deps.isSignedIn()).toBe(false);
		const signIn = deps.createSignIn("agy-signin-1");
		const { url } = await signIn.begin();
		expect(url).toBe("https://accounts.google.com/o/oauth2/auth?x=1");
		expect(s.order).toContain("agy login --no-browser");
		const { account } = await signIn.submitCode("4/CODE");
		expect(account).toBe("ada@example.com");
		await signIn.confirm(account);
		expect(signIn.state.phase).toBe("signed_in");
		expect(s.sealed).toHaveLength(1);
		expect(decodeAgyLogin(s.sealed[0] as string)).toBeTruthy();
		expect(deps.isSignedIn()).toBe(true);
	});

	it("a sign-in off the leader is refused before agy runs", async () => {
		const s = setup({ login: null });
		await s.service.start();
		const signIn = s.service.oauthDeps().createSignIn("agy-signin-2");
		await expect(signIn.begin()).rejects.toThrow("sign-in runs on the Antigravity leader");
		expect(s.order).not.toContain("agy login --no-browser");
	});

	it("a sign-in loses the leader check once leadership is lost", async () => {
		const s = setup({ login: null });
		await s.service.start();
		await s.election().win();
		await s.election().lose();
		const signIn = s.service.oauthDeps().createSignIn("agy-signin-3");
		await expect(signIn.begin()).rejects.toThrow("sign-in runs on the Antigravity leader");
	});

	it("sign-out tombstones the login, stops harnesses, and sweeps", async () => {
		const s = setup();
		await s.service.start();
		const deps = s.service.oauthDeps();
		expect(deps.isSignedIn()).toBe(true);
		s.order.length = 0;
		await deps.signOut();
		expect(s.order).toEqual(["tombstone", "stopAll", "sweep"]);
		expect(deps.isSignedIn()).toBe(false);
	});
});

describe("AgyHostService stop()", () => {
	it("leaves no timer, listener, election, or harness behind", async () => {
		const s = setup();
		await s.service.start();
		await s.election().win();
		expect(s.timers.pending.size).toBeGreaterThan(0);
		s.order.length = 0;
		await s.service.stop();
		expect(s.unsubscribed()).toBe(1);
		expect(s.election().stopped).toBe(1);
		expect(s.timers.pending.size).toBe(0);
		expect(s.order).toContain("quota.stop");
		expect(s.order).toContain("killGate.dispose");
		expect(s.order).toContain("stopHarnesses");
		expect(s.service.isLeader).toBe(false);
	});

	it("is idempotent, and start() after stop() does nothing", async () => {
		const s = setup();
		await s.service.start();
		await s.service.stop();
		await s.service.stop();
		expect(s.unsubscribed()).toBe(1);
		expect(s.order.filter((o) => o === "stopHarnesses")).toHaveLength(1);
		await s.service.start();
		expect(s.election().started).toBe(1);
	});

	it("a stop before start still disposes the kill gate and stops harnesses", async () => {
		const s = setup();
		await s.service.stop();
		expect(s.order).toEqual(["killGate.dispose", "stopHarnesses"]);
		await s.service.start();
		expect(s.order).not.toContain("subscribe");
	});

	it("a leadership gained after stop() is refused", async () => {
		const s = setup();
		await s.service.start();
		const hooks = s.election().hooks;
		await s.service.stop();
		await expect(hooks.connect()).rejects.toThrow("stopped");
		expect(s.login.isLeader).toBe(false);
	});

	it("a stop while the binary is checked starts no quota polling and leaves no timer", async () => {
		let release!: () => void;
		const s = setup({
			verify: () =>
				new Promise((r) => {
					release = () => r({ available: true });
				}),
		});
		await s.service.start();
		const winning = s.election().hooks.connect();
		await flush();
		await s.service.stop();
		release();
		await winning;
		expect(s.order).not.toContain("quota.start");
		expect(s.timers.pending.size).toBe(0);
		expect(s.service.isLeader).toBe(false);
	});
});
