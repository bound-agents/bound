/**
 * The Antigravity harness guest
 * (2026-12-29-antigravity-external-turns.md R-ET41–R-ET56, R-ET115, R-ET139).
 *
 * One Debian `UnkernelExecutor` of its own, apart from the `bms_bash` guest and
 * the jailed MCP server guests (R-ET41). Each thread's harness runs in that
 * thread's namespace (see ./namespace); memory and idle stops are kept here.
 *
 * A namespace lives while its thread has a harness or a running command. Once
 * it has neither, its holder stops and the thread's layer stays on the data
 * disk; the next harness start mounts the same layer in a new namespace. So an
 * idle guest runs no program and can stop for idleness (R-ET42, R-ET50).
 */
import type {
	UnkernelDistroSpec,
	UnkernelExecResult,
	UnkernelExecutorOptions,
	UnkernelNetworkPolicy,
	UnkernelSpawnOptions,
	UnkernelSubprocess,
} from "@bound/sandbox";
import { sameUnkernelNetworkPolicy } from "@bound/sandbox";
import { bridgeInternalRoute } from "../agy-bridge/config";
import {
	AGY_DEFAULT_GUEST_MEMORY_MIB,
	AGY_HARNESS_IDLE_MS,
	agyGuestNetworkPolicy,
} from "./constants";
import { AgyMemoryLedger, type AgyTimers, realAgyTimers } from "./memory";
import {
	AGY_HOLDER_READY,
	AGY_PERSISTENT_LAYER_ROOT,
	type AgyLayerFileMode,
	type AgyLayerPaths,
	agyAwaitGoneScript,
	agyDeleteLayerScript,
	agyHardenGuestScript,
	agyHolderArgv,
	agyJoinArgv,
	agyLayerAbsentScript,
	agyLayerPaths,
	agyListThreadLayersScript,
	agyPrepareLayerScript,
	agySweepScript,
	agyWriteLayerFileScript,
	assertAgyLayerFileMode,
	assertAgyLayerFilePath,
} from "./namespace";

/** The slice of `UnkernelExecutor` the harness guest drives. */
export interface AgyGuestExecutor {
	readonly network: UnkernelNetworkPolicy;
	readonly bootCount: number;
	readonly warm: boolean;
	setNetwork(policy: UnkernelNetworkPolicy): Promise<void>;
	exec(
		command: string,
		options?: { stdin?: string; timeoutMs?: number },
	): Promise<UnkernelExecResult>;
	spawn(
		file: string,
		args?: readonly string[],
		options?: UnkernelSpawnOptions,
	): Promise<UnkernelSubprocess>;
	syncWorkspace(): Promise<void>;
	dispose(): Promise<void>;
}

/** Executor options of the harness guest (R-ET39, R-ET42, R-ET43, R-ET51, R-ET107, R-ET134). */
export function agyGuestExecutorOptions(opts: {
	clusterFs: UnkernelExecutorOptions["clusterFs"];
	/** The host's image, the same one every guest boots (R-ET39). */
	distro: UnkernelDistroSpec;
	bmsBashNetwork: UnkernelNetworkPolicy;
	/** The bridge's loopback port, read at each boot; `null` while it has none. */
	bridgePort: () => number | null;
	/** Host path of the guest's own data disk, which keeps the thread layers (R-ET107). */
	dataDiskPath: string;
	memoryMiB?: number;
	idleTimeoutMs?: number;
}): UnkernelExecutorOptions {
	if (!opts.dataDiskPath) throw new Error("the harness guest needs a data disk path");
	return {
		clusterFs: opts.clusterFs,
		distro: opts.distro,
		network: agyGuestNetworkPolicy(opts.bmsBashNetwork),
		memoryMiB: opts.memoryMiB ?? AGY_DEFAULT_GUEST_MEMORY_MIB,
		internalRoutes: () => {
			const port = opts.bridgePort();
			return port === null ? [] : [bridgeInternalRoute(port)];
		},
		...(opts.idleTimeoutMs !== undefined && { idleTimeoutMs: opts.idleTimeoutMs }),
		dataDisk: { path: opts.dataDiskPath },
	};
}

interface Namespace {
	paths: AgyLayerPaths;
	ephemeral: boolean;
	holder: UnkernelSubprocess;
	nsPid: number;
	boot: number;
}

interface Harness {
	process: UnkernelSubprocess;
	idleTimer: unknown;
}

type StopReason = "idle" | "evicted" | "stopped";

export interface AgyHarnessGuestOptions {
	executor: AgyGuestExecutor;
	/** Default {@link AGY_PERSISTENT_LAYER_ROOT}, on the persistent data disk. */
	layerRoot?: string;
	guestMemoryMiB?: number;
	harnessIdleMs?: number;
	memoryWaitMs?: number;
	timers?: AgyTimers;
	/** How long to wait for a holder to become ready. */
	holderReadyMs?: number;
	onHarnessStopped?: (runId: string, reason: StopReason | "exited") => void;
	/**
	 * Runs once per guest boot, after the ephemeral sweep and before any holder
	 * starts (R-ET114). A failure fails the start; the next command retries it.
	 * It must not call {@link AgyHarnessGuest.ensureStarted}, which waits on this boot.
	 */
	onBoot?: () => Promise<void>;
}

export interface AgyStartHarness {
	runId: string;
	/** One-off call or run without history (R-ET108, R-ET115). */
	ephemeral: boolean;
	agentsMd: string;
	command: readonly string[];
	env?: Record<string, string>;
	/**
	 * Files Bound writes into a layer it creates before the holder starts
	 * (a one-off call's settings and custom agent, R-ET10). Only an ephemeral
	 * run takes files, and only when neither its namespace nor its layer
	 * exists yet, so no file lands in a layer a thread's commands have written.
	 */
	files?: readonly AgyLayerFile[];
	/** The turn shows it is waiting for guest memory (R-ET56). */
	onWaiting?: () => void;
	/** Stops a start that is still waiting for guest memory. */
	signal?: AbortSignal;
}

export interface AgyLayerFile {
	/** Absolute path as the namespace sees it; never under `/opt/agy`. */
	path: string;
	content: string;
	/** `base64`: `content` is base64 of the file's bytes, written decoded (R-ET63). Default `utf8`. */
	encoding?: "utf8" | "base64";
	/** Default `0444`; `0600` for a file the harness rewrites, such as a login copy. */
	mode?: AgyLayerFileMode;
}

export class AgyHarnessGuest {
	readonly ledger: AgyMemoryLedger;
	private readonly executor: AgyGuestExecutor;
	private readonly layerRoot: string;
	private readonly timers: AgyTimers;
	private readonly harnessIdleMs: number;
	private readonly holderReadyMs: number;
	private readonly namespaces = new Map<string, Namespace>();
	/** Holders being stopped; a new namespace for the run waits for them. */
	private readonly retiring = new Map<string, Promise<void>>();
	private readonly harnesses = new Map<string, Harness>();
	/** Commands running per run, also after its harness stopped (R-ET162). */
	private readonly commands = new Map<string, number>();
	private readonly stopping = new Map<string, StopReason>();
	private sweptBoot = -1;
	private booting: Promise<void> | null = null;

	constructor(private readonly options: AgyHarnessGuestOptions) {
		this.executor = options.executor;
		this.layerRoot = options.layerRoot ?? AGY_PERSISTENT_LAYER_ROOT;
		agyLayerPaths(this.layerRoot, "probe");
		this.timers = options.timers ?? realAgyTimers;
		this.harnessIdleMs = options.harnessIdleMs ?? AGY_HARNESS_IDLE_MS;
		this.holderReadyMs = options.holderReadyMs ?? 30_000;
		this.ledger = new AgyMemoryLedger({
			guestMemoryMiB: options.guestMemoryMiB ?? AGY_DEFAULT_GUEST_MEMORY_MIB,
			...(options.memoryWaitMs !== undefined && { waitMs: options.memoryWaitMs }),
			timers: this.timers,
		});
	}

	/** Apply the host's `bms_bash` policy after a reload (R-ET43). */
	async applyNetworkPolicy(bmsBash: UnkernelNetworkPolicy): Promise<void> {
		const next = agyGuestNetworkPolicy(bmsBash);
		if (sameUnkernelNetworkPolicy(this.executor.network, next)) return;
		await this.executor.setNetwork(next);
	}

	/** Synchronize `/home/user` and `/tmp` with the host now (R-ET141). */
	syncWorkspace(): Promise<void> {
		return this.executor.syncWorkspace();
	}

	/** Whether the guest may stop for idleness (R-ET50). */
	mayIdleStop(): boolean {
		return !this.ledger.busy && this.commands.size === 0;
	}

	/** The guest PID of a run's namespace init, while it has a namespace. */
	namespacePid(runId: string): number | undefined {
		return this.namespaces.get(runId)?.nsPid;
	}

	/** Where a run's layer lives on the guest's data disk. */
	layerPaths(runId: string): AgyLayerPaths {
		return agyLayerPaths(this.layerRoot, runId);
	}

	/** Run a script in the guest's root namespace, outside every thread's namespace. */
	exec(command: string, options?: { stdin?: string }): Promise<UnkernelExecResult> {
		return this.executor.exec(
			command,
			options?.stdin === undefined ? {} : { stdin: options.stdin },
		);
	}

	private async run(script: string, stdin?: string): Promise<void> {
		const result = await this.executor.exec(script, stdin === undefined ? {} : { stdin });
		if (result.exitCode !== 0) {
			throw new Error(
				`harness guest command failed (exit ${result.exitCode}): ${result.stderr.trim()}`,
			);
		}
	}

	/** The thread layers on the data disk: every layer not marked ephemeral (R-ET114). */
	async listThreadLayers(): Promise<string[]> {
		const r = await this.executor.exec(agyListThreadLayersScript(this.layerRoot));
		if (r.exitCode !== 0) throw new Error(`listing the harness layers failed (exit ${r.exitCode})`);
		const ids = r.stdout
			.split("\n")
			.map((s) => s.trim())
			.filter((s) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(s));
		return [...new Set(ids)].sort();
	}

	/**
	 * On each guest boot, before any holder starts, forbid user namespaces
	 * (R-ET45), delete the layers of one-off calls and runs without history
	 * (R-ET115), then run {@link AgyHarnessGuestOptions.onBoot} (R-ET114). A
	 * reboot also ended every namespace. Concurrent callers share one boot.
	 */
	ensureStarted(): Promise<void> {
		if (this.executor.warm && this.executor.bootCount === this.sweptBoot) return Promise.resolve();
		if (!this.booting) {
			const run = this.boot().finally(() => {
				if (this.booting === run) this.booting = null;
			});
			this.booting = run;
		}
		return this.booting;
	}

	private async boot(): Promise<void> {
		const boot = this.executor.bootCount;
		await this.run(agyHardenGuestScript());
		await this.run(agySweepScript(this.layerRoot));
		if (this.sweptBoot !== boot) {
			for (const [runId, ns] of this.namespaces) {
				if (ns.boot !== boot) this.namespaces.delete(runId);
			}
		}
		await this.options.onBoot?.();
		// A reboot during the awaits left the new boot unswept; the next start sweeps it.
		if (this.executor.bootCount === boot) this.sweptBoot = boot;
	}

	private async namespaceFor(
		runId: string,
		ephemeral: boolean,
		agentsMd: string,
		files: readonly AgyLayerFile[],
		created: { layer: boolean },
	): Promise<Namespace> {
		await this.retiring.get(runId);
		await this.ensureStarted();
		const paths = agyLayerPaths(this.layerRoot, runId);
		const existing = this.namespaces.get(runId);
		if (existing && files.length > 0) {
			throw new Error(`harness ${runId} cannot take files into an existing namespace`);
		}
		if (!existing && files.length > 0) {
			const absent = await this.executor.exec(agyLayerAbsentScript(paths));
			if (absent.exitCode !== 0) {
				throw new Error(`harness ${runId} cannot take files into an existing layer`);
			}
			created.layer = true;
		}
		await this.run(agyPrepareLayerScript(paths, ephemeral), agentsMd);
		if (existing) return existing;
		for (const file of files)
			await this.run(
				agyWriteLayerFileScript(paths, file.path, file.mode, file.encoding),
				file.content,
			);
		const argv = agyHolderArgv(paths);
		// nsenter enters the namespace's working directory; `/` exists in every namespace.
		const holder = await this.executor.spawn(argv.file, argv.args, { cwd: "/" });
		try {
			await this.awaitReady(holder);
			const nsPid = await this.namespaceInit(holder.pid);
			const ns: Namespace = { paths, ephemeral, holder, nsPid, boot: this.executor.bootCount };
			this.namespaces.set(runId, ns);
			void holder.ended.then(() => {
				if (this.namespaces.get(runId) === ns) this.namespaces.delete(runId);
			});
			return ns;
		} catch (error) {
			holder.kill("SIGKILL");
			// The layer may be deleted next; the holder must be gone first.
			await holder.ended.catch(() => {});
			throw error;
		}
	}

	private async awaitReady(holder: UnkernelSubprocess): Promise<void> {
		const reader = holder.stdout.getReader();
		const decoder = new TextDecoder();
		let text = "";
		let handle: unknown;
		const timeout = new Promise<never>((_, reject) => {
			handle = this.timers.setTimeout(
				() => reject(new Error("harness namespace did not become ready")),
				this.holderReadyMs,
			);
		});
		try {
			for (;;) {
				const chunk = await Promise.race([reader.read(), timeout]);
				if (chunk.done) throw new Error("harness namespace holder exited before it was ready");
				text += decoder.decode(chunk.value, { stream: true });
				if (text.includes(AGY_HOLDER_READY)) break;
			}
		} finally {
			this.timers.clearTimeout(handle);
			reader.releaseLock();
		}
		// Nothing reads the holder's output after this; keep its pipes from filling.
		void holder.stdout.pipeTo(new WritableStream()).catch(() => {});
		void holder.stderr.pipeTo(new WritableStream()).catch(() => {});
	}

	/** The namespace's init: the holder's only child. */
	private async namespaceInit(holderPid: number): Promise<number> {
		const result = await this.executor.exec(`cat /proc/${holderPid}/task/${holderPid}/children`);
		const pid = Number.parseInt(result.stdout.trim().split(/\s+/)[0] ?? "", 10);
		if (result.exitCode !== 0 || !Number.isInteger(pid) || pid < 2) {
			throw new Error(`harness namespace of holder ${holderPid} has no init`);
		}
		return pid;
	}

	/** Start a thread's harness in its namespace, reserving memory first (R-ET47, R-ET48, R-ET54). */
	async startHarness(request: AgyStartHarness): Promise<UnkernelSubprocess> {
		const { runId } = request;
		agyLayerPaths(this.layerRoot, runId);
		const files = request.files ?? [];
		if (files.length > 0 && !request.ephemeral) {
			throw new Error(`harness ${runId} takes files only on an ephemeral run`);
		}
		for (const file of files) {
			assertAgyLayerFilePath(file.path);
			if (file.mode !== undefined) assertAgyLayerFileMode(file.mode);
		}
		if (this.harnesses.has(runId)) throw new Error(`harness ${runId} is already running`);
		await this.ledger.reserve(runId, {
			evict: (victim) => this.stopHarness(victim, "evicted"),
			...(request.onWaiting && { onWaiting: request.onWaiting }),
			...(request.signal && { signal: request.signal }),
		});
		const created = { layer: false };
		try {
			const ns = await this.namespaceFor(
				runId,
				request.ephemeral,
				request.agentsMd,
				files,
				created,
			);
			const argv = agyJoinArgv(ns.nsPid, request.command);
			// The executor's prelude enters `cwd` in the guest's own mount namespace,
			// where the run's directory does not exist; `nsenter -w` enters it.
			const process = await this.executor.spawn(argv.file, argv.args, {
				cwd: "/",
				...(request.env && { env: request.env }),
			});
			const harness: Harness = { process, idleTimer: null };
			this.harnesses.set(runId, harness);
			this.ledger.markRunning(runId);
			this.ledger.adjust(runId, { commands: this.commands.get(runId) ?? 0 });
			this.refreshIdle(runId);
			void process.ended.then(() => this.onHarnessEnded(runId, harness));
			return process;
		} catch (error) {
			this.ledger.release(runId);
			if (created.layer) await this.discardLayer(runId);
			else void this.retireIfUnused(runId);
			throw error;
		}
	}

	/**
	 * A start that created an ephemeral layer and then failed ends its namespace
	 * and deletes the layer itself: its caller never learns a run ID to end.
	 */
	private async discardLayer(runId: string): Promise<void> {
		const ns = this.namespaces.get(runId);
		if (ns) await this.retire(runId, ns);
		await this.retiring.get(runId);
		await this.run(agyDeleteLayerScript(agyLayerPaths(this.layerRoot, runId))).catch(() => {});
	}

	private onHarnessEnded(runId: string, harness: Harness): void {
		if (this.harnesses.get(runId) !== harness) return;
		this.timers.clearTimeout(harness.idleTimer);
		this.harnesses.delete(runId);
		this.ledger.release(runId);
		const reason = this.stopping.get(runId) ?? "exited";
		this.stopping.delete(runId);
		void this.retireIfUnused(runId);
		this.options.onHarnessStopped?.(runId, reason);
	}

	promptOpened(runId: string): void {
		this.ledger.adjust(runId, { prompts: 1 });
		this.refreshIdle(runId);
	}

	promptClosed(runId: string): void {
		this.ledger.adjust(runId, { prompts: -1 });
		this.refreshIdle(runId);
	}

	commandStarted(runId: string): void {
		this.commands.set(runId, (this.commands.get(runId) ?? 0) + 1);
		this.ledger.adjust(runId, { commands: 1 });
		this.refreshIdle(runId);
	}

	commandEnded(runId: string): void {
		const left = Math.max(0, (this.commands.get(runId) ?? 0) - 1);
		if (left === 0) this.commands.delete(runId);
		else this.commands.set(runId, left);
		this.ledger.adjust(runId, { commands: -1 });
		this.refreshIdle(runId);
		void this.retireIfUnused(runId);
	}

	/**
	 * Stop the holder of a namespace with neither a harness nor a running
	 * command, keeping its layer for the thread's next harness (R-ET49, R-ET50).
	 */
	private async retireIfUnused(runId: string): Promise<void> {
		if (this.harnesses.has(runId) || (this.commands.get(runId) ?? 0) > 0) return;
		const ns = this.namespaces.get(runId);
		if (!ns) return;
		await this.retire(runId, ns);
	}

	/** Kill a namespace's holder and wait until its init is gone, so its mounts of the layer are. */
	private retire(runId: string, ns: Namespace): Promise<void> {
		if (this.namespaces.get(runId) === ns) this.namespaces.delete(runId);
		const done = (async () => {
			ns.holder.kill("SIGKILL");
			await ns.holder.ended;
			if (ns.boot === this.executor.bootCount && this.executor.warm) {
				await this.executor.exec(agyAwaitGoneScript(ns.nsPid)).catch(() => {});
			}
		})();
		const tracked = done.finally(() => {
			if (this.retiring.get(runId) === tracked) this.retiring.delete(runId);
		});
		this.retiring.set(runId, tracked);
		return tracked;
	}

	/** Run the 10-minute idle timer only while no prompt is open and no command runs (R-ET49). */
	private refreshIdle(runId: string): void {
		const harness = this.harnesses.get(runId);
		if (!harness) return;
		if (!this.ledger.isIdle(runId)) {
			if (harness.idleTimer !== null) this.timers.clearTimeout(harness.idleTimer);
			harness.idleTimer = null;
			return;
		}
		if (harness.idleTimer !== null) return;
		harness.idleTimer = this.timers.setTimeout(() => {
			harness.idleTimer = null;
			if (this.ledger.isIdle(runId)) void this.stopHarness(runId, "idle");
		}, this.harnessIdleMs);
	}

	/**
	 * Stop a harness. An eviction also stops its commands (R-ET55); commands
	 * otherwise keep running in the namespace (R-ET162, R-ET163).
	 */
	async stopHarness(runId: string, reason: StopReason = "stopped"): Promise<void> {
		const harness = this.harnesses.get(runId);
		if (reason === "evicted") await this.killCommands(runId);
		if (!harness) {
			this.ledger.release(runId);
			await this.retireIfUnused(runId);
			return;
		}
		this.stopping.set(runId, reason);
		harness.process.kill("SIGKILL");
		await harness.process.ended;
		this.onHarnessEnded(runId, harness);
		await this.retiring.get(runId);
	}

	/** Kill every process in the namespace but its init. */
	private async killCommands(runId: string): Promise<void> {
		this.commands.delete(runId);
		const ns = this.namespaces.get(runId);
		if (!ns) return;
		const argv = agyJoinArgv(ns.nsPid, ["kill", "-KILL", "-1"]);
		await this.executor.exec([argv.file, ...argv.args].join(" "));
	}

	/**
	 * End a thread's namespace: kill its holder, which ends every process in
	 * it, and delete the layer when asked (R-ET46, R-ET139). An ephemeral
	 * layer is always deleted (R-ET108).
	 */
	async endNamespace(runId: string, opts: { deleteLayer: boolean }): Promise<void> {
		const paths = agyLayerPaths(this.layerRoot, runId);
		const harness = this.harnesses.get(runId);
		if (harness) this.stopping.set(runId, "stopped");
		this.commands.delete(runId);
		const ns = this.namespaces.get(runId);
		if (ns) await this.retire(runId, ns);
		await this.retiring.get(runId);
		if (harness) {
			harness.process.kill("SIGKILL");
			await harness.process.ended;
			this.onHarnessEnded(runId, harness);
		}
		if (opts.deleteLayer || ns?.ephemeral) await this.run(agyDeleteLayerScript(paths));
	}

	/**
	 * Stop every harness and end every namespace, so no process of any run is
	 * left (R-ET60, R-ET69). Thread layers stay; ephemeral ones are deleted.
	 * One run failing does not stop the rest; the failures are thrown together.
	 */
	async stopAll(): Promise<void> {
		const runIds = new Set([...this.harnesses.keys(), ...this.namespaces.keys()]);
		const errors: unknown[] = [];
		for (const runId of runIds) {
			const ns = this.namespaces.get(runId);
			try {
				await this.endNamespace(runId, { deleteLayer: ns?.ephemeral ?? false });
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length > 0) {
			throw new AggregateError(errors, `ending ${errors.length} harness run(s) failed`);
		}
	}

	async dispose(): Promise<void> {
		for (const runId of [...this.namespaces.keys()]) {
			const ns = this.namespaces.get(runId);
			await this.endNamespace(runId, { deleteLayer: ns?.ephemeral ?? false });
		}
		await this.executor.dispose();
	}
}
