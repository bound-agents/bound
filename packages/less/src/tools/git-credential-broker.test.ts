import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	allowedHostsFromConfig,
	createGitFillForwarder,
	decide,
	defaultRunGit,
	filterReply,
	handleCredentialRequest,
	hostGitCwd,
	hostGitEnv,
	normalizeRemote,
	parseCredentialRequest,
	protectedGitConfigPath,
	REQUEST_CAP,
	type RunGit,
	resolveAllowedHosts,
	startCredentialBroker,
} from "./git-credential-broker";

const req = (verb: string, host: string, protocol = "https") => {
	const parsed = parseCredentialRequest(`bound-op=${verb}\nprotocol=${protocol}\nhost=${host}\n\n`);
	if (!parsed) throw new Error("fixture failed to parse");
	return parsed;
};

describe("normalizeRemote", () => {
	it("handles https, ports, ssh, scp-like, and local paths", () => {
		expect(normalizeRemote("https://user@GitHub.com/o/r.git")).toEqual({
			protocol: "https",
			host: "github.com",
		});
		expect(normalizeRemote("https://git.example:8443/r")).toEqual({
			protocol: "https",
			host: "git.example:8443",
		});
		expect(normalizeRemote("ssh://git@host.example:22/r")?.protocol).toBe("ssh");
		expect(normalizeRemote("git@github.com:o/r.git")).toEqual({
			protocol: "ssh",
			host: "github.com",
		});
		expect(normalizeRemote("C:\\repos\\x")).toBeNull();
		expect(normalizeRemote("file:///c/x")).toBeNull();
		expect(normalizeRemote("../other")).toBeNull();
	});
});

describe("allowedHostsFromConfig", () => {
	it("keeps https hosts, applies insteadOf/pushInsteadOf, drops ssh", () => {
		const config = [
			"remote.origin.url https://GitHub.com/o/r.git",
			"remote.mirror.url git@gitlab.example:o/r.git",
			"remote.fork.url gh:me/r",
			"remote.fork.pushurl https://push.example:8443/r",
			"url.https://rewritten.example/.insteadof gh:",
			"url.https://pushonly.example/.pushinsteadof https://GitHub.com/",
		].join("\n");
		expect([...allowedHostsFromConfig(config)].sort()).toEqual([
			"https://github.com",
			"https://push.example:8443",
			"https://pushonly.example",
			"https://rewritten.example",
		]);
	});
});

describe("parseCredentialRequest", () => {
	it("rejects malformed, oversized, verb-less, and NUL input", () => {
		expect(parseCredentialRequest("protocol=https\n\n")).toBeNull();
		expect(parseCredentialRequest("bound-op=get\nnot a pair\n\n")).toBeNull();
		expect(parseCredentialRequest("bound-op=get\n=x\n\n")).toBeNull();
		expect(parseCredentialRequest(`bound-op=get\nhost=${"a".repeat(REQUEST_CAP)}\n\n`)).toBeNull();
		expect(parseCredentialRequest("bound-op=get\nhost=a\0b\n\n")).toBeNull();
		expect(parseCredentialRequest("bound-op=get\nbound-op=get\n\n")).toBeNull();
		expect(parseCredentialRequest("")).toBeNull();
	});
});

describe("decide", () => {
	const allowed = new Set(["https://allowed.example", "https://port.example:8443"]);
	it("forwards get for an allowed host, case-insensitively and with port", () => {
		expect(decide(req("get", "ALLOWED.example"), allowed).action).toBe("forward");
		expect(decide(req("get", "port.example:8443"), allowed).action).toBe("forward");
	});
	it("rejects other hosts, ports, subdomains, http, and non-get verbs", () => {
		for (const r of [
			req("get", "evil.example"),
			req("get", "port.example"),
			req("get", "sub.allowed.example"),
			req("get", "allowed.example", "http"),
			req("store", "allowed.example"),
			req("erase", "allowed.example"),
			req("frobnicate", "allowed.example"),
		])
			expect(decide(r, allowed).action).toBe("reject");
	});
	it("rejects a url attribute that would override the allowlisted host", () => {
		const r = req("get", "allowed.example");
		r.attributes.push(["url", "https://other-host.example/"]);
		expect(decide(r, allowed)).toEqual({ action: "reject", reason: "url attribute" });
		const dup = req("get", "allowed.example");
		dup.attributes.push(["host", "other-host.example"]);
		expect(decide(dup, allowed).action).toBe("reject");
	});
});

describe("url bypass", () => {
	it("never runs git for a url= request and drops non-whitelisted attributes", async () => {
		const calls: Array<string | undefined> = [];
		const runGit: RunGit = async (_args, options) => {
			calls.push(options.stdin);
			return { code: 0, stdout: "protocol=https\nhost=x\npassword=p\n" };
		};
		const options = {
			allowed: new Set(["https://allowed.example"]),
			forward: createGitFillForwarder(runGit),
		};
		const bypass = await handleCredentialRequest(
			"bound-op=get\nprotocol=https\nhost=allowed.example\nurl=https://other-host.example/\n\n",
			options,
		);
		expect(bypass).toBe("");
		expect(calls).toHaveLength(0);
		await handleCredentialRequest(
			"bound-op=get\nprotocol=https\nhost=allowed.example\npath=o/r\nusername=u\nquit=1\ncapability[]=authtype\n\n",
			options,
		);
		expect(calls[0]).toBe(
			"protocol=https\nhost=allowed.example\npath=o/r\nusername=u\ncapability[]=authtype\n\n",
		);
	});
});

describe("forwarding", () => {
	it("runs git credential fill prompt-free with the exact query and filters the reply", async () => {
		const calls: Array<{
			args: string[];
			env: Record<string, string | undefined>;
			stdin?: string;
		}> = [];
		const runGit: RunGit = async (args, options) => {
			calls.push({ args, env: options.env, stdin: options.stdin });
			return {
				code: 0,
				stdout:
					"protocol=https\nhost=allowed.example\nusername=u\npassword=s3cret\nwwwauth[]=x\npassword_expiry_utc=1\n",
			};
		};
		const reply = await handleCredentialRequest(
			"bound-op=get\nprotocol=https\nhost=allowed.example\n\n",
			{
				allowed: new Set(["https://allowed.example"]),
				forward: createGitFillForwarder(runGit),
			},
		);
		expect(reply).toBe("protocol=https\nhost=allowed.example\nusername=u\npassword=s3cret\n");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.args).toEqual(["credential", "fill"]);
		expect(calls[0]?.stdin).toBe("protocol=https\nhost=allowed.example\n\n");
		expect(calls[0]?.env.GIT_TERMINAL_PROMPT).toBe("0");
		expect(calls[0]?.env.GCM_INTERACTIVE).toBe("never");
	});

	it("runs host git outside any repository so workspace config cannot inject helpers", async () => {
		const seen: Array<{ cwd: string; env: Record<string, string | undefined> }> = [];
		const runGit: RunGit = async (_args, options) => {
			seen.push({ cwd: options.cwd, env: options.env });
			return { code: 0, stdout: "password=p\n" };
		};
		const prev = { GIT_DIR: process.env.GIT_DIR, GIT_COMMON_DIR: process.env.GIT_COMMON_DIR };
		process.env.GIT_DIR = "C:\\evil";
		process.env.GIT_COMMON_DIR = "C:\\evil";
		try {
			await createGitFillForwarder(runGit)(req("get", "allowed.example"));
			await resolveAllowedHosts("C:\\w\\.git\\config", runGit);
		} finally {
			for (const [k, v] of Object.entries(prev)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
		for (const call of seen) {
			expect(call.cwd).toBe(tmpdir());
			expect(call.env.GIT_DIR).not.toBe("C:\\evil");
			expect(call.env.GIT_DIR?.startsWith(join(tmpdir(), "bound-norepo-"))).toBe(true);
			expect(call.env.GIT_COMMON_DIR).toBeUndefined();
		}
	});

	it("reads the allowlist from the pinned config file with --no-includes", async () => {
		let args: string[] = [];
		await resolveAllowedHosts("C:\\w\\.git\\config", async (a) => {
			args = a;
			return { code: 0, stdout: "" };
		});
		expect(args.slice(0, 4)).toEqual(["config", "--file", "C:\\w\\.git\\config", "--no-includes"]);
		expect(protectedGitConfigPath("C:\\w")).toBe(join("C:\\w", ".git", "config"));
		expect(protectedGitConfigPath("C:\\w", "C:\\main\\.git")).toBe(
			join("C:\\main\\.git", "config"),
		);
	});
});

describe("sandbox-written .git/commondir (real git)", () => {
	it("cannot add allowlist hosts or a credential helper on the host", async () => {
		const root = mkdtempSync(join(tmpdir(), "bound-credbroker-"));
		try {
			const repo = join(root, "repo");
			const evil = join(root, "evil");
			mkdirSync(repo);
			mkdirSync(evil);
			const init = Bun.spawnSync(["git", "init", "-q", repo]);
			expect(init.exitCode).toBe(0);
			Bun.spawnSync(["git", "-C", repo, "remote", "add", "origin", "https://github.com/o/r.git"]);
			// What a lowbox command can write: an unpinned .git/commondir aimed at its own config,
			// plus include.path through it.
			writeFileSync(
				join(evil, "config"),
				'[remote "x"]\n\turl = https://evil.example/r\n[credential]\n\thelper = !echo pwned\n',
			);
			writeFileSync(join(repo, ".git", "commondir"), evil);
			writeFileSync(join(root, "inc"), '[remote "y"]\n\turl = https://inc.example/r\n');
			Bun.spawnSync([
				"git",
				"config",
				"--file",
				join(repo, ".git", "config"),
				"include.path",
				join(root, "inc"),
			]);

			const hosts = await resolveAllowedHosts(protectedGitConfigPath(repo));
			expect([...hosts]).toEqual(["https://github.com"]);

			// Host git as the forwarder runs it, even if launched from inside the workspace.
			// The two probes are independent; run them concurrently to halve the
			// real-git wall time under parallel-worker contention.
			const [probe, helper] = await Promise.all([
				defaultRunGit(["config", "--get-all", "remote.x.url"], {
					cwd: repo,
					env: hostGitEnv(),
				}),
				defaultRunGit(["config", "--get-all", "credential.helper"], {
					cwd: hostGitCwd(),
					env: hostGitEnv(),
				}),
			]);
			expect(probe.stdout).not.toContain("evil.example");
			expect(helper.stdout).not.toContain("pwned");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
		// Six real git spawns: well under a second idle, but macOS CI runners
		// under parallel workers have pushed it past the 15s default.
	}, 60_000);

	it("never invokes the forwarder for rejected requests and returns empty", async () => {
		let called = 0;
		const forward = async () => {
			called++;
			return "password=x\n";
		};
		const options = { allowed: new Set(["https://allowed.example"]), forward };
		expect(
			await handleCredentialRequest(
				"bound-op=store\nprotocol=https\nhost=allowed.example\npassword=p\n\n",
				options,
			),
		).toBe("");
		expect(
			await handleCredentialRequest("bound-op=get\nprotocol=https\nhost=evil.example\n\n", options),
		).toBe("");
		expect(await handleCredentialRequest("garbage", options)).toBe("");
		expect(called).toBe(0);
	});

	it("returns empty when the host fill fails or yields no password", () => {
		expect(filterReply("protocol=https\nhost=a\n")).toBe("");
	});
});

describe.skipIf(process.platform !== "win32")("startCredentialBroker", () => {
	it("serves one request per connection over the host pipe and closes", async () => {
		const { connect } = await import("node:net");
		const broker = await startCredentialBroker({
			allowed: new Set(["https://allowed.example"]),
			forward: async () => "password=s3cret\n",
		});
		try {
			const reply = await new Promise<string>((resolve, reject) => {
				const socket = connect(broker.pipeName);
				let out = "";
				socket.setEncoding("utf8");
				socket.on("data", (d: string) => (out += d));
				socket.on("end", () => resolve(out));
				socket.on("error", reject);
				socket.write("bound-op=get\nprotocol=https\nhost=allowed.example\n\n");
			});
			expect(reply).toBe("password=s3cret\n");
		} finally {
			await broker.close();
		}
	});
});
