/**
 * The external turn's harness: `agy acp` in the thread's namespace, driven
 * over ACP (2026-12-29-antigravity-external-turns.md R-ET111, R-ET116 to
 * R-ET118, R-ET147, R-ET161, R-ET164).
 *
 * {@link startAgyTurnHarness} starts `agy acp --settings <Bound's settings>`
 * through the harness guest, whose working directory is the run's
 * `/run/bound/external/<run_id>`, connects an {@link AgyAcpClient} over its
 * stdin and stdout, and initializes it. Permission requests are answered by
 * the same decision as the written rules and the hook (the configuration's
 * `policy`). A start that fails once the process exists closes the client,
 * kills the process, and waits (bounded) for it to end before rejecting, so a
 * rejected start leaves nothing running.
 *
 * The result is the runner's {@link AgyTurnHarness}, plus `openSession`,
 * which resumes a saved session or opens a new one in the run's directory and
 * then sets the model and thinking level with confirmation (R-ET111). Its
 * `processes` end the thread's namespace, which kills every process the turn
 * started, and confirm that the namespace's init is gone (R-ET161, R-ET164).
 */
import {
	AgyAcpClient,
	type AgyAppliedSettings,
	type AgyModel,
	agyArgv,
	agyCommandEnv,
} from "@bound/llm";
import type { UnkernelSubprocess } from "@bound/sandbox";
import type { AgyHarnessGuest } from "../agy-guest/guest";
import { type AgyTimers, realAgyTimers } from "../agy-guest/memory";
import type { AgyTurnProcesses } from "./cancel";
import type { AgyHarnessConfig } from "./config";
import type { AgyTurnHarness } from "./runner";

/** How long `initialize` may take before the start fails. */
const AGY_INITIALIZE_TIMEOUT_MS = 60_000;

/** How long a kill waits for the process to end before giving up on it. */
const AGY_KILL_WAIT_MS = 5_000;

/** The slice of the harness guest the turn's harness drives. */
export type AgyTurnHarnessGuest = Pick<
	AgyHarnessGuest,
	| "startHarness"
	| "layerPaths"
	| "namespacePid"
	| "exec"
	| "endNamespace"
	| "promptOpened"
	| "promptClosed"
>;

export interface AgyTurnHarnessOptions {
	guest: AgyTurnHarnessGuest;
	runId: string;
	/** The thread's `AGENTS.md`, written into its layer at the start. */
	agentsMd: string;
	timers?: AgyTimers;
	initializeTimeoutMs?: number;
	/** How long a kill waits for the process to end; defaults to 5s. */
	killWaitMs?: number;
	/** The run's layer is discarded when its harness ends (R-ET27, R-ET115); defaults to false. */
	ephemeral?: boolean;
	/** The turn shows it is waiting for guest memory (R-ET56). */
	onWaiting?: () => void;
	signal?: AbortSignal;
}

interface AgyTurnSessionRequest {
	/** The thread's saved session, resumed when present. */
	resumeSessionId: string | null;
	model: string;
	thinkingLevel: string;
}

interface AgyTurnOpenedSession {
	sessionId: string;
	/** What the harness set; `thoughtLevel` null when the model offers none. */
	applied: AgyAppliedSettings;
	/** The models a new session advertised (R-ET27); empty for a resumed one. */
	models: AgyModel[];
}

export interface AgyAcpTurnHarness extends AgyTurnHarness {
	/** The run's directory, the working directory of every session. */
	readonly cwd: string;
	openSession(request: AgyTurnSessionRequest): Promise<AgyTurnOpenedSession>;
}

/** The runner's `startHarness` for one run. */
export function createAgyTurnHarness(
	options: AgyTurnHarnessOptions,
): (config: AgyHarnessConfig) => Promise<AgyAcpTurnHarness> {
	return (config) => startAgyTurnHarness(options, config);
}

/**
 * Kills the process once and waits until it has ended or `ms` has passed, so a
 * hung guest whose `ended` never settles cannot hang the caller.
 */
function processKiller(
	process: UnkernelSubprocess,
	timers: AgyTimers,
	ms: number,
): () => Promise<void> {
	let killed: Promise<void> | null = null;
	return () => {
		killed ??= (async () => {
			process.kill("SIGKILL");
			await withTimeout(process.ended, timers, ms, "the harness did not end in time").catch(
				() => {},
			);
		})();
		return killed;
	};
}

function withTimeout<T>(
	work: Promise<T>,
	timers: AgyTimers,
	ms: number,
	message: string,
): Promise<T> {
	let handle: unknown = null;
	const timeout = new Promise<never>((_, reject) => {
		handle = timers.setTimeout(() => reject(new Error(message)), ms);
	});
	return Promise.race([work, timeout]).finally(() => timers.clearTimeout(handle));
}

/** Starts and initializes the harness; on a rejection nothing it started is running. */
export async function startAgyTurnHarness(
	options: AgyTurnHarnessOptions,
	config: AgyHarnessConfig,
): Promise<AgyAcpTurnHarness> {
	const { guest, runId } = options;
	const timers = options.timers ?? realAgyTimers;
	const cwd = guest.layerPaths(runId).external;
	const process = await guest.startHarness({
		runId,
		ephemeral: options.ephemeral ?? false,
		agentsMd: options.agentsMd,
		command: agyArgv("acp", config.argv),
		env: agyCommandEnv({ HOME: "/root" }),
		...(options.onWaiting && { onWaiting: options.onWaiting }),
		...(options.signal && { signal: options.signal }),
	});
	const killProcess = processKiller(process, timers, options.killWaitMs ?? AGY_KILL_WAIT_MS);
	let client: AgyAcpClient | null = null;
	try {
		client = new AgyAcpClient({
			stream: { readable: process.stdout, writable: process.stdin },
			policy: config.policy,
		});
		// Nothing reads the harness's stderr; keep its pipe from filling.
		void process.stderr.pipeTo(new WritableStream()).catch(() => {});
		await withTimeout(
			client.initialize(),
			timers,
			options.initializeTimeoutMs ?? AGY_INITIALIZE_TIMEOUT_MS,
			"the harness did not answer initialize in time",
		);
	} catch (error) {
		// Close first so nothing waits on a guest that may never end. The guest
		// releases the run's memory through `startHarness`'s `onHarnessEnded`
		// listener once the process ends; this path does not release it itself.
		client?.close();
		await killProcess();
		throw error;
	}
	const acp = client;
	const nsPid = guest.namespacePid(runId);

	let closing: Promise<void> | null = null;
	const kill = (): Promise<void> => {
		closing ??= (async () => {
			// Close first: pending prompts reject even if the process never ends.
			acp.close();
			await killProcess();
		})();
		return closing;
	};

	const processes: AgyTurnProcesses = {
		kill: () => guest.endNamespace(runId, { deleteLayer: false }),
		confirmGone: async () => {
			if (nsPid === undefined) return false;
			const result = await guest.exec(`[ ! -e /proc/${nsPid} ]`);
			return result.exitCode === 0;
		},
	};

	return {
		cwd,
		processes,
		kill,
		async openSession(request) {
			let sessionId: string;
			let models: AgyModel[] = [];
			if (request.resumeSessionId !== null) {
				await acp.resumeSession(request.resumeSessionId, cwd);
				sessionId = request.resumeSessionId;
			} else {
				const opened = await acp.openSession(cwd);
				sessionId = opened.sessionId;
				models = opened.models;
			}
			const applied = await acp.configure(sessionId, {
				model: request.model,
				thoughtLevel: request.thinkingLevel,
			});
			return { sessionId, applied, models };
		},
		async prompt(sessionId, text) {
			guest.promptOpened(runId);
			try {
				const result = await acp.prompt(sessionId, text);
				return { stopReason: result.stopReason, usage: result.usage };
			} finally {
				guest.promptClosed(runId);
			}
		},
		cancel: (sessionId) => acp.cancel(sessionId),
		setEventSink(sessionId, sink) {
			acp.setEventSink(sessionId, sink);
		},
	};
}
