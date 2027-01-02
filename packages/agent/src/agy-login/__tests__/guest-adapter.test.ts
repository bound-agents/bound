/**
 * The sign-in and login controller over the harness guest
 * (2026-12-29-antigravity-external-turns.md R-ET61, R-ET65, R-ET67, R-ET69).
 */
import { describe, expect, it } from "bun:test";
import type { UnkernelExecResult, UnkernelSubprocess } from "@bound/sandbox";
import type { AgyStartHarness } from "../../agy-guest/guest";
import { agyLayerPaths } from "../../agy-guest/namespace";
import { type AgyLoginGuestHost, agyLoginHarnesses, agySignInGuest } from "../guest-adapter";

function fakeHost() {
	const calls: string[] = [];
	const starts: AgyStartHarness[] = [];
	const ends: { runId: string; deleteLayer: boolean }[] = [];
	const execs: { command: string; stdin?: string }[] = [];
	const proc = { pid: 3 } as unknown as UnkernelSubprocess;
	const host: AgyLoginGuestHost = {
		layerPaths: (runId) => agyLayerPaths("/data/agy-layers", runId),
		async exec(command, options): Promise<UnkernelExecResult> {
			execs.push({ command, ...(options?.stdin !== undefined && { stdin: options.stdin }) });
			return { stdout: "out", stderr: "", exitCode: 0, timedOut: false, aborted: false };
		},
		async startHarness(request) {
			starts.push(request);
			return proc;
		},
		async endNamespace(runId, opts) {
			ends.push({ runId, deleteLayer: opts.deleteLayer });
		},
		async stopAll() {
			calls.push("stopAll");
		},
	};
	return { host, calls, starts, ends, execs, proc };
}

describe("agySignInGuest", () => {
	it("resolves a run's layer through the guest", () => {
		const { host } = fakeHost();
		expect(agySignInGuest(host).paths("signin-1")).toEqual(
			agyLayerPaths("/data/agy-layers", "signin-1"),
		);
	});

	it("starts each sign-in command in the run's ephemeral namespace with its env", async () => {
		const { host, starts, proc } = fakeHost();
		const got = await agySignInGuest(host).start("signin-1", ["agy", "login", "--no-browser"], {
			AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
		});
		expect(got).toBe(proc);
		expect(starts).toEqual([
			{
				runId: "signin-1",
				ephemeral: true,
				agentsMd: "",
				command: ["agy", "login", "--no-browser"],
				env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
			},
		]);
	});

	it("ends the namespace and deletes its layer", async () => {
		const { host, ends } = fakeHost();
		await agySignInGuest(host).end("signin-1");
		expect(ends).toEqual([{ runId: "signin-1", deleteLayer: true }]);
	});

	it("runs login scripts in the root namespace, bytes on stdin only", async () => {
		const { host, execs } = fakeHost();
		const guest = agySignInGuest(host);
		await guest.exec("base64 -d > x", { stdin: "QUJD" });
		await guest.exec("true");
		expect(execs).toEqual([{ command: "base64 -d > x", stdin: "QUJD" }, { command: "true" }]);
	});
});

describe("agyLoginHarnesses", () => {
	it("stops every harness on the guest and waits for open turns through the host", async () => {
		const { host, calls } = fakeHost();
		const harnesses = agyLoginHarnesses(host, async () => {
			calls.push("waited");
		});
		await harnesses.waitForOpenTurns();
		await harnesses.stopAll();
		expect(calls).toEqual(["waited", "stopAll"]);
	});
});
