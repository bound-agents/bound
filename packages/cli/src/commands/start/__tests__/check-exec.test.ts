import { expect, mock, test } from "bun:test";
import { loopContextStorage, type UnkernelExecutor } from "@bound/sandbox";
import { createCheckExec } from "../server.js";

test("createCheckExec forwards the leadership signal to the sandbox executor", async () => {
	const { signal } = new AbortController();
	const exec = mock<UnkernelExecutor["exec"]>(async (_command, options) => {
		expect(options?.signal).toBe(signal);
		expect(loopContextStorage.getStore()?.threadId).toBe("check-thread");
		return { stdout: "ok", stderr: "", exitCode: 0, timedOut: false, aborted: false };
	});

	await createCheckExec({ exec })("echo ok", {
		timeoutMs: 1_000,
		threadId: "check-thread",
		signal,
	});

	expect(exec).toHaveBeenCalledTimes(1);
	expect(exec).toHaveBeenCalledWith("echo ok", { timeoutMs: 1_000, signal });
});
