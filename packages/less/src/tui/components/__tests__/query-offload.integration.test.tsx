import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { BoundClient } from "@bound/client";
import { MAX_TOOL_RESULT_BYTES, TypedEventEmitter } from "@bound/shared";
import { readQueryResultMetadata } from "@bound/shared/query-result";
import { render } from "ink-testing-library";
import { MainAgentLoop } from "../../../../../agent/src/agent-loop";
import { createQueryTool } from "../../../../../agent/src/tools/query";
import { QueryWorkerPool } from "../../../../../agent/src/tools/query-pool";
import type { ToolContext } from "../../../../../agent/src/types";
import {
	type AppContext,
	applyMetricsSchema,
	applySchema,
	createDatabase,
	findFileByPathActive,
	listMessagesByThread,
	softDelete,
	updateRow,
} from "../../../../../core/src";
import { type LLMBackend, ModelRouter, type StreamChunk } from "../../../../../llm/src";
import { InMemoryFs, persistWorkspaceChanges, snapshotWorkspace } from "../../../../../sandbox/src";
import { createFilesRoutes } from "../../../../../web/src/server/routes/files";
import { buildQueryResultView } from "../../util/query-result-view";
import { stripTerminalControlSequences } from "../../util/terminal-control";
import { loadOffloadedResult, toolResultInspectTarget } from "../../util/tool-result-inspect";
import { buildToolResultMetaMap } from "../../util/transcript";
import {
	renderInspectedResultLines,
	ToolResultInspectorOverlay,
} from "../ToolResultInspectorOverlay";

const columns = ["n", "s", "nil", "empty", "bytes", "body", "tail"];
const body = (size: number) => `first\tfield\n${"x".repeat(size)}\nlast line`;
const siteId = "query-offload-site";
const threadId = "query-offload-thread";
const width = 120;
const done = {
	type: "done",
	usage: {
		input_tokens: 10,
		output_tokens: 10,
		cache_write_tokens: null,
		cache_read_tokens: null,
		estimated: false,
	},
} satisfies StreamChunk;

function scriptedBackend(sql: string): LLMBackend {
	let sentQuery = false;
	return {
		async *chat() {
			if (sentQuery) {
				yield { type: "text", content: "Done." };
			} else {
				sentQuery = true;
				const id = "query-call";
				yield { type: "tool_use_start", id, name: "query" };
				yield { type: "tool_use_args", id, partial_json: JSON.stringify({ sql }) };
				yield { type: "tool_use_end", id };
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

async function expectFrame(lastFrame: () => string | undefined, text: string) {
	const frame = () => stripTerminalControlSequences(lastFrame() ?? "");
	const deadline = performance.now() + 3000;
	while (!frame().includes(text) && performance.now() < deadline) await Bun.sleep(5);
	expect(frame()).toContain(text);
	return frame();
}

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const close of cleanup.splice(0).reverse()) close();
});

async function runOffloadedQuery(size = 60_000) {
	const db = createDatabase(":memory:");
	cleanup.push(() => db.close());
	applySchema(db);
	applyMetricsSchema(db);
	const eventBus = new TypedEventEmitter();
	const ctx = {
		db,
		eventBus,
		siteId,
		hostName: "test-host",
		logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
	} as unknown as AppContext;
	const pool = new QueryWorkerPool({ size: 1 });
	cleanup.push(() => pool.close());
	const executed = spyOn(pool, "run");
	const query = createQueryTool(ctx as unknown as ToolContext, { pool, authorization: "operator" });
	const sql = `SELECT 7 AS n, '7' AS s, NULL AS nil, '' AS empty, x'00ff' AS bytes,
		'first' || char(9) || 'field' || char(10) || replace(hex(zeroblob(${size / 2})), '0', 'x') || char(10) || 'last line' AS body,
		'tail-value' AS tail`;
	const fs = new InMemoryFs();
	const before = await snapshotWorkspace(fs);
	const loop = new MainAgentLoop(
		ctx,
		{
			writeFile: async (path, text) => {
				await fs.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
				await fs.writeFile(path, text);
			},
			persistFs: async () => {
				const result = await persistWorkspaceChanges(
					db,
					siteId,
					before,
					await snapshotWorkspace(fs),
					eventBus,
					undefined,
					fs,
				);
				if (!result.ok) throw result.error;
				return result.value;
			},
		},
		new ModelRouter(new Map([["test-model", scriptedBackend(sql)]]), "test-model"),
		{
			threadId,
			userId: "test-user",
			tools: [query.toolDefinition],
			toolRegistry: new Map([["query", query]]),
		},
	);
	await loop.run();
	expect(executed).toHaveBeenCalledTimes(1);
	// Inspection has no query worker to fall back to.
	pool.close();
	const messages = listMessagesByThread(db, threadId);
	const message = messages.find((row) => row.role === "tool_result");
	if (!message) throw new Error("The query did not persist a result");
	const toolName = buildToolResultMetaMap(messages).get(message.id)?.toolName;
	expect(toolName).toBe("query");
	expect(message.exit_code).toBe(0);
	expect(readQueryResultMetadata(message.metadata)).toMatchObject({
		rows: 1,
		column_types: "ntztbtt",
	});
	const target = toolResultInspectTarget(message, width, toolName);
	if (target?.kind !== "offloaded")
		throw new Error(`Expected an offload pointer, got ${message.content.slice(0, 200)}`);
	const file = findFileByPathActive(db, target.path);
	if (!file?.content) throw new Error("The offloaded text did not reach the file store");
	const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: createFilesRoutes(db).fetch });
	cleanup.push(() => {
		server.stop(true);
	});
	const client = new BoundClient(`http://127.0.0.1:${server.port}`);
	const loadOffload = (path: string) =>
		loadOffloadedResult(path, {
			readDaemon: async (p) => {
				const offload = await client.getFile(p);
				if (offload.content == null) throw new Error("offload is binary or empty");
				return offload.content;
			},
		});
	function open(renderLines?: typeof renderInspectedResultLines) {
		const pane = render(
			<ToolResultInspectorOverlay
				{...{ message, target, toolName, width, loadOffload, renderLines }}
				height={28}
				onClose={() => {}}
			/>,
		);
		cleanup.push(pane.unmount);
		return pane;
	}
	return { db, file, executed, open };
}

describe("persisted query offloads in the Boundless inspector", () => {
	it("loads the complete framed SQLite values and types without rerunning the query", async () => {
		const { executed, open } = await runOffloadedQuery();
		let view: ReturnType<typeof buildQueryResultView> = null;
		const pane = open((loaded, options) => {
			view = buildQueryResultView(loaded.content, loaded.metadata);
			return renderInspectedResultLines(loaded, options);
		});
		const first = await expectFrame(pane.lastFrame, "row 1 of 1");
		expect(first).toContain("n · number");
		expect(first).toContain("s · text");
		expect(first).toContain("nil · NULL");
		expect(first).toContain("empty · text");
		expect(first).toContain("bytes · blob");
		expect(first).toContain("00ff");
		expect(first).toMatch(/first +field/);
		expect(view).toEqual({
			columns,
			typed: true,
			notices: [],
			rows: [
				[
					{ value: "7", type: "number" },
					{ value: "7", type: "text" },
					{ value: "", type: "null" },
					{ value: "", type: "text" },
					{ value: "0,255", type: "blob" },
					{ value: body(60_000), type: "text" },
					{ value: "tail-value", type: "text" },
				],
			],
		});
		pane.stdin.write("G");
		expect(await expectFrame(pane.lastFrame, "tail-value")).toContain("last line");
		expect(executed).toHaveBeenCalledTimes(1);
	});

	it("reports a pruned offload instead of rerunning SQL", async () => {
		const { db, file, executed, open } = await runOffloadedQuery();
		softDelete(db, "files", file.id, siteId);
		const pane = open();
		expect(
			await expectFrame(
				pane.lastFrame,
				"Offloaded output unavailable: offload file was pruned or is unreadable.",
			),
		).toContain(file.path);
		expect(executed).toHaveBeenCalledTimes(1);
	});

	it("reports the real dispatch cap and does not claim SQLite types for cut text", async () => {
		const { file, executed, open } = await runOffloadedQuery(270_000);
		expect(Buffer.byteLength(file.content ?? "")).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);
		const pane = open();
		await expectFrame(pane.lastFrame, "The 262,144-byte tool-result cap removed");
		const frame = await expectFrame(
			pane.lastFrame,
			"the stored text no longer matches its type information",
		);
		expect(frame).not.toContain("n · number");
		expect(executed).toHaveBeenCalledTimes(1);
	});

	it.each(["", "Only a partial header survives"])(
		"reports mismatched text with no table (%j)",
		async (remaining) => {
			const { db, file, executed, open } = await runOffloadedQuery();
			updateRow(db, "files", file.id, { content: remaining, size_bytes: remaining.length }, siteId);
			const pane = open();
			const frame = await expectFrame(
				pane.lastFrame,
				"the stored text no longer matches its type information",
			);
			expect(frame).toContain(remaining || "No stored text remains.");
			expect(frame).not.toContain("n · number");
			expect(executed).toHaveBeenCalledTimes(1);
		},
	);
});
