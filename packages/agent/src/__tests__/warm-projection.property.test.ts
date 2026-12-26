import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { applyMetricsSchema, applySchema, listLiveMessageProjectionRange } from "@bound/core";
import type { LLMMessage } from "@bound/llm";
import type { ContextSegment, Message } from "@bound/shared";
import fc from "fast-check";
import {
	convertDeltaMessages,
	deltaRequiresColdReassembly,
	hasOrphanedToolCall,
} from "../agent-loop-utils";
import { annotateMessages } from "../annotation/annotate";
import { assembleContext, frozenClock } from "../context-assembly";
import { resolveSegments, segmentAssembledMessages } from "../delegation-segments";
import { buildOffloadMessage } from "../tool-result-offload";
import { isYardClientBookkeepingRow } from "../yard-client-rows";

function history(messages: LLMMessage[]): LLMMessage[] {
	return messages.filter(
		(m) =>
			m.host_origin === "h" ||
			(m.role === "developer" &&
				typeof m.content === "string" &&
				m.content.startsWith("Model switched from ")),
	);
}

// This is the pre-slice receiver: no continuation-state or new wire fields, and
// a projection that never selected `metadata`.
function legacyResolve(segments: ContextSegment[], db: Database, nowMs: number): LLMMessage[] {
	return segments.flatMap((segment) =>
		segment.kind === "inline"
			? [segment.message as LLMMessage]
			: annotateMessages({
					messages: listLiveMessageProjectionRange(
						db,
						segment.thread_id,
						{ anchorCreatedAt: segment.anchor_created_at, count: segment.count },
						100_000,
						isYardClientBookkeepingRow,
					).map((row) => ({ ...row, metadata: null })),
					nowMs,
				}),
	);
}

const cycleSeed = fc.record({
	text: fc
		.string({ minLength: 1, maxLength: 30 })
		.filter((s) => !s.includes(String.fromCharCode(0))),
	model: fc.constantFrom("model-a", "model-b", "model-c"),
	result: fc.constantFrom("plain", "oversized", "available", "deleted", "missing"),
	interleaved: fc.boolean(),
	alert: fc.boolean(),
	image: fc.boolean(),
	toolThinking: fc.boolean(),
	metadata: fc.constantFrom(
		null,
		JSON.stringify({ user_name: "Alice", sender_role: "main", tz_offset: -420 }),
		JSON.stringify({ user_name: "Bob" }),
	),
});

test("cold history equals cached prefix plus warm delta, with byte-identical old/new delegation", () => {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const pristine = db.serialize();
	try {
		fc.assert(
			fc.property(
				fc.array(cycleSeed, { minLength: 6, maxLength: 8 }),
				fc.nat(),
				fc.integer({ min: 2024, max: 2028 }),
				(seeds, splitSeed, year) => {
					// Schema setup dominates this property. Each case gets a transaction over
					// the pristine schema; rollback also resets trigger/FTS/sequence state.
					db.run("SAVEPOINT generated_case");
					try {
						const nowMs = Date.UTC(year, 11, 31, 23, 59);
						const iso = "2025-01-01T00:00:00.000Z";
						db.run(
							"INSERT INTO users (id,display_name,first_seen_at,modified_at) VALUES ('u','User',?,?)",
							[iso, iso],
						);
						db.run(
							"INSERT INTO threads (id,user_id,interface,host_origin,created_at,last_message_at,modified_at) VALUES ('t','u','web','h',?,?,?)",
							[iso, iso, iso],
						);
						db.run(
							"INSERT INTO files (id,path,content,size_bytes,created_at,modified_at,deleted,created_by) VALUES ('available','/home/user/.tool-results/available.txt','payload',7,?,?,0,'u')",
							[iso, iso],
						);
						db.run(
							"INSERT INTO files (id,path,content,size_bytes,created_at,modified_at,deleted,created_by) VALUES ('deleted','/home/user/.tool-results/deleted.txt','payload',7,?,?,1,'u')",
							[iso, iso],
						);
						let index = 0;
						const rows: Message[] = [];
						const make = (
							role: Message["role"],
							content: string,
							model: string,
							toolName: string | null = null,
							metadata: string | null = null,
						) => {
							const at = new Date(Date.parse(iso) + index * 1000).toISOString();
							const m: Message = {
								id: `m${index++}`,
								thread_id: "t",
								role,
								content,
								model_id: model,
								tool_name: toolName,
								host_origin: "h",
								created_at: at,
								modified_at: at,
								deleted: 0,
								metadata,
								exit_code: null,
							};
							rows.push(m);
							return m;
						};
						const boundaries = [0];
						seeds.forEach((seed, i) => {
							make(
								"user",
								seed.image
									? JSON.stringify([
											{ type: "text", text: seed.text },
											{
												type: "image",
												source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" },
											},
										])
									: seed.text,
								seed.model,
								null,
								seed.metadata,
							);
							if (seed.alert) make("alert", `alert ${seed.text}`, seed.model);
							make(
								"assistant",
								JSON.stringify([
									{
										type: "thinking",
										thinking: `reason-${seed.text}`,
										signature: "signed-fixture",
										reasoning_encrypted_content: "opaque-fixture",
										reasoning_origin: "origin-a",
									},
									{ type: "text", text: seed.text },
								]),
								seed.model,
							);
							const ids = [`c${i}-1`, `c${i}-2`];
							if (!seed.interleaved) make("developer", `directive ${seed.text}`, seed.model);
							make(
								"tool_call",
								JSON.stringify([
									...(seed.toolThinking
										? [{ type: "thinking", thinking: seed.text, signature: "signed-fixture" }]
										: []),
									...ids.map((id) => ({
										type: "tool_use",
										id,
										name: "read",
										input: { text: seed.text },
									})),
								]),
								seed.model,
							);
							// Ordinary developer rows may be interleaved with a parallel tool cycle.
							if (seed.interleaved) make("developer", `directive ${seed.text}`, seed.model);
							const body =
								seed.result === "oversized"
									? "x".repeat(50_001)
									: ["available", "deleted", "missing"].includes(seed.result)
										? buildOffloadMessage(
												`/home/user/.tool-results/${seed.result}.txt`,
												70_000,
												"read",
											)
										: seed.text;
							make("tool_result", body, seed.model, ids[0]);
							make(
								"tool_result",
								JSON.stringify([
									{ type: "text", text: seed.text },
									...(seed.image
										? [
												{
													type: "image",
													source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" },
												},
											]
										: []),
								]),
								seed.model,
								ids[1],
							);
							make(
								"developer",
								JSON.stringify([{ type: "text", text: `follow-up ${seed.text}` }]),
								seed.model,
							);
							boundaries.push(rows.length);
						});
						const split = boundaries[1];
						const insert = db.prepare(
							"INSERT INTO messages (id,thread_id,role,content,model_id,tool_name,host_origin,created_at,modified_at,metadata) VALUES (?,?,?,?,?,?,?,?,?,?)",
						);
						const add = (m: Message) =>
							insert.run(
								m.id,
								m.thread_id,
								m.role,
								m.content,
								m.model_id,
								m.tool_name,
								m.host_origin,
								m.created_at,
								m.modified_at,
								m.metadata,
							);
						rows.slice(0, split).forEach(add);
						const params = {
							db,
							threadId: "t",
							userId: "u",
							clock: frozenClock(nowMs),
							contextWindow: 1_000_000,
							truncationTargetTokens: 900_000,
						};
						/** The same history had no row ever carried sender metadata. */
						const coldWithoutMetadata = () => {
							db.run("SAVEPOINT bare");
							try {
								db.run("UPDATE messages SET metadata = NULL");
								return JSON.stringify(history(assembleContext(params).messages));
							} finally {
								db.run("ROLLBACK TO bare");
								db.run("RELEASE bare");
							}
						};
						let prefix = assembleContext(params);
						let carried = history(prefix.messages);
						let cursor = split;
						let warmTurns = 0;
						let consecutiveWarmTurns = 0;
						let longestWarmRun = 0;
						// Cycle boundaries exercise consecutive warm turns; arbitrary cuts also
						// split pending tool batches (which must rebuild, not append stubs).
						const internalCut = split + 1 + (splitSeed % (rows.length - split - 1));
						const callCut = rows.findIndex((row, i) => i >= split && row.role === "tool_call") + 1;
						const resultCut =
							rows.findIndex((row, i) => i >= callCut && row.role === "tool_result") + 1;
						const cuts = [
							...new Set([...boundaries.slice(2), internalCut, callCut, resultCut]),
						].sort((a, b) => a - b);
						for (const end of cuts) {
							const prefixBytes = JSON.stringify(carried);
							const fullPrefixBytes = JSON.stringify(prefix.messages);
							const oldState = structuredClone(prefix.annotationState);
							const deltaRows = rows.slice(cursor, end);
							deltaRows.forEach(add);
							const state = structuredClone(prefix.annotationState);
							const warm = [...carried, ...convertDeltaMessages(deltaRows, { db, nowMs, state })];
							const cold = assembleContext(params);
							const appendable =
								!deltaRequiresColdReassembly(deltaRows, carried, oldState) &&
								!hasOrphanedToolCall(warm);
							if (appendable) {
								expect(JSON.stringify(warm)).toBe(JSON.stringify(history(cold.messages)));
								warmTurns++;
								consecutiveWarmTurns++;
								longestWarmRun = Math.max(longestWarmRun, consecutiveWarmTurns);
								const segment = (senderMetadata: boolean) =>
									segmentAssembledMessages({
										db,
										threadId: "t",
										producerMessages: warm,
										nowMs,
										senderMetadata,
										isRangeCoverable: () => true,
									});
								expect(JSON.stringify(resolveSegments(segment(true), db, nowMs))).toBe(
									JSON.stringify(warm),
								);
								// An old receiver is only ever sent the unflagged form.
								const bare = coldWithoutMetadata();
								const unflagged = segment(false);
								expect(JSON.stringify(resolveSegments(unflagged, db, nowMs))).toBe(bare);
								expect(JSON.stringify(legacyResolve(unflagged, db, nowMs))).toBe(bare);
								expect(state).toEqual(cold.annotationState);
							} else {
								consecutiveWarmTurns = 0;
							}
							expect(JSON.stringify(carried)).toBe(prefixBytes);
							expect(JSON.stringify(prefix.messages)).toBe(fullPrefixBytes);
							expect(prefix.annotationState).toEqual(oldState);
							prefix = appendable ? { ...cold, messages: warm, annotationState: state } : cold;
							carried = history(prefix.messages);
							cursor = end;
						}
						expect(warmTurns).toBeGreaterThanOrEqual(3);
						expect(longestWarmRun).toBeGreaterThanOrEqual(2);
					} finally {
						db.run("ROLLBACK TO generated_case");
						db.run("RELEASE generated_case");
						// Check the complete image, not just the tables the fixture writes:
						// a new assembly side effect must not leak into the next generated case.
						expect(db.serialize().equals(pristine)).toBe(true);
					}
				},
			),
			{ numRuns: 80, seed: 641, includeErrorInReport: true },
		);
	} finally {
		db.close();
	}
});

test("warm tool results remain inside a range understood by the pre-slice receiver", () => {
	const db = new Database(":memory:");
	applySchema(db);
	try {
		const nowMs = Date.parse("2025-12-31T23:59:59Z");
		const bodies = [
			{ role: "user", content: "run read", tool_name: null },
			{
				role: "assistant",
				content: JSON.stringify([
					{ type: "thinking", thinking: "reason", signature: "signed" },
					{ type: "text", text: "ready" },
				]),
				tool_name: null,
			},
			{
				role: "tool_call",
				content: JSON.stringify([{ type: "tool_use", id: "c", name: "read", input: {} }]),
				tool_name: null,
			},
			{ role: "tool_result", content: "payload", tool_name: "c" },
		] as const;
		const rows: Message[] = bodies.map((body, i) => ({
			...body,
			id: `r${i}`,
			thread_id: "t",
			model_id: "model-a",
			host_origin: "h",
			created_at: new Date(nowMs + i).toISOString(),
			modified_at: null,
			deleted: 0,
			metadata: null,
			exit_code: null,
		}));
		for (const m of rows)
			db.run(
				"INSERT INTO messages (id,thread_id,role,content,model_id,tool_name,host_origin,created_at) VALUES (?,?,?,?,?,?,?,?)",
				[
					m.id,
					m.thread_id,
					m.role,
					m.content,
					m.model_id,
					m.tool_name,
					m.host_origin,
					m.created_at,
				],
			);
		const prefix = annotateMessages({ messages: rows.slice(0, 2), nowMs });
		const producerMessages = [...prefix, ...convertDeltaMessages(rows.slice(2), { db, nowMs })];
		const segments = segmentAssembledMessages({
			db,
			threadId: "t",
			producerMessages,
			nowMs,
			isRangeCoverable: () => true,
		});
		expect(segments).toEqual([
			{ kind: "range", thread_id: "t", anchor_created_at: rows[3].created_at, count: 4 },
		]);
		expect(JSON.stringify(legacyResolve(segments, db, nowMs))).toBe(
			JSON.stringify(producerMessages),
		);
	} finally {
		db.close();
	}
});
