import { describe, expect, it, spyOn } from "bun:test";
import { BoundClient } from "@bound/client";
import { TypedEventEmitter } from "@bound/shared";
import { render } from "ink-testing-library";
import { createAgentLoopFactory } from "../../../../../cli/src/commands/start/agent-factory";
import {
	type AppContext,
	applyMetricsSchema,
	applySchema,
	createDatabase,
	findFileByPathActive,
	listMessagesByThread,
} from "../../../../../core/src";
import { type LLMBackend, ModelRouter, type StreamChunk } from "../../../../../llm/src";
import { createClusterFs, type Sandbox } from "../../../../../sandbox/src";
import { createFilesRoutes } from "../../../../../web/src/server/routes/files";
import { stripAnsi } from "../../util/fullscreen-selection";
import { ChatView, type ChatViewProps } from "../../views/ChatView";

const done = {
	type: "done",
	usage: {
		input_tokens: 10,
		output_tokens: 5,
		cache_write_tokens: null,
		cache_read_tokens: null,
		estimated: false,
	},
} satisfies StreamChunk;

function backendWithPausedReply(resume: Promise<void>, replyStarted: () => void): LLMBackend {
	let first = true;
	return {
		async *chat() {
			if (first) {
				first = false;
				const id = "call-shell";
				yield { type: "tool_use_start", id, name: "bms_bash" };
				yield { type: "tool_use_args", id, partial_json: '{"command":"cat output.txt"}' };
				yield { type: "tool_use_end", id };
			} else {
				replyStarted();
				await resume;
				yield { type: "text", content: "Finished." };
			}
			yield done;
		},
		capabilities: () => ({
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: false,
			vision: false,
			max_context: 8000,
		}),
	};
}

describe("bms_bash offload inspection", () => {
	it("opens full command output before the turn finishes", async () => {
		const db = createDatabase(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		const siteId = "shell-offload-site";
		const threadId = "shell-offload-thread";
		const eventBus = new TypedEventEmitter();
		const context = {
			db,
			siteId,
			eventBus,
			hostName: "test-host",
			optionalConfig: { sync: { ok: true, value: {} } },
			logger: { debug() {}, info() {}, warn() {}, error() {} },
		} as unknown as AppContext;
		const resume = Promise.withResolvers<void>();
		const replyStarted = Promise.withResolvers<void>();
		const backend = backendWithPausedReply(resume.promise, replyStarted.resolve);
		const router = new ModelRouter(new Map([["test-model", backend]]), "test-model");
		const stdout = [
			"Shell output starts here",
			...Array.from({ length: 1000 }, () => "x".repeat(60)),
			"Shell output ends here",
		].join("\n");
		const clusterFs = createClusterFs({ db, siteId });
		const workspacePath = "/workspace-note.txt";
		const workspaceText = "A regular edit still waits for turn-end persistence.";
		const fileChanges: string[] = [];
		eventBus.on("file:changed", ({ path }) => fileChanges.push(path));
		const sandbox = {
			executor: {
				exec: async () => {
					await clusterFs.fs.writeFile(workspacePath, workspaceText);
					return { stdout, stderr: "", exitCode: 0 };
				},
			},
			checkMemoryThreshold: () => ({ overThreshold: false }),
		} as unknown as Sandbox;
		const exec = spyOn(sandbox.executor, "exec");
		const routes = createFilesRoutes(db);
		const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: routes.fetch });
		const client = new BoundClient(`http://127.0.0.1:${server.port}`);
		const getFile = spyOn(client, "getFile");
		const loop = createAgentLoopFactory(
			context,
			router,
			sandbox,
			clusterFs,
		)({
			threadId,
			userId: "test-user",
		});
		const running = loop.run();
		let unmount: (() => void) | undefined;
		try {
			await Promise.race([
				replyStarted.promise,
				running.then((result) => {
					throw new Error(`Turn ended before inspection: ${JSON.stringify(result)}`);
				}),
			]);
			const messages = listMessagesByThread(db, threadId);
			expect(messages.find((row) => row.role === "tool_result")?.content).toContain(
				`Tool result offloaded: ${stdout.length} characters from "bms_bash"`,
			);
			const noop = () => {};
			const props: ChatViewProps = {
				client,
				threadId,
				model: "test-model",
				connectionState: "connected",
				cwd: ".",
				messages,
				inFlightTools: new Map(),
				mcpServerCount: 0,
				bannerMessage: null,
				bannerType: null,
				ctrlCHint: null,
				isProcessing: true,
				onModelChange: noop,
				onModelPicker: noop,
				onAttachThread: noop,
				onMcpView: noop,
				onInspect: noop,
				onClear: noop,
				onBannerDismiss: noop,
				onSendMessage: noop,
			};
			const view = render(<ChatView {...props} />);
			unmount = view.unmount;
			const frame = () => stripAnsi(view.lastFrame() ?? "");
			await expect.poll(frame).toContain("· inspect");
			expect(getFile).not.toHaveBeenCalled();
			view.stdin.write("\u001Bi");
			await expect.poll(frame, { timeout: 2000 }).toContain("Shell output starts here");
			view.stdin.write("G");
			await expect.poll(frame, { timeout: 2000 }).toContain("Shell output ends here");
			expect(getFile).toHaveBeenCalledTimes(1);
			const file = await getFile.mock.results[0].value;
			expect(file.content).toBe(stdout);
			expect(exec).toHaveBeenCalledTimes(1);
			expect(listMessagesByThread(db, threadId).some((row) => row.role === "assistant")).toBe(
				false,
			);
			expect(findFileByPathActive(db, workspacePath)).toBeNull();
			expect(fileChanges).toEqual([file.path]);

			resume.resolve();
			await running;
			expect(findFileByPathActive(db, workspacePath)?.content).toBe(workspaceText);
			expect(fileChanges).toEqual([file.path, workspacePath]);
		} finally {
			unmount?.();
			resume.resolve();
			try {
				await running;
			} finally {
				server.stop(true);
				db.close();
			}
		}
	});
});
