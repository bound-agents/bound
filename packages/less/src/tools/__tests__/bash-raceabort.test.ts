import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { PassThrough, Readable } from "node:stream";
import { type BashSpawner, bashToolWithStreaming } from "../bash";
import type { SandboxSpawnResult } from "../sandbox-policy";

// #366: a `tool:cancel` abort landing while stdout is being read left the
// stderr `Bun.readableStreamToText` promise without a rejection handler
// (`raceAbort` returned early on the already-aborted signal). When the backend
// then destroyed stderr — MxcProcess does `Readable.toWeb` + `destroy(err)` on
// kill — the rejection escaped and killed the boundless TUI with exit 1.

function fakeMxcSpawner(opts: { rejectExited?: boolean } = {}): {
	spawner: BashSpawner;
	killed: string[];
} {
	const killed: string[] = [];
	const spawner: BashSpawner = async () => {
		// stdout stays open until the process "dies", so the abort lands mid-read.
		let closeStdout: () => void = () => {};
		const stdout = new ReadableStream<Uint8Array>({
			start(controller) {
				closeStdout = () => {
					try {
						controller.close();
					} catch {
						// already closed
					}
				};
			},
		});
		const stderrNode = new PassThrough();
		const stderr = Readable.toWeb(stderrNode) as unknown as ReadableStream<Uint8Array>;
		let settleExit: (code: number) => void = () => {};
		let failExit: (err: Error) => void = () => {};
		const exited = new Promise<number>((resolve, reject) => {
			settleExit = resolve;
			failExit = reject;
		});
		const proc: SandboxSpawnResult = {
			stdout,
			stderr,
			exited,
			pid: 424242,
			kill: (signal) => {
				killed.push(String(signal ?? "SIGTERM"));
				if (killed.length > 1) return;
				// Mirror MxcProcess teardown: the stream is destroyed with an error
				// AFTER the abort fired, on a later tick.
				setTimeout(() => {
					stderrNode.destroy(new Error("stderr destroyed by MxcProcess kill"));
					closeStdout();
					if (opts.rejectExited) failExit(new Error("exited rejected after kill"));
					else settleExit(143);
				}, 5);
			},
		};
		return { proc };
	};
	return { spawner, killed };
}

describe("bashToolWithStreaming abort with a rejecting stderr (#366)", () => {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => {
		unhandled.push(reason);
	};

	beforeEach(() => {
		unhandled.length = 0;
		process.on("unhandledRejection", onUnhandled);
	});

	afterEach(() => {
		process.off("unhandledRejection", onUnhandled);
	});

	async function settle(): Promise<void> {
		// Let the destroy timer, stream error propagation, and any late
		// rejection fire before asserting nothing escaped.
		await new Promise((resolve) => setTimeout(resolve, 100));
	}

	it("absorbs the post-abort stderr rejection and resolves cleanly", async () => {
		const { spawner, killed } = fakeMxcSpawner();
		const controller = new AbortController();
		const resultPromise = bashToolWithStreaming({ command: "sleep 100" }, controller.signal, "/", {
			spawn: spawner,
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		controller.abort();

		const result = await resultPromise;
		await settle();

		expect(unhandled).toEqual([]);
		expect(killed[0]).toBe("SIGTERM");
		expect(result.isError).toBeUndefined();
		const text = result.content.map((c) => ("text" in c ? c.text : "")).join("\n");
		expect(text).toContain("Exit code: 143");
	});

	it("absorbs a rejecting proc.exited during the post-abort reap", async () => {
		const { spawner } = fakeMxcSpawner({ rejectExited: true });
		const controller = new AbortController();
		const resultPromise = bashToolWithStreaming({ command: "sleep 100" }, controller.signal, "/", {
			spawn: spawner,
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		controller.abort();

		const result = await resultPromise;
		await settle();

		expect(unhandled).toEqual([]);
		const text = result.content.map((c) => ("text" in c ? c.text : "")).join("\n");
		// A rejected exit is "never observed dying": the SIGKILL sentinel stands.
		expect(text).toContain("Exit code: 137");
	});
});
