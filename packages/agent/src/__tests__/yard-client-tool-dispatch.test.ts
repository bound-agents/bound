import Database from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import {
	acknowledgeClientToolCall,
	applySchema,
	enqueueToolResult,
	findToolResultByThreadAndCallId,
	insertRow,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import {
	dispatchAwaitableClientTool,
	listInlineAwaitedClientCallEntryIds,
} from "../client-tool-dispatch";

function seedThread(db: Database, threadId: string, siteId: string) {
	const now = new Date().toISOString();
	insertRow(
		db,
		"threads",
		{
			id: threadId,
			user_id: "user-1",
			interface: "boundless",
			host_origin: siteId,
			created_at: now,
			last_message_at: now,
			modified_at: now,
			deleted: 0,
		},
		siteId,
	);
}

/** A satellite-tagged client session row (#547): calls target `ref`. */
function seedSatellite(db: Database, threadId: string, siteId: string, ref: string) {
	const now = new Date().toISOString();
	insertRow(
		db,
		"client_sessions",
		{
			id: `${ref}::${threadId}`,
			connection_id: `${ref}-conn`,
			thread_id: threadId,
			site_id: siteId,
			satellite_ref: ref,
			satellite_meta: JSON.stringify({ features: ["copy-transfer"] }),
			created_at: now,
			modified_at: now,
			deleted: 0,
		},
		siteId,
	);
}

const LOCAL_REF = "bound@site-1";

describe("dispatchAwaitableClientTool", () => {
	let db: Database;
	let eventBus: TypedEventEmitter;
	const threadId = "thread-1";
	const siteId = "site-1";

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		eventBus = new TypedEventEmitter();
		seedThread(db, threadId, siteId);
		seedSatellite(db, threadId, siteId, LOCAL_REF);
	});

	it("dispatches to a local WS connection and resolves the persisted result inline", async () => {
		const events: Array<{ callId: string; entryId: string; connectionId?: string }> = [];
		eventBus.on("client_tool_call:created", (event) => {
			events.push(event);
			setTimeout(() => {
				const now = new Date().toISOString();
				acknowledgeClientToolCall(db, event.entryId);
				enqueueToolResult(db, threadId, event.callId);
				insertRow(
					db,
					"messages",
					{
						id: "result-1",
						thread_id: threadId,
						role: "tool_result",
						content: JSON.stringify([{ type: "text", text: "hello" }]),
						model_id: null,
						tool_name: event.callId,
						created_at: now,
						modified_at: now,
						host_origin: siteId,
						deleted: 0,
						exit_code: 0,
						metadata: null,
					},
					siteId,
				);
				eventBus.emit("message:created", {
					message: {} as never,
					thread_id: threadId,
				});
			}, 5);
		});

		const result = await dispatchAwaitableClientTool({
			db,
			eventBus,
			siteId,
			threadId,
			toolName: "boundless_read",
			args: { target: LOCAL_REF, file_path: "README.md" },
			originCallId: "model-call-1",
			connectionId: "conn-1",
			timeoutMs: 1000,
		});

		expect(result).toEqual({ content: "hello", isError: false });
		expect(events).toHaveLength(1);
		expect(events[0]?.connectionId).toBeUndefined();
		const dispatchRow = db
			.prepare(
				"SELECT CASE WHEN claim_state = 'consumed' THEN 'acknowledged' ELSE claim_state END AS status FROM durable_work WHERE id = ?",
			)
			.get(events[0]?.entryId) as { status: string };
		// Inline consumer owns continuation: close the WS handler's re-wake so
		// another agent loop cannot consume the same result.
		expect(dispatchRow.status).toBe("acknowledged");
		// Redacting the model's call finds this row by it (#958).
		expect(
			db
				.prepare(
					"SELECT json_extract(payload, '$.origin_call_id') AS id FROM durable_work WHERE id = ?",
				)
				.get(events[0]?.entryId),
		).toEqual({ id: "model-call-1" });
	});

	it("aborts while awaiting a local client result", async () => {
		const abort = new AbortController();
		setTimeout(() => abort.abort(), 10);
		const result = await dispatchAwaitableClientTool({
			db,
			eventBus,
			siteId,
			threadId,
			toolName: "boundless_bash",
			args: { target: LOCAL_REF, command: "sleep 10" },
			connectionId: "conn-1",
			timeoutMs: 5000,
			signal: abort.signal,
		});
		expect(result).toBeNull();
	});

	it("lists a local call as awaited only while its awaiter waits", async () => {
		const seen: string[][] = [];
		eventBus.on("client_tool_call:created", (event) => {
			setTimeout(
				() => seen.push(listInlineAwaitedClientCallEntryIds().filter((id) => id === event.entryId)),
				5,
			);
		});
		const result = await dispatchAwaitableClientTool({
			db,
			eventBus,
			siteId,
			threadId,
			toolName: "boundless_bash",
			args: { target: LOCAL_REF, command: "sleep 10" },
			connectionId: "conn-1",
			timeoutMs: 50,
		});
		expect(result).toBeNull();
		expect(seen).toHaveLength(1);
		expect(seen[0]).toHaveLength(1);
		expect(listInlineAwaitedClientCallEntryIds()).toEqual([]);
	});

	it("does not persist a duplicate result itself", async () => {
		eventBus.on("client_tool_call:created", (event) => {
			setTimeout(() => {
				const now = new Date().toISOString();
				insertRow(
					db,
					"messages",
					{
						id: "only-result",
						thread_id: threadId,
						role: "tool_result",
						content: "ok",
						model_id: null,
						tool_name: event.callId,
						created_at: now,
						modified_at: now,
						host_origin: siteId,
						deleted: 0,
						exit_code: 0,
						metadata: null,
					},
					siteId,
				);
				eventBus.emit("message:created", { message: {} as never, thread_id: threadId });
			}, 5);
		});
		await dispatchAwaitableClientTool({
			db,
			eventBus,
			siteId,
			threadId,
			toolName: "boundless_read",
			args: { target: LOCAL_REF },
			connectionId: "conn-1",
			timeoutMs: 1000,
		});
		const row = findToolResultByThreadAndCallId(db, threadId, "yard-client-1");
		// Generated call IDs are opaque; assert total rows instead.
		const count = db
			.prepare("SELECT COUNT(*) AS n FROM messages WHERE role='tool_result'")
			.get() as { n: number };
		expect(count.n).toBe(1);
		expect(row).toBeNull();
	});

	it("relays to a remote session host and awaits client_result", async () => {
		const now = new Date().toISOString();
		insertRow(
			db,
			"hosts",
			{
				site_id: "remote-site",
				host_name: "remote-host",
				sync_url: null,
				online_at: now,
				modified_at: now,
				deleted: 0,
				work_spool_capable: 1,
			},
			siteId,
		);
		insertRow(
			db,
			"client_sessions",
			{
				id: "remote-conn::thread-1",
				connection_id: "remote-conn",
				thread_id: threadId,
				site_id: "remote-site",
				satellite_ref: "bound@remote-host",
				created_at: now,
				modified_at: now,
				deleted: 0,
			},
			siteId,
		);

		const pending = dispatchAwaitableClientTool({
			db,
			eventBus,
			siteId,
			threadId,
			toolName: "boundless_read",
			args: { target: "bound@remote-host", file_path: "README.md" },
			timeoutMs: 1000,
		});
		await new Promise((resolve) => setTimeout(resolve, 5));
		const outbox = db
			.prepare(
				"SELECT id, target_site_id, kind, payload FROM durable_work WHERE kind = 'client_tool' LIMIT 1",
			)
			.get() as {
			id: string;
			target_site_id: string;
			kind: string;
			payload: string;
		};
		expect(outbox.kind).toBe("client_tool");
		expect(outbox.target_site_id).toBe("remote-site");
		const request = JSON.parse(outbox.payload) as { call_id: string; target?: string };
		expect(request.target).toBe("bound@remote-host");
		db.prepare(
			`INSERT INTO durable_work (id, target_site_id, source_site, kind, ref_id, idempotency_key, stream_id, payload, expires_at, received_at, claim_state, attempt_count, created_at)
			 VALUES (?, ?, ?, 'client_result', ?, ?, NULL, ?, ?, ?, 'pending', 0, ?)`,
		).run(
			"remote-result",
			siteId,
			"remote-site",
			outbox.id,
			`response:${outbox.id}`,
			JSON.stringify({ call_id: request.call_id, content: '"remote"', is_error: false }),
			new Date(Date.now() + 60_000).toISOString(),
			new Date().toISOString(),
			new Date().toISOString(),
		);
		eventBus.emit("relay:inbox", { ref_id: outbox.id, kind: "client_result" });

		expect(await pending).toEqual({ content: '"remote"', isError: false });
	});

	it("refuses an unknown target and names the live satellites, never falling back (#547)", async () => {
		let created = 0;
		eventBus.on("client_tool_call:created", () => {
			created++;
		});
		const result = await dispatchAwaitableClientTool({
			db,
			eventBus,
			siteId,
			threadId,
			toolName: "boundless_read",
			args: { target: "gone@elsewhere", file_path: "README.md" },
			connectionId: "conn-1",
			timeoutMs: 1000,
		});
		expect(result?.isError).toBe(true);
		expect(result?.content).toContain("unknown satellite gone@elsewhere");
		expect(result?.content).toContain(LOCAL_REF);
		expect(created).toBe(0);
	});

	it("refuses a call with no target", async () => {
		const result = await dispatchAwaitableClientTool({
			db,
			eventBus,
			siteId,
			threadId,
			toolName: "boundless_read",
			args: { file_path: "README.md" },
			connectionId: "conn-1",
			timeoutMs: 1000,
		});
		expect(result?.content).toContain('missing required "target"');
	});

	it("stages a satellite → satellite copy through bms in two hops (#547)", async () => {
		seedSatellite(db, threadId, siteId, "other@site-1");
		const hops: Array<Record<string, unknown>> = [];
		eventBus.on("client_tool_call:created", (event) => {
			hops.push(event.arguments);
			setTimeout(() => {
				const now = new Date().toISOString();
				insertRow(
					db,
					"messages",
					{
						id: `r-${event.callId}`,
						thread_id: threadId,
						role: "tool_result",
						content: `hop ${hops.length}`,
						model_id: null,
						tool_name: event.callId,
						created_at: now,
						modified_at: now,
						host_origin: siteId,
						deleted: 0,
						exit_code: 0,
						metadata: null,
					},
					siteId,
				);
				eventBus.emit("message:created", { message: {} as never, thread_id: threadId });
			}, 2);
		});
		const result = await dispatchAwaitableClientTool({
			db,
			eventBus,
			siteId,
			threadId,
			toolName: "boundless_copy",
			args: {
				source: LOCAL_REF,
				source_path: "a.bin",
				target: "other@site-1",
				target_path: "b.bin",
			},
			connectionId: "conn-1",
			timeoutMs: 1000,
		});
		expect(result?.isError).toBe(false);
		expect(hops).toHaveLength(2);
		const staging = hops[0]?.target_path as string;
		expect(hops[0]).toMatchObject({ source: LOCAL_REF, source_path: "a.bin", target: "bms" });
		expect(staging.startsWith("/tmp/.boundless-transfer/")).toBe(true);
		expect(hops[1]).toEqual({
			source: "bms",
			source_path: staging,
			target: "other@site-1",
			target_path: "b.bin",
			remove_source: true,
		});
	});

	it("fails without dispatching a copy hop when the staging relay does not answer", async () => {
		const now = new Date().toISOString();
		insertRow(
			db,
			"hosts",
			{
				site_id: "remote-site",
				host_name: "remote-host",
				sync_url: null,
				online_at: now,
				modified_at: now,
				deleted: 0,
				work_spool_capable: 1,
			},
			siteId,
		);
		seedSatellite(db, threadId, "remote-site", "bound@remote-host");
		let created = 0;
		eventBus.on("client_tool_call:created", () => {
			created++;
		});
		const result = await dispatchAwaitableClientTool({
			db,
			eventBus,
			siteId,
			threadId,
			toolName: "boundless_copy",
			args: {
				source: LOCAL_REF,
				source_path: "a.bin",
				target: "bound@remote-host",
				target_path: "b.bin",
			},
			connectionId: "conn-1",
			timeoutMs: 1000,
		});
		expect(result?.isError).toBe(true);
		expect(result?.content).toContain("staging");
		expect(result?.content).not.toContain("held by different hosts");
		expect(created).toBe(0);
		const relayed = db
			.prepare("SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'client_tool'")
			.get() as { n: number };
		expect(relayed.n).toBe(0);
	});
});
