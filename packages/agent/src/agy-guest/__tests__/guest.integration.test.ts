/**
 * The harness guest on a real Debian guest (2026-12-29-antigravity-external-turns.md
 * R-ET44–R-ET46, R-ET49, R-ET50, §4.4).
 */
import { expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	checkUnkernelSupport,
	createClusterFs,
	createUnkernelExecutor,
	type UnkernelSubprocess,
} from "@bound/sandbox";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { AgyHarnessGuest, agyGuestExecutorOptions } from "../guest";
import { agyJoinArgv } from "../namespace";

// Run with BOUND_LIVE_SANDBOX_NET=1 bun test packages/agent/src/agy-guest/__tests__/guest.integration.test.ts
// Boots the Debian guest image with a fresh data disk. Uses no network.
const live = process.env.BOUND_LIVE_SANDBOX_NET === "1";
const support = checkUnkernelSupport();

const quote = (args: readonly string[]) =>
	args.map((a) => `'${a.replaceAll("'", `'\\''`)}'`).join(" ");

async function readUntil(proc: UnkernelSubprocess, marker: string, ms: number): Promise<string> {
	const reader = proc.stdout.getReader();
	const decoder = new TextDecoder();
	let text = "";
	const deadline = Date.now() + ms;
	try {
		while (!text.includes(marker)) {
			const left = deadline - Date.now();
			if (left <= 0) throw new Error(`no ${marker} in ${JSON.stringify(text)}`);
			const chunk = await Promise.race([
				reader.read(),
				Bun.sleep(left).then(() => ({ done: true, value: undefined }) as const),
			]);
			if (chunk.done) break;
			text += decoder.decode(chunk.value, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
	// stdout and stderr share one connection: keep both drained so the guest never blocks.
	void proc.stdout.pipeTo(new WritableStream()).catch(() => {});
	void proc.stderr.pipeTo(new WritableStream()).catch(() => {});
	return text;
}

function liveGuest(opts: { harnessIdleMs: number; vmIdleTimeoutMs?: number }) {
	const dir = mkdtempSync(join(tmpdir(), "agy-guest-"));
	const executor = createUnkernelExecutor({
		...agyGuestExecutorOptions({
			clusterFs: createClusterFs({ hostName: "test", syncEnabled: false }),
			distro: { kind: "named", name: "debian" },
			bmsBashNetwork: "deny",
			bridgePort: () => null,
			dataDiskPath: join(dir, "agy.kwdata"),
			...(opts.vmIdleTimeoutMs !== undefined && { idleTimeoutMs: opts.vmIdleTimeoutMs }),
		}),
		timeoutMs: 300_000,
	});
	const guest = new AgyHarnessGuest({ executor, harnessIdleMs: opts.harnessIdleMs });
	const harness = (runId: string) =>
		guest.startHarness({
			runId,
			ephemeral: false,
			agentsMd: `# ${runId}`,
			command: ["sh", "-c", "echo harness-up; pwd; exec sleep 3600"],
		});
	const root = (script: string) => executor.exec(script);
	const inNs = (runId: string, script: string) => {
		const pid = guest.namespacePid(runId);
		if (pid === undefined) throw new Error(`${runId} has no namespace`);
		const argv = agyJoinArgv(pid, ["sh", "-c", script]);
		return executor.exec(quote([argv.file, ...argv.args]));
	};
	const ok = async (runId: string, script: string) => {
		const r = await inNs(runId, script);
		expect(r.exitCode, `${runId}: ${script}\n${r.stderr}`).toBe(0);
		return r.stdout;
	};
	const dispose = async () => {
		try {
			await guest.dispose();
		} finally {
			cleanupTmpDirSync(dir);
		}
	};
	return { executor, guest, harness, root, ok, dispose };
}

test(
	"debian: thread namespaces are isolated, unprivileged, and idle out keeping their layer (R-ET44–R-ET50)",
	{ skip: !live || !support.supported, timeout: 600_000 },
	async () => {
		const { executor, guest, harness, root, ok, dispose } = liveGuest({ harnessIdleMs: 3_000 });
		try {
			// 7. A harness starts through startHarness, in its run's directory.
			const h1 = await harness("t1");
			const out1 = await readUntil(h1, "/run/bound/external/t1", 120_000);
			expect(out1).toContain("harness-up");
			guest.promptOpened("t1");
			const h2 = await harness("t2");
			await readUntil(h2, "/run/bound/external/t2", 120_000);
			guest.promptOpened("t2");
			console.info("[agy] two harnesses up", guest.namespacePid("t1"), guest.namespacePid("t2"));

			// 1. Each namespace sees its own /etc and /root/.gemini writes only.
			await ok("t1", "echo one > /etc/agy-probe && echo one > /root/.gemini/probe");
			await ok("t2", "echo two > /etc/agy-probe && echo two > /root/.gemini/probe");
			expect(await ok("t1", "cat /etc/agy-probe /root/.gemini/probe")).toBe("one\none\n");
			expect(await ok("t2", "cat /etc/agy-probe /root/.gemini/probe")).toBe("two\ntwo\n");
			expect((await root("cat /etc/agy-probe")).exitCode).not.toBe(0);
			expect(
				await ok("t1", "cat /run/bound/external/t1/AGENTS.md; echo; ls /run/bound/external"),
			).toBe("# t1\nt1\n");
			// apt runs as root: the namespace cannot become apt's `_apt` sandbox user.
			expect(await ok("t1", "cat /etc/apt/apt.conf.d/00bound-sandbox")).toBe(
				'APT::Sandbox::User "root";\n',
			);
			expect(await ok("t2", "apt-config shell U APT::Sandbox::User")).toBe("U='root'\n");

			// 2. The data disk, and so the other thread's layer, is hidden.
			expect(await ok("t1", "ls -A /data")).toBe("");
			expect(await ok("t1", "ls -A /home; ls -A /mnt /media")).toBe("user\n/media:\n\n/mnt:\n");
			expect(await ok("t1", "ls -A /run /run/bound")).toBe(
				"/run:\nbound\n\n/run/bound:\nbin\nconfig\nexternal\n",
			);

			// 3. /dev holds no block device; /proc/sys and /sys are read-only.
			expect(await ok("t1", "find /dev -type b | wc -l")).toBe("0\n");
			const mounts = await ok("t1", "cat /proc/mounts");
			expect(mounts).toMatch(/ \/proc\/sys proc ro,/);
			expect(mounts).toMatch(/ \/sys sysfs ro,/);
			// The data disk stays in the table under the tmpfs that covers it.
			const dataMounts = mounts.split("\n").filter((l) => l.split(" ")[1] === "/data");
			expect(dataMounts.at(-1)).toMatch(/^tmpfs \/data tmpfs ro,/);

			// 4. No mounting, no user namespaces, no kernel tunables.
			const denied = await ok(
				"t1",
				[
					"mount -t tmpfs tmpfs /mnt 2>/dev/null; echo mount=$?",
					"unshare -U true 2>/dev/null; echo userns=$?",
					"(echo x > /proc/sys/kernel/core_pattern) 2>/dev/null; echo core=$?",
					"(echo 1 > /proc/sys/user/max_user_namespaces) 2>/dev/null; echo maxns=$?",
					"grep CapEff /proc/self/status",
				].join("; "),
			);
			console.info(`[agy] denied:\n${denied}`);
			expect(denied).not.toMatch(/mount=0|userns=0|core=0|maxns=0/);
			expect(denied).toContain("CapEff:\t00000000000004fb");
			expect((await root("cat /proc/sys/user/max_user_namespaces")).stdout).toBe("0\n");

			// 5. The workspace and the system files stay writable.
			await ok(
				"t1",
				"echo shared > /home/user/agy-shared && mkdir -p /var/lib/agy && echo v > /var/lib/agy/x",
			);
			expect(await ok("t2", "cat /home/user/agy-shared")).toBe("shared\n");
			expect(await ok("t2", "cat /var/lib/agy/x 2>/dev/null || echo none")).toBe("none\n");

			// 6. Killing the holder ends a background process in the namespace.
			await ok("t2", "setsid sleep 987 >/dev/null 2>&1 < /dev/null &");
			// Counts argv words that are exactly 987: only the sleep has one.
			const sleepers = "cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' '\\n' | grep -cx 987";
			expect((await root(sleepers)).stdout.trim()).toBe("1");
			await guest.endNamespace("t2", { deleteLayer: false });
			await Bun.sleep(500);
			expect((await root(sleepers)).stdout.trim()).toBe("0");
			expect((await root("cat /data/agy-layers/t2/upper/etc/agy-probe")).stdout).toBe("two\n");

			// 6b. SIGKILL on a joined command's handle ends the command, not only nsenter (R-ET162).
			const t1Pid = guest.namespacePid("t1");
			if (t1Pid === undefined) throw new Error("t1 has no namespace");
			// One argv word: only the sleep, not nsenter or setpriv, has `654` alone.
			const join = agyJoinArgv(t1Pid, ["sh", "-c", "exec sleep 654"]);
			const joined = await executor.spawn(join.file, join.args, { cwd: "/" });
			void joined.stdout.pipeTo(new WritableStream()).catch(() => {});
			void joined.stderr.pipeTo(new WritableStream()).catch(() => {});
			const joinedSleepers = "cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' '\\n' | grep -cx 654";
			const until = Date.now() + 10_000;
			while ((await root(joinedSleepers)).stdout.trim() !== "1" && Date.now() < until)
				await Bun.sleep(200);
			expect((await root(joinedSleepers)).stdout.trim()).toBe("1");
			joined.kill("SIGKILL");
			await joined.ended;
			await Bun.sleep(500);
			expect((await root(joinedSleepers)).stdout.trim()).toBe("0");

			// 8. An idle harness stops its holder; the layer stays for the next namespace.
			const firstPid = guest.namespacePid("t1");
			guest.promptClosed("t1");
			const deadline = Date.now() + 30_000;
			while (guest.namespacePid("t1") !== undefined && Date.now() < deadline) await Bun.sleep(200);
			expect(guest.namespacePid("t1")).toBeUndefined();
			expect((await root(`[ ! -e /proc/${firstPid} ] && echo gone`)).stdout).toBe("gone\n");
			expect((await root("cat /data/agy-layers/t1/upper/etc/agy-probe")).stdout).toBe("one\n");
			expect(executor.subprocessCount).toBe(0);
			const h3 = await harness("t1");
			await readUntil(h3, "/run/bound/external/t1", 120_000);
			expect(guest.namespacePid("t1")).not.toBe(firstPid);
			expect(await ok("t1", "cat /etc/agy-probe /root/.gemini/probe")).toBe("one\none\n");
			console.info("[agy] idle stop kept the layer; new namespace", guest.namespacePid("t1"));
		} finally {
			await dispose();
		}
	},
);

test(
	"debian: a guest that idled out reboots hardened, and the thread's layer survives on the data disk (R-ET42, R-ET45, R-ET107)",
	{ skip: !live || !support.supported, timeout: 600_000 },
	async () => {
		const { executor, guest, harness, root, ok, dispose } = liveGuest({
			harnessIdleMs: 1_000,
			vmIdleTimeoutMs: 5_000,
		});
		try {
			const h1 = await harness("t1");
			await readUntil(h1, "/run/bound/external/t1", 120_000);
			guest.promptOpened("t1");
			await ok("t1", "echo kept > /etc/agy-probe");
			const firstBoot = executor.bootCount;
			guest.promptClosed("t1");
			const deadline = Date.now() + 60_000;
			while (executor.warm && Date.now() < deadline) await Bun.sleep(200);
			expect(guest.namespacePid("t1")).toBeUndefined();
			expect(executor.warm).toBe(false);

			const h2 = await harness("t1");
			await readUntil(h2, "/run/bound/external/t1", 120_000);
			guest.promptOpened("t1");
			expect(executor.bootCount).toBe(firstBoot + 1);
			expect(await ok("t1", "cat /etc/agy-probe")).toBe("kept\n");
			expect((await root("cat /proc/sys/user/max_user_namespaces")).stdout).toBe("0\n");
			expect(await ok("t1", "grep CapEff /proc/self/status")).toBe("CapEff:\t00000000000004fb\n");
			console.info("[agy] rebooted guest kept the layer; boot", executor.bootCount);
		} finally {
			await dispose();
		}
	},
);
