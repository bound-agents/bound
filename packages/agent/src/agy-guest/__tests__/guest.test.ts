/**
 * The Antigravity harness guest (2026-12-29-antigravity-external-turns.md
 * R-ET41–R-ET56, R-ET115, R-ET139, §4.4).
 */
import { describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	UnkernelNetworkPolicy,
	UnkernelSpawnOptions,
	UnkernelSubprocess,
	UnkernelSubprocessEnd,
} from "@bound/sandbox";
import {
	AGY_DEFAULT_GUEST_MEMORY_MIB,
	AGY_GUEST_OVERHEAD_MIB,
	AGY_HARNESS_IDLE_MS,
	AGY_HARNESS_MEMORY_MIB,
	AGY_MEMORY_WAIT_MS,
	AGY_VENDOR_HOSTS,
	agyGuestNetworkPolicy,
} from "../constants";
import { type AgyGuestExecutor, AgyHarnessGuest, agyGuestExecutorOptions } from "../guest";
import { AgyGuestMemoryError, AgyMemoryLedger, type AgyTimers } from "../memory";
import {
	AGY_HOLDER_READY,
	AGY_KEPT_CAPS,
	AGY_PERSISTENT_LAYER_ROOT,
	AGY_RUN_CONFIG_DIR,
	agyHardenGuestScript,
	agyHolderArgv,
	agyHolderScript,
	agyJoinArgv,
	agyLayerAbsentScript,
	agyLayerPaths,
	agyPrepareLayerScript,
	agySweepScript,
	agyWriteLayerFileScript,
	assertAgyLayerFilePath,
	assertAgyRunId,
} from "../namespace";

class FakeTimers implements AgyTimers {
	t = 0;
	private seq = 0;
	private readonly pending = new Map<number, { at: number; fn: () => void }>();
	now = () => this.t;
	setTimeout = (fn: () => void, ms: number) => {
		const id = ++this.seq;
		this.pending.set(id, { at: this.t + ms, fn });
		return id;
	};
	clearTimeout = (h: unknown) => {
		this.pending.delete(h as number);
	};
	get count() {
		return this.pending.size;
	}
	async advance(ms: number) {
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

class FakeProc implements UnkernelSubprocess {
	killed: string[] = [];
	private end!: (e: UnkernelSubprocessEnd) => void;
	readonly ended = new Promise<UnkernelSubprocessEnd>((r) => {
		this.end = r;
	});
	readonly stdin = new WritableStream<Uint8Array | string>();
	readonly stdout: ReadableStream<Uint8Array>;
	readonly stderr = new ReadableStream<Uint8Array>();
	constructor(
		readonly pid: number,
		readonly file: string,
		readonly args: readonly string[],
		readonly options: UnkernelSpawnOptions | undefined,
		ready: boolean,
	) {
		this.stdout = new ReadableStream({
			start(c) {
				if (ready) c.enqueue(new TextEncoder().encode(`${AGY_HOLDER_READY}\n`));
			},
		});
	}
	get alive() {
		return this.killed.length === 0 && !this.exited;
	}
	private exited = false;
	kill(signal = "SIGTERM") {
		this.killed.push(signal);
		this.exit();
	}
	exit() {
		this.exited = true;
		this.end({ kind: "signal", exitCode: null, signal: 9 });
	}
	async close() {}
}

class FakeExecutor implements AgyGuestExecutor {
	network: UnkernelNetworkPolicy = "deny";
	bootCount = 1;
	warm = false;
	execs: { command: string; stdin?: string }[] = [];
	spawns: FakeProc[] = [];
	/** exec and spawn in order. */
	log: string[] = [];
	networks: UnkernelNetworkPolicy[] = [];
	syncs = 0;
	disposed = false;
	private pid = 100;
	async setNetwork(p: UnkernelNetworkPolicy) {
		this.networks.push(p);
		this.network = p;
	}
	fail: (command: string) => boolean = () => false;
	async exec(command: string, options?: { stdin?: string }) {
		this.warm = true;
		this.execs.push({ command, ...(options?.stdin !== undefined && { stdin: options.stdin }) });
		this.log.push(`exec:${command}`);
		const m = /^cat \/proc\/(\d+)\/task/.exec(command);
		return {
			stdout: m ? `${Number(m[1]) + 1}\n` : "",
			stderr: "",
			exitCode: this.fail(command) ? 1 : 0,
			timedOut: false,
			aborted: false,
		};
	}
	async spawn(file: string, args: readonly string[] = [], options?: UnkernelSpawnOptions) {
		this.warm = true;
		this.pid += 10;
		this.log.push(`spawn:${file}`);
		const p = new FakeProc(this.pid, file, args, options, file === "unshare");
		this.spawns.push(p);
		return p;
	}
	async syncWorkspace() {
		this.syncs++;
	}
	async dispose() {
		this.disposed = true;
	}
	harnesses() {
		return this.spawns.filter((s) => s.file === "nsenter");
	}
	holders() {
		return this.spawns.filter((s) => s.file === "unshare");
	}
	liveHolders() {
		return this.holders().filter((h) => h.alive);
	}
	deletes() {
		return this.execs.filter((e) => e.command.startsWith("rm -rf"));
	}
}

function setup(opts: { guestMemoryMiB?: number } = {}) {
	const executor = new FakeExecutor();
	const timers = new FakeTimers();
	const stopped: [string, string][] = [];
	const guest = new AgyHarnessGuest({
		executor,
		timers,
		layerRoot: "/run/bound/agy-layers",
		...(opts.guestMemoryMiB !== undefined && { guestMemoryMiB: opts.guestMemoryMiB }),
		onHarnessStopped: (id, reason) => stopped.push([id, reason]),
	});
	const start = (runId: string, extra: { ephemeral?: boolean; onWaiting?: () => void } = {}) =>
		guest.startHarness({
			runId,
			ephemeral: extra.ephemeral ?? false,
			agentsMd: `# ${runId}`,
			command: ["agy", "acp"],
			...(extra.onWaiting && { onWaiting: extra.onWaiting }),
		});
	return { executor, timers, guest, stopped, start };
}

describe("declarations (R-ET43, R-ET51, R-ET53)", () => {
	it("default memory holds the guest system and four harnesses", () => {
		expect(AGY_HARNESS_MEMORY_MIB).toBe(256);
		expect(AGY_GUEST_OVERHEAD_MIB).toBe(512);
		expect(AGY_DEFAULT_GUEST_MEMORY_MIB).toBe(1536);
		expect(new AgyMemoryLedger({ guestMemoryMiB: AGY_DEFAULT_GUEST_MEMORY_MIB }).capacity).toBe(4);
	});

	it("names vendor hosts exactly, never wildcards", () => {
		expect(AGY_VENDOR_HOSTS).toEqual([
			"accounts.google.com",
			"oauth2.googleapis.com",
			"www.googleapis.com",
			"cloudcode-pa.googleapis.com",
			"daily-cloudcode-pa.googleapis.com",
			"antigravity.google",
		]);
		for (const h of AGY_VENDOR_HOSTS) expect(h).not.toContain("*");
	});

	it("adds the vendor hosts to the bms_bash policy", () => {
		expect(agyGuestNetworkPolicy("allow")).toBe("allow");
		expect(agyGuestNetworkPolicy("deny")).toEqual({ allowedHosts: [...AGY_VENDOR_HOSTS] });
		expect(agyGuestNetworkPolicy({ allowedHosts: ["a.example", "accounts.google.com"] })).toEqual({
			allowedHosts: ["a.example", ...AGY_VENDOR_HOSTS],
		});
	});
});

function baseOpts() {
	return {
		clusterFs: {} as never,
		distro: { kind: "builtin" } as never,
		bmsBashNetwork: "deny" as const,
		bridgePort: () => null,
		dataDiskPath: "/data/agy-harness.img",
	};
}

describe("agyGuestExecutorOptions (R-ET39, R-ET41–R-ET43, R-ET51, R-ET107, R-ET134)", () => {
	it("builds a dedicated guest on the host's image with the bridge route", () => {
		let port: number | null = null;
		const opts = agyGuestExecutorOptions({
			clusterFs: {} as never,
			distro: { kind: "named", name: "debian" } as never,
			bmsBashNetwork: "deny",
			bridgePort: () => port,
			dataDiskPath: "/data/agy-harness.img",
		});
		expect(opts.memoryMiB).toBe(1536);
		expect(opts.network).toEqual({ allowedHosts: [...AGY_VENDOR_HOSTS] });
		expect(opts.dataDisk).toEqual({ path: "/data/agy-harness.img" });
		expect(opts.distro).toEqual({ kind: "named", name: "debian" } as never);
		expect(opts.commandDefinitions).toBeUndefined();
		expect(opts.internalRoutes?.()).toEqual([]);
		port = 4100;
		expect(opts.internalRoutes?.()).toEqual([
			{ host: "bound", port: 80, target: { host: "127.0.0.1", port: 4100 } },
		]);
		expect(agyGuestExecutorOptions({ ...baseOpts(), memoryMiB: 2048 }).memoryMiB).toBe(2048);
	});

	it("requires a data disk: the thread layers live on it", () => {
		const { dataDiskPath: _, ...noDisk } = baseOpts();
		// @ts-expect-error dataDiskPath is required
		expect(() => agyGuestExecutorOptions(noDisk)).toThrow("data disk");
		expect(() => agyGuestExecutorOptions({ ...baseOpts(), dataDiskPath: "" })).toThrow("data disk");
	});
});

describe("namespace scripts (R-ET44–R-ET46, §4.4)", () => {
	const paths = agyLayerPaths(AGY_PERSISTENT_LAYER_ROOT, "thread-1");

	it("keeps layers on the persistent data disk by default", () => {
		expect(paths.dir).toBe("/data/agy-layers/thread-1");
		expect(paths.external).toBe("/run/bound/external/thread-1");
	});

	it("refuses run IDs and roots that are not plain path words", () => {
		for (const bad of ["", "../x", "a/b", "a b", "a'b", "$(x)", "-a", "x".repeat(129)]) {
			expect(() => assertAgyRunId(bad)).toThrow();
		}
		expect(() => agyLayerPaths("/data/../etc", "t")).toThrow();
		expect(() => agyLayerPaths("relative", "t")).toThrow();
	});

	it("the guest forbids user namespaces", () => {
		expect(agyHardenGuestScript()).toBe("echo 0 > /proc/sys/user/max_user_namespaces");
	});

	it("holder: refuses to start on a guest that permits user namespaces (R-ET45)", () => {
		const lines = agyHolderScript(paths).split("\n");
		expect(lines[0]).toBe('[ "$(cat /proc/sys/user/max_user_namespaces)" = 0 ] || exit 1');
		expect(lines.findIndex((l) => l.startsWith("mount"))).toBeGreaterThan(0);
	});

	it("holder: private mount, pid, ipc, and uts namespaces that die with the holder", () => {
		const argv = agyHolderArgv(paths);
		expect(argv.file).toBe("unshare");
		expect(argv.args.slice(0, 6)).toEqual([
			"--mount",
			"--pid",
			"--ipc",
			"--uts",
			"--fork",
			"--kill-child",
		]);
		expect(argv.args).not.toContain("--user");
	});

	it("holder: private layer over every real system directory, the rest of / read-only", () => {
		const s = agyHolderScript(paths);
		expect(s).toContain("mount -n --make-rprivate /");
		for (const d of ["/etc", "/usr", "/var", "/root", "/bin", "/sbin", "/lib", "/lib64"]) {
			expect(s).toContain(
				`[ -d '${d}' ] && [ ! -L '${d}' ] && mount -n -t overlay overlay -o 'lowerdir=${d},upperdir=${paths.upper}${d},workdir=${paths.work}${d}' '${d}'`,
			);
		}
		expect(s).toContain("mount -n -o remount,bind,ro /\n");
		expect(s).toContain("/root/.gemini");
	});

	it("holder: fresh /proc with read-only tunables, read-only /sys", () => {
		const s = agyHolderScript(paths);
		expect(s).toContain("mount -n -t proc -o nosuid,nodev,noexec proc /proc");
		for (const p of ["/proc/sys", "/proc/sysrq-trigger"]) {
			expect(s).toContain(`mount -n --bind '${p}' '${p}'\nmount -n -o remount,bind,ro '${p}'`);
		}
		expect(s).toContain("mount -n -t sysfs -o ro,nosuid,nodev,noexec sysfs /sys");
	});

	it("holder: a private /dev with character devices only", () => {
		const s = agyHolderScript(paths);
		expect(s).toContain("mount -n -t tmpfs -o nosuid,noexec,mode=0755 tmpfs /dev");
		const nodes = s.split("\n").filter((l) => l.startsWith("mknod"));
		expect(nodes.map((l) => l.split("'")[1])).toEqual([
			"/dev/null",
			"/dev/zero",
			"/dev/full",
			"/dev/random",
			"/dev/urandom",
			"/dev/tty",
		]);
		for (const l of nodes) expect(l).toMatch(/' c \d+ \d+$/);
		expect(s).toContain("devpts /dev/pts");
		expect(s).toContain("tmpfs /dev/shm");
		expect(s).toContain("ln -s /proc/self/fd /dev/fd");
		for (const [i, n] of ["stdin", "stdout", "stderr"].entries()) {
			expect(s).toContain(`ln -s /proc/self/fd/${i} /dev/${n}`);
		}
		expect(s).toContain("mount -n -o remount,bind,ro /dev");
	});

	it("holder: private /run, /home, /mnt, /media; hidden data disk; shared workspace", () => {
		const s = agyHolderScript(paths);
		expect(s).toContain(`mount -n --bind '${paths.config}' '/mnt/bound/external/thread-1'`);
		expect(s).toContain("mount -n -o remount,bind,ro '/mnt/bound/external/thread-1'");
		expect(s).toContain("mount -n -o remount,bind,ro '/mnt/bound/bin'");
		expect(s).toContain("mount -n --bind /home/user /media/user");
		expect(s).toContain("mount -n --move /mnt /run\nmount -n --move /media /home");
		expect(s).toContain("mount -n -t tmpfs -o ro,nosuid,nodev,noexec,mode=0755 tmpfs /mnt");
		expect(s).toContain("mount -n -t tmpfs -o ro,nosuid,nodev,noexec,mode=0755 tmpfs /media");
		expect(s).toContain("mount -n -t tmpfs -o ro,nosuid,nodev,noexec,mode=0700 tmpfs '/data'");
		expect(s).not.toMatch(/'\/tmp'/);
		const ready = s.indexOf(AGY_HOLDER_READY);
		expect(ready).toBeGreaterThan(s.indexOf("tmpfs '/data'"));
		expect(s.trimEnd().split("\n").at(-1)).toBe(
			"exec setpriv --no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all,+chown,+dac_override,+fowner,+fsetid,+setuid,+setgid,+kill,+net_bind_service -- sleep infinity",
		);
	});

	it("holder: binds Bound's harness configuration read-only from outside the layer (R-ET121)", () => {
		expect(paths.geminiConfig).toBe("/data/agy-layers/thread-1/gemini-config");
		const lines = agyHolderScript(paths).split("\n");
		const find = (s: string) => lines.findIndex((l) => l === s);
		const gemini = find("mkdir -p /root/.gemini && chmod 0700 /root/.gemini");
		const mk = find(`mkdir -p '${paths.geminiConfig}' /root/.gemini/config`);
		const bind = find(`mount -n --bind '${paths.geminiConfig}' /root/.gemini/config`);
		const ro = find("mount -n -o remount,bind,ro /root/.gemini/config");
		const overlays = lines.flatMap((l, i) => (l.includes("-t overlay") ? [i] : []));
		expect(gemini).toBeGreaterThan(overlays.at(-1) ?? Number.POSITIVE_INFINITY);
		expect(mk).toBe(gemini + 1);
		expect(bind).toBe(mk + 1);
		expect(ro).toBe(bind + 1);
		expect(ro).toBeLessThan(find("mount -n -o remount,bind,ro /"));
		expect(agyPrepareLayerScript(paths, false)).toContain(`'${paths.geminiConfig}'`);
	});

	it("holder: binds the configuration read-only under /run and remounts /run read-only (R-ET121)", () => {
		const lines = agyHolderScript(paths).split("\n");
		const find = (s: string) => lines.findIndex((l) => l === s);
		const bind = find(`mount -n --bind '${paths.geminiConfig}' '/mnt/bound/config'`);
		const ro = find("mount -n -o remount,bind,ro '/mnt/bound/config'");
		const move = find("mount -n --move /mnt /run");
		const runRo = find("mount -n -o remount,ro /run");
		expect(bind).toBeGreaterThan(find("mount -n -t tmpfs -o nosuid,nodev,mode=0755 tmpfs /mnt"));
		expect(ro).toBe(bind + 1);
		expect(move).toBeGreaterThan(ro);
		// /run itself read-only: not /run/bound, its tools, its configuration, nor a run's directory can be renamed.
		expect(runRo).toBeGreaterThan(move);
		expect(runRo).toBeLessThan(find(`echo ${AGY_HOLDER_READY}`));
		expect(lines.some((l) => l.includes("'/mnt/bound/config'") && l.startsWith("mkdir -p"))).toBe(
			true,
		);
		expect(AGY_RUN_CONFIG_DIR).toBe("/run/bound/config");
	});

	it("writes a file named under /run/bound/config to the same read-only bind's source (R-ET121)", () => {
		const s = agyWriteLayerFileScript(paths, "/run/bound/config/hooks/h.sh");
		expect(s).toContain(`cat > '${paths.geminiConfig}/hooks/h.sh'`);
		expect(s).not.toContain(paths.upper);
		expect(() => agyWriteLayerFileScript(paths, "/run/bound/config")).toThrow();
		expect(() => agyWriteLayerFileScript(paths, "/run/bound/bin/x")).toThrow();
		expect(() => agyWriteLayerFileScript(paths, "/run/bound/config/../x")).toThrow();
	});

	it("joiner: enters every namespace and keeps the same capabilities", () => {
		const argv = agyJoinArgv(42, ["agy", "acp"]);
		expect(argv.file).toBe("nsenter");
		expect(argv.args).toEqual([
			"-t",
			"42",
			"-m",
			"-p",
			"-i",
			"-u",
			"-r",
			"-w",
			"--",
			"setpriv",
			"--pdeathsig",
			"KILL",
			"--no-new-privs",
			"--inh-caps=-all",
			"--ambient-caps=-all",
			"--bounding-set=-all,+chown,+dac_override,+fowner,+fsetid,+setuid,+setgid,+kill,+net_bind_service",
			"--",
			"agy",
			"acp",
		]);
		expect(AGY_KEPT_CAPS).not.toContain("sys_admin");
		expect(AGY_KEPT_CAPS).not.toContain("sys_ptrace");
		expect(AGY_KEPT_CAPS).not.toContain("mknod");
		expect(() => agyJoinArgv(1, ["x"])).toThrow();
		expect(() => agyJoinArgv(42, [])).toThrow();
	});

	it("prepare writes AGENTS.md read-only and marks ephemeral layers (R-ET115)", () => {
		expect(agyPrepareLayerScript(paths, true)).toContain(`: > '${paths.dir}/ephemeral'`);
		expect(agyPrepareLayerScript(paths, false)).toContain(`rm -f '${paths.dir}/ephemeral'`);
		expect(agyPrepareLayerScript(paths, false)).toContain("chmod 0444");
		expect(agyPrepareLayerScript(paths, false)).toContain(`'${paths.upper}/lib64'`);
		expect(agySweepScript("/data/agy-layers")).toContain('[ -f "$dephemeral" ] && rm -rf -- "$d"');
	});

	it("prepare makes apt run as root in the namespace (R-ET44)", () => {
		const s = agyPrepareLayerScript(paths, false);
		expect(s).toContain(`mkdir -p '${paths.upper}/etc/apt/apt.conf.d'\n`);
		expect(s).toContain(
			`printf '%s\\n' 'APT::Sandbox::User "root";' > '${paths.upper}/etc/apt/apt.conf.d/00bound-sandbox'`,
		);
		expect(s.indexOf("00bound-sandbox")).toBeLessThan(s.indexOf("cat >"));
	});

	it("writes a Bound file into the layer where the namespace sees it, read-only", () => {
		const s = agyWriteLayerFileScript(paths, "/etc/bound-agy/settings.json");
		expect(s).toContain(
			`[ -d '${paths.upper}/etc/bound-agy' ] || mkdir '${paths.upper}/etc/bound-agy'`,
		);
		expect(s).toContain(`cat > '${paths.upper}/etc/bound-agy/settings.json'`);
		expect(s).toContain(`chmod 0444 '${paths.upper}/etc/bound-agy/settings.json'`);
	});

	it("writes a harness configuration file to the read-only bind's source, not the overlay (R-ET121)", () => {
		const s = agyWriteLayerFileScript(paths, "/root/.gemini/config/agents/oneoff.md");
		expect(s).toContain(
			`[ -d '${paths.geminiConfig}/agents' ] || mkdir '${paths.geminiConfig}/agents'`,
		);
		expect(s).toContain(`cat > '${paths.geminiConfig}/agents/oneoff.md'`);
		expect(s).toContain(`chmod 0444 '${paths.geminiConfig}/agents/oneoff.md'`);
		expect(s).not.toContain(`${paths.upper}/root/.gemini/config`);
		expect(() => agyWriteLayerFileScript(paths, "/root/.gemini/config")).toThrow();
		expect(() => agyWriteLayerFileScript(paths, "/root/.gemini")).toThrow();
	});

	it("writes a Bound file with the mode asked for, refusing symbolic links on its path", () => {
		const s = agyWriteLayerFileScript(paths, "/root/.gemini/a.json", "0600");
		expect(s).toContain(`chmod 0600 '${paths.upper}/root/.gemini/a.json'`);
		for (const c of ["", "/root", "/root/.gemini", "/root/.gemini/a.json"]) {
			expect(s).toContain(`[ ! -L '${paths.upper}${c}' ]`);
		}
		expect(() => agyWriteLayerFileScript(paths, "/root/x", "0777" as never)).toThrow();
	});

	it("decodes a base64 file instead of copying stdin", () => {
		const s = agyWriteLayerFileScript(paths, "/root/.gemini/t", "0600", "base64");
		expect(s).toContain(`base64 -d > '${paths.upper}/root/.gemini/t'`);
		expect(s).not.toContain("cat >");
		expect(() =>
			agyWriteLayerFileScript(paths, "/root/.gemini/t", "0600", "hex" as never),
		).toThrow();
	});

	it("holder: binds the guest's own /opt/agy read-only over the thread's layer (R-ET22, R-ET26)", () => {
		const lines = agyHolderScript(paths).split("\n");
		const find = (s: string) => lines.findIndex((l) => l.includes(s));
		const overlays = lines.flatMap((l, i) => (l.includes("-t overlay") ? [i] : []));
		const stage = find("mount -n --bind '/opt/agy' '/mnt/agy'");
		const bind = find("mount -n --bind '/mnt/agy' '/opt/agy'");
		expect(lines[stage]).toBe(
			"if [ -d '/opt/agy' ] && [ ! -L '/opt/agy' ]; then agy=1; mount -n -t tmpfs -o mode=0700 tmpfs /mnt; mkdir /mnt/agy; mount -n --bind '/opt/agy' '/mnt/agy'; fi",
		);
		expect(lines[stage - 1]).toBe("agy=0");
		expect(stage).toBeLessThan(overlays[0] ?? -1);
		expect(bind).toBeGreaterThan(overlays.at(-1) ?? Number.POSITIVE_INFINITY);
		expect(lines[bind]).toBe(
			`if [ "$agy" = 1 ]; then [ ! -L '/opt/agy' ] || exit 1; mkdir -p '/opt/agy'; mount -n --bind '/mnt/agy' '/opt/agy'; mount -n -o remount,bind,ro '/opt/agy'; umount -n /mnt/agy; umount -n /mnt; fi`,
		);
		expect(find("mount -n -o remount,bind,ro /")).toBeGreaterThan(bind);
		expect(find("mount -n -t tmpfs -o nosuid,nodev,mode=0755 tmpfs /mnt")).toBeGreaterThan(bind);
	});

	it("refuses file paths outside the real layered directories, in /opt/agy, or that are not plain words", () => {
		for (const bad of [
			"root/x",
			"/root",
			"/root/../etc/x",
			"/root/./x",
			"/home/user/x",
			"/bin/x",
			"/root/a'b",
			"/root/a b",
			"/root//x",
			"/opt/agy",
			"/opt/agy/antigravity",
			"/opt/agy/lib/x",
		]) {
			expect(() => agyWriteLayerFileScript(paths, bad)).toThrow();
		}
		expect(() => assertAgyLayerFilePath("/opt/other/x")).not.toThrow();
	});
});

describe.skipIf(process.platform === "win32")("layer files on disk", () => {
	function layer() {
		const root = mkdtempSync(join(tmpdir(), "agy-layer-"));
		const p = agyLayerPaths(root, "o1");
		mkdirSync(`${p.upper}/root`, { recursive: true });
		return { root, p };
	}
	const sh = (script: string, stdin: string) =>
		Bun.spawnSync(["sh", "-c", script], { stdin: Buffer.from(stdin), stderr: "pipe" });

	it("writes the file with its mode, 0444 by default", () => {
		const { root, p } = layer();
		try {
			expect(sh(agyWriteLayerFileScript(p, "/root/.gemini/a.json", "0600"), "{}").exitCode).toBe(0);
			expect(readFileSync(`${p.upper}/root/.gemini/a.json`, "utf8")).toBe("{}");
			expect(statSync(`${p.upper}/root/.gemini/a.json`).mode & 0o777).toBe(0o600);
			expect(sh(agyWriteLayerFileScript(p, "/etc/x.json"), "y").exitCode).toBe(0);
			expect(statSync(`${p.upper}/etc/x.json`).mode & 0o777).toBe(0o444);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("refuses a symbolic link planted on the path", () => {
		const { root, p } = layer();
		const outside = join(root, "outside");
		mkdirSync(outside);
		symlinkSync(outside, `${p.upper}/root/.gemini`);
		try {
			const r = sh(agyWriteLayerFileScript(p, "/root/.gemini/a.json"), "secret");
			expect(r.exitCode).not.toBe(0);
			expect(existsSync(join(outside, "a.json"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("writes a base64 file decoded, byte for byte", () => {
		const { root, p } = layer();
		const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x41]);
		try {
			const script = agyWriteLayerFileScript(p, "/root/.gemini/t", "0600", "base64");
			expect(sh(script, bytes.toString("base64")).exitCode).toBe(0);
			expect(readFileSync(`${p.upper}/root/.gemini/t`).equals(bytes)).toBe(true);
			expect(statSync(`${p.upper}/root/.gemini/t`).mode & 0o777).toBe(0o600);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("AgyHarnessGuest lifecycle", () => {
	it("forbids user namespaces and sweeps ephemeral layers once per boot, before any holder (R-ET45, R-ET115)", async () => {
		const { executor, guest, start } = setup();
		await guest.ensureStarted();
		await guest.ensureStarted();
		const count = (s: string) => executor.execs.filter((e) => e.command.includes(s)).length;
		expect(count('ephemeral" ]')).toBe(1);
		expect(count("max_user_namespaces")).toBe(1);
		executor.bootCount = 2;
		await start("t1");
		expect(count('ephemeral" ]')).toBe(2);
		expect(count("max_user_namespaces")).toBe(2);
		const harden = executor.log.lastIndexOf(`exec:${agyHardenGuestScript()}`);
		expect(harden).toBeGreaterThanOrEqual(0);
		expect(harden).toBeLessThan(executor.log.indexOf("spawn:unshare"));
		executor.warm = false;
		await guest.ensureStarted();
		expect(count('ephemeral" ]')).toBe(3);
		expect(count("max_user_namespaces")).toBe(3);
	});

	it("runs onBoot once per boot, after the ephemeral sweep and before any holder (R-ET114)", async () => {
		const executor = new FakeExecutor();
		const boots: string[] = [];
		const guest = new AgyHarnessGuest({
			executor,
			timers: new FakeTimers(),
			layerRoot: "/run/bound/agy-layers",
			onBoot: async () => {
				boots.push(executor.log.at(-1) ?? "");
				executor.log.push("onBoot");
			},
		});
		await Promise.all([guest.ensureStarted(), guest.ensureStarted()]);
		expect(boots).toEqual([`exec:${agySweepScript("/run/bound/agy-layers")}`]);
		await guest.startHarness({ runId: "t1", ephemeral: false, agentsMd: "", command: ["agy"] });
		expect(boots).toHaveLength(1);
		expect(executor.log.indexOf("onBoot")).toBeLessThan(executor.log.indexOf("spawn:unshare"));
		executor.bootCount = 2;
		await guest.ensureStarted();
		expect(boots).toHaveLength(2);
	});

	it("fails the start when onBoot fails, and retries it at the next command", async () => {
		const executor = new FakeExecutor();
		let calls = 0;
		const guest = new AgyHarnessGuest({
			executor,
			timers: new FakeTimers(),
			layerRoot: "/run/bound/agy-layers",
			onBoot: async () => {
				calls++;
				if (calls === 1) throw new Error("sweep failed");
			},
		});
		await expect(
			guest.startHarness({ runId: "t1", ephemeral: false, agentsMd: "", command: ["agy"] }),
		).rejects.toThrow("sweep failed");
		expect(executor.holders()).toHaveLength(0);
		await guest.ensureStarted();
		expect(calls).toBe(2);
		await guest.ensureStarted();
		expect(calls).toBe(2);
	});

	it("lists thread layers from the guest, dropping names that are not run IDs", async () => {
		const { executor, guest } = setup();
		executor.exec = async (command: string) => ({
			stdout: command.includes("basename") ? "t-2\nt-1\nbad name\nt-1\n" : "",
			stderr: "",
			exitCode: 0,
			timedOut: false,
			aborted: false,
		});
		expect(await guest.listThreadLayers()).toEqual(["t-1", "t-2"]);
	});

	it("starts a harness in the thread's namespace with AGENTS.md from the request (R-ET44, R-ET47)", async () => {
		const { executor, start } = setup();
		await start("t1");
		const [holder] = executor.holders();
		const [harness] = executor.harnesses();
		expect(harness?.args.slice(0, 2)).toEqual(["-t", String((holder?.pid ?? 0) + 1)]);
		expect(harness?.args).toContain("--no-new-privs");
		expect(executor.execs.find((e) => e.stdin !== undefined)?.stdin).toBe("# t1");
	});

	it("spawns holder and harness from /, never the run's directory (the guest's own namespace has none)", async () => {
		const { executor, guest } = setup();
		await guest.startHarness({
			runId: "t1",
			ephemeral: false,
			agentsMd: "# t1",
			command: ["agy", "acp"],
			env: { A: "1" },
		});
		for (const s of executor.spawns) expect(s.options?.cwd).toBe("/");
		expect(executor.harnesses()[0]?.options?.env).toEqual({ A: "1" });
	});

	it("writes the request's files into a new layer before its holder starts", async () => {
		const { executor, guest } = setup();
		await guest.startHarness({
			runId: "o1",
			ephemeral: true,
			agentsMd: "",
			command: ["agy"],
			files: [{ path: "/root/.gemini/a.json", content: "{}" }],
		});
		const write = executor.log.findIndex((l) => l.includes("upper/root/.gemini/a.json"));
		expect(write).toBeGreaterThanOrEqual(0);
		expect(write).toBeLessThan(executor.log.indexOf("spawn:unshare"));
		expect(executor.execs.find((e) => e.command.includes("a.json"))?.stdin).toBe("{}");
	});

	it("refuses files on a run that is not ephemeral, and bad paths, before reserving memory", async () => {
		const { executor, guest } = setup();
		const files = [{ path: "/root/x", content: "" }];
		await expect(
			guest.startHarness({ runId: "t1", ephemeral: false, agentsMd: "", command: ["agy"], files }),
		).rejects.toThrow(/ephemeral/);
		for (const path of ["/home/user/x", "/opt/agy/antigravity"]) {
			await expect(
				guest.startHarness({
					runId: "o2",
					ephemeral: true,
					agentsMd: "",
					command: ["agy"],
					files: [{ path, content: "" }],
				}),
			).rejects.toThrow();
		}
		expect(executor.execs).toEqual([]);
		expect(guest.ledger.has("t1")).toBe(false);
		expect(guest.ledger.has("o2")).toBe(false);
	});

	it("refuses files for a namespace or a layer that already exists", async () => {
		const { executor, guest, start } = setup();
		await start("o1", { ephemeral: true });
		guest.commandStarted("o1");
		await guest.stopHarness("o1");
		const files = [{ path: "/root/x", content: "" }];
		await expect(
			guest.startHarness({ runId: "o1", ephemeral: true, agentsMd: "", command: ["agy"], files }),
		).rejects.toThrow(/existing namespace/);
		const absent = agyLayerAbsentScript(agyLayerPaths("/run/bound/agy-layers", "o3"));
		executor.fail = (c) => c === absent;
		await expect(
			guest.startHarness({ runId: "o3", ephemeral: true, agentsMd: "", command: ["agy"], files }),
		).rejects.toThrow(/existing layer/);
		expect(executor.execs.some((e) => e.command.includes("o3/upper"))).toBe(false);
		expect(executor.deletes().some((e) => e.command.includes("o3"))).toBe(false);
		expect(executor.holders()).toHaveLength(1);
		expect(guest.ledger.has("o3")).toBe(false);
	});

	it("checks a new layer is absent right before preparing it", async () => {
		const { executor, guest } = setup();
		await guest.startHarness({
			runId: "o4",
			ephemeral: true,
			agentsMd: "",
			command: ["agy"],
			files: [{ path: "/root/x", content: "" }],
		});
		const absent = agyLayerAbsentScript(agyLayerPaths("/run/bound/agy-layers", "o4"));
		const at = executor.execs.findIndex((e) => e.command === absent);
		expect(at).toBeGreaterThanOrEqual(0);
		expect(executor.execs[at + 1]?.command).toContain("o4/upper");
		expect(executor.execs[at + 1]?.command).toContain("mkdir -p");
	});

	it("an ephemeral start that fails after creating its layer deletes the layer", async () => {
		const { executor, guest } = setup();
		executor.fail = (c) => c.startsWith("cat /proc/");
		await expect(
			guest.startHarness({
				runId: "o5",
				ephemeral: true,
				agentsMd: "",
				command: ["agy"],
				files: [{ path: "/root/x", content: "" }],
			}),
		).rejects.toThrow(/no init/);
		expect(executor.holders()[0]?.killed).toEqual(["SIGKILL"]);
		expect(executor.deletes().map((e) => e.command)).toEqual([
			"rm -rf -- '/run/bound/agy-layers/o5'",
		]);
		expect(guest.ledger.has("o5")).toBe(false);
	});

	it("gives each thread its own namespace; a replaced harness joins it while a command runs (R-ET48, R-ET163)", async () => {
		const { executor, guest, start } = setup();
		await start("t1");
		await start("t2");
		expect(executor.holders()).toHaveLength(2);
		guest.commandStarted("t1");
		await guest.stopHarness("t1");
		await start("t1");
		expect(executor.holders()).toHaveLength(2);
		expect(executor.harnesses()).toHaveLength(3);
		expect(executor.harnesses()[2]?.args[1]).toBe(executor.harnesses()[0]?.args[1]);
		await expect(start("t1")).rejects.toThrow("already running");
	});

	it("teardown kills the holder and deletes the layer on request (R-ET46, R-ET139)", async () => {
		const { executor, guest, start } = setup();
		await start("t1");
		await guest.endNamespace("t1", { deleteLayer: true });
		expect(executor.holders()[0]?.killed).toEqual(["SIGKILL"]);
		expect(executor.harnesses()[0]?.killed).toEqual(["SIGKILL"]);
		expect(executor.execs.at(-1)?.command).toBe("rm -rf -- '/run/bound/agy-layers/t1'");
		expect(guest.ledger.reserved).toBe(0);
		await start("t1");
		expect(executor.holders()).toHaveLength(2);
	});

	it("keeps a thread layer when the namespace ends without deletion, but never an ephemeral one", async () => {
		const { executor, guest, start } = setup();
		await start("t1");
		await guest.endNamespace("t1", { deleteLayer: false });
		expect(executor.deletes()).toEqual([]);
		await start("one-off", { ephemeral: true });
		await guest.endNamespace("one-off", { deleteLayer: false });
		expect(executor.execs.at(-1)?.command).toBe("rm -rf -- '/run/bound/agy-layers/one-off'");
	});

	it("stopAll ends every run past a failure and throws the failures together (R-ET69)", async () => {
		const { executor, guest, start } = setup();
		for (const id of ["r1", "r2", "r3"]) await start(id, { ephemeral: true });
		executor.fail = (c) => c === "rm -rf -- '/run/bound/agy-layers/r2'";
		const err: unknown = await guest.stopAll().then(
			() => null,
			(e: unknown) => e,
		);
		expect(err).toBeInstanceOf(AggregateError);
		expect((err as AggregateError).errors).toHaveLength(1);
		expect(executor.liveHolders()).toEqual([]);
		expect(executor.deletes().map((d) => d.command)).toContain(
			"rm -rf -- '/run/bound/agy-layers/r3'",
		);
	});

	it("applies the bms_bash policy plus vendor hosts on reload, once (R-ET43)", async () => {
		const { executor, guest } = setup();
		await guest.applyNetworkPolicy("deny");
		await guest.applyNetworkPolicy("deny");
		await guest.applyNetworkPolicy("allow");
		expect(executor.networks).toEqual([{ allowedHosts: [...AGY_VENDOR_HOSTS] }, "allow"]);
		await guest.syncWorkspace();
		expect(executor.syncs).toBe(1);
	});
});

describe("idle stop (R-ET49, R-ET50)", () => {
	it("stops a harness after 10 idle minutes", async () => {
		const { timers, guest, stopped, start } = setup();
		await start("t1");
		await timers.advance(AGY_HARNESS_IDLE_MS - 1);
		expect(stopped).toEqual([]);
		await timers.advance(1);
		expect(stopped).toEqual([["t1", "idle"]]);
		expect(guest.ledger.reserved).toBe(0);
	});

	it("does not run the timer while a prompt is open or a command runs, and restarts it after", async () => {
		const { timers, guest, stopped, start } = setup();
		await start("t1");
		guest.promptOpened("t1");
		expect(guest.mayIdleStop()).toBe(false);
		await timers.advance(AGY_HARNESS_IDLE_MS * 3);
		guest.commandStarted("t1");
		guest.promptClosed("t1");
		await timers.advance(AGY_HARNESS_IDLE_MS * 3);
		expect(stopped).toEqual([]);
		expect(guest.mayIdleStop()).toBe(false);
		guest.commandEnded("t1");
		expect(guest.mayIdleStop()).toBe(true);
		await timers.advance(AGY_HARNESS_IDLE_MS - 1);
		expect(stopped).toEqual([]);
		await timers.advance(1);
		expect(stopped).toEqual([["t1", "idle"]]);
	});

	it("an idled-out harness with no command stops its holder and keeps the layer; the next start mounts it again (R-ET42, R-ET50)", async () => {
		const { executor, timers, guest, start } = setup();
		await start("t1");
		const [first] = executor.holders();
		await timers.advance(AGY_HARNESS_IDLE_MS);
		expect(first?.killed).toEqual(["SIGKILL"]);
		expect(executor.liveHolders()).toEqual([]);
		expect(guest.namespacePid("t1")).toBeUndefined();
		expect(executor.execs.some((e) => e.command.includes(`/proc/${(first?.pid ?? 0) + 1} `))).toBe(
			true,
		);
		expect(executor.deletes()).toEqual([]);
		await start("t1");
		const holders = executor.holders();
		expect(holders).toHaveLength(2);
		expect(holders[1]?.args).toEqual(holders[0]?.args ?? []);
		expect(holders[1]?.alive).toBe(true);
	});

	it("keeps the holder while a command runs after its harness stopped, and stops it when the command ends (R-ET162)", async () => {
		const { executor, guest, start } = setup();
		await start("t1");
		guest.commandStarted("t1");
		await guest.stopHarness("t1");
		expect(executor.liveHolders()).toHaveLength(1);
		expect(guest.mayIdleStop()).toBe(false);
		guest.commandEnded("t1");
		await flush();
		expect(executor.liveHolders()).toEqual([]);
		expect(guest.mayIdleStop()).toBe(true);
		expect(executor.deletes()).toEqual([]);
	});
});

describe("guest memory (R-ET52–R-ET56)", () => {
	it("memory is the only limit on harnesses", async () => {
		const { guest, start } = setup({ guestMemoryMiB: 512 + 6 * 256 });
		for (let i = 0; i < 6; i++) {
			await start(`t${i}`);
			guest.promptOpened(`t${i}`);
		}
		expect(guest.ledger.reserved).toBe(6);
	});

	it("counts open prompts exactly, not running commands (R-ET162, R-ET164)", async () => {
		const { guest, start } = setup();
		await start("t1");
		await start("t2");
		guest.commandStarted("t1");
		expect(guest.ledger.busy).toBe(true);
		expect(guest.ledger.openPrompts).toBe(0);
		guest.promptOpened("t2");
		expect(guest.ledger.openPrompts).toBe(1);
		guest.promptOpened("t1");
		expect(guest.ledger.openPrompts).toBe(2);
		guest.promptClosed("t2");
		guest.promptClosed("t1");
		expect(guest.ledger.openPrompts).toBe(0);
		expect(guest.ledger.busy).toBe(true);
	});

	it("counts starts in progress (R-ET54)", async () => {
		const timers = new FakeTimers();
		const ledger = new AgyMemoryLedger({ guestMemoryMiB: 512 + 256, timers });
		await ledger.reserve("a", { evict: async () => {} });
		let waited = false;
		const second = ledger.reserve("b", { evict: async () => {}, onWaiting: () => (waited = true) });
		await flush();
		expect(waited).toBe(true);
		ledger.release("a");
		await second;
		expect(ledger.has("b")).toBe(true);
	});

	it("a start waiting for memory stops waiting when its signal aborts", async () => {
		const timers = new FakeTimers();
		const ledger = new AgyMemoryLedger({ guestMemoryMiB: 512 + 256, timers });
		await ledger.reserve("a", { evict: async () => {} });
		const ac = new AbortController();
		const second = ledger.reserve("b", { evict: async () => {}, signal: ac.signal });
		await flush();
		ac.abort();
		await expect(second).rejects.toThrow();
		expect(ledger.has("b")).toBe(false);
		expect(timers.count).toBe(0);
	});

	it("a harness start passes its signal to the memory wait", async () => {
		const { guest, start } = setup({ guestMemoryMiB: 512 + 256 });
		await start("t1");
		guest.promptOpened("t1");
		const ac = new AbortController();
		let outcome = "pending";
		void guest
			.startHarness({
				runId: "t2",
				ephemeral: false,
				agentsMd: "",
				command: ["agy"],
				signal: ac.signal,
			})
			.then(
				() => (outcome = "started"),
				() => (outcome = "rejected"),
			);
		await flush();
		expect(outcome).toBe("pending");
		ac.abort();
		await flush();
		expect(outcome).toBe("rejected");
		expect(guest.ledger.has("t2")).toBe(false);
	});

	it("the start that evicted takes the freed memory, not a start already waiting (R-ET55)", async () => {
		const timers = new FakeTimers();
		const ledger = new AgyMemoryLedger({ guestMemoryMiB: 512 + 256, timers });
		await ledger.reserve("a", { evict: async () => {} });
		ledger.markRunning("a");
		let open!: () => void;
		const gate = new Promise<void>((r) => (open = r));
		let bDone = false;
		void ledger
			.reserve("b", {
				// As the guest does: the stopped harness releases its memory before the eviction returns.
				evict: async (victim) => {
					await gate;
					ledger.release(victim);
				},
			})
			.then(() => (bDone = true));
		await flush();
		let cWaiting = false;
		let cDone = false;
		void ledger.reserve("c", { evict: async () => {}, onWaiting: () => (cWaiting = true) }).then(
			() => (cDone = true),
			() => (cDone = true),
		);
		await flush();
		expect(cWaiting).toBe(true);
		open();
		await flush();
		expect(bDone).toBe(true);
		expect(ledger.has("b")).toBe(true);
		expect(ledger.has("c")).toBe(false);
		expect(cDone).toBe(false);
		expect(ledger.reserved).toBe(1);
	});

	it("evicts idle harnesses longest idle first and those with commands last, killing their commands (R-ET55)", async () => {
		const { executor, timers, guest, stopped, start } = setup({ guestMemoryMiB: 512 + 3 * 256 });
		await start("busy-cmd");
		guest.commandStarted("busy-cmd");
		await timers.advance(1000);
		await start("old");
		await timers.advance(1000);
		await start("new");
		await start("n1");
		guest.promptOpened("n1");
		await start("n2");
		guest.promptOpened("n2");
		expect(stopped.map((s) => s[0])).toEqual(["old", "new"]);
		await start("n3");
		expect(stopped.map((s) => s[0])).toEqual(["old", "new", "busy-cmd"]);
		expect(stopped.every((s) => s[1] === "evicted")).toBe(true);
		const kills = executor.execs.filter((e) => e.command.endsWith("kill -KILL -1"));
		expect(kills).toHaveLength(3);
	});

	it("never evicts a harness with an open prompt; waits, shows it, then fails with guest_memory at 60 s (R-ET56)", async () => {
		const { timers, guest, stopped, start } = setup({ guestMemoryMiB: 512 + 256 });
		await start("t1");
		guest.promptOpened("t1");
		let waiting = 0;
		let settled: unknown = "pending";
		void start("t2", { onWaiting: () => waiting++ }).then(
			() => (settled = "started"),
			(e) => (settled = e),
		);
		await flush();
		expect(waiting).toBe(1);
		await timers.advance(AGY_MEMORY_WAIT_MS - 1);
		expect(settled).toBe("pending");
		expect(stopped).toEqual([]);
		await timers.advance(1);
		expect(settled).toBeInstanceOf(AgyGuestMemoryError);
		const error = settled as AgyGuestMemoryError;
		expect(error.reason).toBe("guest_memory");
		expect(error.backoff).toBe(false);
		expect(guest.ledger.has("t2")).toBe(false);
		expect(waiting).toBe(1);
	});

	it("a waiting start proceeds when a harness stops", async () => {
		const { timers, guest, start, executor } = setup({ guestMemoryMiB: 512 + 256 });
		await start("t1");
		guest.promptOpened("t1");
		const second = start("t2");
		await timers.advance(5000);
		executor.harnesses()[0]?.exit();
		await second;
		expect(guest.ledger.has("t2")).toBe(true);
	});

	it("a waiting start evicts at once when the last open prompt closes", async () => {
		const { timers, guest, start, stopped } = setup({ guestMemoryMiB: 512 + 256 });
		await start("t1");
		guest.promptOpened("t1");
		let started = false;
		void start("t2").then(() => (started = true));
		await timers.advance(5000);
		expect(started).toBe(false);
		guest.promptClosed("t1");
		for (let i = 0; i < 10 && !started; i++) await Bun.sleep(0);
		expect(started).toBe(true);
		expect(stopped).toEqual([["t1", "evicted"]]);
		expect(timers.t).toBe(5000);
	});

	it("a waiting start evicts at once when a starting harness becomes running", async () => {
		const timers = new FakeTimers();
		const ledger = new AgyMemoryLedger({ guestMemoryMiB: 512 + 256, timers });
		await ledger.reserve("a", { evict: async () => {} });
		const evicted: string[] = [];
		let done = false;
		void ledger
			.reserve("b", { evict: async (v) => void evicted.push(v) })
			.then(() => (done = true));
		await flush();
		expect(done).toBe(false);
		ledger.markRunning("a");
		await flush();
		expect(evicted).toEqual(["a"]);
		expect(done).toBe(true);
		expect(timers.t).toBe(0);
	});

	it("an evicted harness keeps its memory until it has stopped", async () => {
		const timers = new FakeTimers();
		const ledger = new AgyMemoryLedger({ guestMemoryMiB: 512 + 256, timers });
		await ledger.reserve("a", { evict: async () => {} });
		ledger.markRunning("a");
		let finish!: () => void;
		const stopped = new Promise<void>((r) => (finish = r));
		const b = ledger.reserve("b", { evict: () => stopped });
		await flush();
		expect(ledger.has("a")).toBe(true);
		expect(ledger.has("b")).toBe(false);
		expect(ledger.reserved).toBe(1);
		expect(ledger.isIdle("a")).toBe(false);
		let cDone = false;
		void ledger.reserve("c", { evict: async () => {} }).then(
			() => (cDone = true),
			() => (cDone = true),
		);
		await flush();
		expect(cDone).toBe(false);
		finish();
		await b;
		expect(ledger.has("a")).toBe(false);
		expect(ledger.has("b")).toBe(true);
		expect(ledger.reserved).toBe(1);
	});

	it("a failed eviction restores the harness's holding", async () => {
		const timers = new FakeTimers();
		const ledger = new AgyMemoryLedger({ guestMemoryMiB: 512 + 256, timers });
		await ledger.reserve("a", { evict: async () => {} });
		ledger.markRunning("a");
		await expect(
			ledger.reserve("b", {
				evict: async () => {
					throw new Error("stop failed");
				},
			}),
		).rejects.toThrow("stop failed");
		expect(ledger.has("a")).toBe(true);
		expect(ledger.isIdle("a")).toBe(true);
		expect(ledger.reserved).toBe(1);
		expect(ledger.has("b")).toBe(false);
	});

	it("releases the reservation when the start fails", async () => {
		const { executor, guest, start } = setup();
		executor.spawn = async () => {
			throw new Error("boot failed");
		};
		await expect(start("t1")).rejects.toThrow("boot failed");
		expect(guest.ledger.reserved).toBe(0);
	});
});
