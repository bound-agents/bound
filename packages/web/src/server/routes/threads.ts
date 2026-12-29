import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { loadAgentName } from "@bound/agent";
import {
	countThreadsDirectory,
	findAgentById,
	findLatestOkTurnRouteByThread,
	findLatestThreadColorForInterfaces,
	findLiveThreadById,
	findRunningTaskIdForThread,
	findThreadById,
	findUserDisplayNameById,
	getAttachedSessionHosts,
	getHostMetaHostName,
	getSiteId,
	insertRow,
	listChildThreadsByParentId,
	listContextDebugTurnsByThread,
	listThreadsDirectory,
	sumTurnCostByThreadAndDirectChildren,
	updateRow,
	withoutStaleSummary,
} from "@bound/core";
import type { StatusForwardPayload, Thread, TypedEventEmitter } from "@bound/shared";
import { COLOR_CYCLED_INTERFACES, createLogger } from "@bound/shared";
import { Hono } from "hono";
import { traceApiStep } from "../lib/api-tracing";

const logger = createLogger("@bound/web", "threads-routes");

/** Host labels of every live WS client session currently attached to `threadId` — feeds the "attached from: X, Y" indicator in the web UI. */
function getAttachedSessionHostLabels(db: Database, threadId: string): string[] {
	return getAttachedSessionHosts(db, threadId)
		.map((row) => row.label)
		.filter((label): label is string => typeof label === "string");
}

export function createThreadsRoutes(
	db: Database,
	operatorUserId: string,
	defaultModel?: string,
	statusForwardCache?: Map<string, StatusForwardPayload>,
	activeLoops?: Set<string>,
	eventBus?: TypedEventEmitter,
) {
	const webUserId = operatorUserId;
	const app = new Hono()

		.get("/", (c) => {
			try {
				// Directory hides threads with no user messages by default to reduce
				// clutter from task-only / system-only threads. Opt in to the full
				// list with ?include_empty=true.
				const includeEmpty = c.req.query("include_empty") === "true";

				// Optional cursor-based pagination on (last_message_at, id). Both
				// `before_ts` and `before_id` must be present together; an
				// incomplete cursor is treated as "no cursor" rather than rejected
				// so that hand-edited URLs degrade gracefully. Pagination is
				// opt-in: with no `limit` given the route returns the full set,
				// preserving the original contract for callers that don't yet
				// page.
				const beforeTsRaw = c.req.query("before_ts");
				const beforeIdRaw = c.req.query("before_id");
				const hasCursor = !!beforeTsRaw && !!beforeIdRaw;
				const beforeTs = hasCursor ? beforeTsRaw : null;
				const beforeId = hasCursor ? beforeIdRaw : null;

				let limit: number | null = null;
				const limitRaw = c.req.query("limit");
				if (limitRaw !== undefined) {
					const parsed = Number.parseInt(limitRaw, 10);
					// Cap at 200 to keep a single page bounded — well above the
					// typical UI page size of 50, large enough for ad-hoc tools
					// to fetch a chunk without paging.
					if (!Number.isFinite(parsed) || parsed < 1 || parsed > 200) {
						return c.json(
							{
								error: "Invalid limit",
								details: "limit must be a positive integer between 1 and 200",
							},
							400,
						);
					}
					limit = parsed;
				}

				const threads = traceApiStep(
					"web.api.threads.list",
					() =>
						listThreadsDirectory(db, {
							userId: webUserId,
							includeEmpty,
							beforeTs,
							beforeId,
							limit,
						}),
					{ "bound.web.threads.include_empty": includeEmpty },
				);

				// Decorate each thread with `active` using the same logic as the
				// per-thread /status endpoint: local loop, running task, or a
				// non-idle forwarded status. This lets the client render accurate
				// "Live" indicators without fanning out one HTTP request per thread.
				const enriched = threads.map((t) => {
					const forwarded = statusForwardCache?.get(t.id);
					const localLoopActive = activeLoops?.has(t.id) ?? false;
					const active =
						localLoopActive ||
						!!t.hasRunningTask ||
						forwarded?.status === "thinking" ||
						forwarded?.status === "tool_call";
					const { hasRunningTask: _, attachedSessionHostsJson, ...rest } = t;
					let attachedSessionHosts: string[] = [];
					try {
						const parsed = JSON.parse(attachedSessionHostsJson ?? "[]");
						if (Array.isArray(parsed)) {
							attachedSessionHosts = parsed.filter(
								(host): host is string => typeof host === "string",
							);
						}
					} catch {
						attachedSessionHosts = [];
					}
					return { ...rest, attachedSessionHosts, active };
				});

				// Total count of threads matching the same filter, independent of
				// the cursor/limit window, exposed via X-Total-Count so the UI can
				// render an accurate "N threads" total even while paginating. The
				// JSON body stays a bare array, preserving the existing contract.
				const totalRow = traceApiStep("web.api.threads.count", () =>
					countThreadsDirectory(db, {
						userId: webUserId,
						includeEmpty,
					}),
				);
				c.header("X-Total-Count", String(totalRow?.total ?? enriched.length));

				return c.json(enriched);
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json(
					{
						error: "Failed to list threads",
						details: message,
					},
					500,
				);
			}
		})

		.post("/", async (c) => {
			try {
				// Parse optional body; callers may omit it or send `{}`. The only
				// recognized field today is `interface`, which lets non-web
				// clients (notably `boundless`) self-identify so the agent can
				// inject the right platform context. Values must be a simple
				// alphanumeric/dash token — the column feeds directly into the
				// agent's volatile context and server-side routing checks.
				let interfaceTag = "web";
				let rawBody: unknown = null;
				try {
					rawBody = await c.req.json();
				} catch {
					// No body or non-JSON body — use defaults.
				}
				if (rawBody && typeof rawBody === "object" && "interface" in rawBody) {
					const candidate = (rawBody as Record<string, unknown>).interface;
					if (typeof candidate === "string") {
						if (!/^[a-z0-9-]+$/i.test(candidate) || candidate.length > 32) {
							return c.json(
								{
									error: "Invalid interface value",
									details: "interface must match /^[a-z0-9-]+$/i and be <= 32 chars",
								},
								400,
							);
						}
						interfaceTag = candidate;
					}
				}

				const threadId = randomUUID();
				const now = new Date().toISOString();

				logger.info("Creating thread", { threadId, interfaceTag });

				const siteId = getSiteId(db);

				// Assign next palette color by cycling (0-9) per spec R-U18.
				// Anchor on the newest thread among the surfaces that take part in
				// the cycle (web, boundless). aux, rss, connector, check, scheduler
				// and webhook threads all hardcode color 0; aux threads alone are
				// created constantly, so anchoring on them pinned almost every new
				// user thread to color 1.
				const lastThread = findLatestThreadColorForInterfaces(db, COLOR_CYCLED_INTERFACES);
				const nextColor = lastThread !== null ? (lastThread.color + 1) % 10 : 0;

				insertRow(
					db,
					"threads",
					{
						id: threadId,
						user_id: webUserId,
						interface: interfaceTag,
						host_origin: getHostMetaHostName(db) ?? siteId,
						color: nextColor,
						title: "",
						summary: null,
						summary_through: null,
						summary_model_id: null,
						extracted_through: null,
						model_hint: null,
						created_at: now,
						last_message_at: now,
						modified_at: now,
						deleted: 0,
					},
					siteId,
				);

				const thread = findThreadById(db, threadId) as Thread;

				return c.json(thread, 201);
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json(
					{
						error: "Failed to create thread",
						details: message,
					},
					500,
				);
			}
		})

		.patch("/:id", async (c) => {
			try {
				const { id } = c.req.param();
				const thread = findLiveThreadById(db, id);
				if (!thread || thread.user_id !== webUserId) {
					return c.json({ error: "Thread not found" }, 404);
				}

				let body: unknown;
				try {
					body = await c.req.json();
				} catch {
					return c.json({ error: "Invalid title", details: "title must be a string" }, 400);
				}
				const title =
					body && typeof body === "object" && "title" in body
						? (body as Record<string, unknown>).title
						: undefined;
				if (typeof title !== "string" || title.trim().length === 0 || title.length > 256) {
					return c.json(
						{ error: "Invalid title", details: "title must be between 1 and 256 characters" },
						400,
					);
				}

				const trimmed = title.trim();
				updateRow(db, "threads", id, { title: trimmed }, getSiteId(db));
				// #540: other open views of this thread pick up the rename live.
				eventBus?.emit("thread:updated", { thread_id: id, title: trimmed });
				const renamed = findLiveThreadById(db, id);
				return c.json(renamed && withoutStaleSummary(db, renamed));
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to rename thread", details: message }, 500);
			}
		})

		.get("/:id", (c) => {
			try {
				const { id } = c.req.param();
				const stored = findLiveThreadById(db, id);

				if (!stored) {
					return c.json(
						{
							error: "Thread not found",
						},
						404,
					);
				}

				// #914: hide a summary that may repeat text redacted since it was written.
				const thread = withoutStaleSummary(db, stored);
				return c.json(
					traceApiStep("web.api.threads.decorate", () => ({
						...thread,
						attachedSessionHosts: getAttachedSessionHostLabels(db, id),
						userDisplayName: findUserDisplayNameById(db, thread.user_id)?.display_name ?? null,
						// #339: the main agent's configured name (null when unset), and, in an
						// aux thread, the aux identity's name (retired identities still resolve).
						agentName: loadAgentName(db),
						auxAgentName: thread.agent_id
							? (findAgentById(db, thread.agent_id)?.name ?? null)
							: null,
					})),
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json(
					{
						error: "Failed to get thread",
						details: message,
					},
					500,
				);
			}
		})

		// #418: live child threads (aux invocations) of a thread, so boundless's
		// inspector can link already-persisted Yard runs to the aux threads
		// they dispatched.
		.get("/:id/children", (c) => {
			try {
				const { id } = c.req.param();
				if (!findLiveThreadById(db, id)) {
					return c.json({ error: "Thread not found" }, 404);
				}
				return c.json({ children: listChildThreadsByParentId(db, id) });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to list child threads", details: message }, 500);
			}
		})

		.get("/:id/status", (c) => {
			try {
				const { id } = c.req.param();

				const thread = findLiveThreadById(db, id);

				if (!thread) {
					return c.json(
						{
							error: "Thread not found",
						},
						404,
					);
				}

				// Check for forwarded status (delegated loops)
				const forwarded = statusForwardCache?.get(id);

				const runningTask = findRunningTaskIdForThread(db, id);

				const localLoopActive = activeLoops?.has(id) ?? false;
				const isActive =
					localLoopActive ||
					!!runningTask ||
					forwarded?.status === "thinking" ||
					forwarded?.status === "tool_call";

				// #391: the requested model (what the operator asked for) and the
				// serving model (what actually answered the latest ok turn) are
				// reported separately so a refusal substitute never masquerades as
				// the thread's model. `model` keeps its historical meaning. A database
				// without the metrics schema (no `turns` table) degrades to nulls.
				let latestOk: ReturnType<typeof findLatestOkTurnRouteByThread> = null;
				try {
					latestOk = findLatestOkTurnRouteByThread(db, id);
				} catch {
					latestOk = null;
				}
				const requestedModel =
					thread.model_hint ??
					latestOk?.substituted_from ??
					latestOk?.model_id ??
					defaultModel ??
					null;

				return c.json({
					active: isActive,
					state: forwarded?.status ?? (localLoopActive || runningTask ? "thinking" : null),
					detail: forwarded?.detail ?? null,
					tokens: forwarded?.tokens ?? 0,
					model: thread.model_hint ?? defaultModel ?? null,
					requested_model: requestedModel,
					serving_model: latestOk?.model_id ?? null,
					serving_route: latestOk?.route_id ?? null,
					substituted_from: latestOk?.substituted_from ?? null,
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json(
					{
						error: "Failed to get thread status",
						details: message,
					},
					500,
				);
			}
		})

		.get("/:id/cost", (c) => {
			try {
				const { id } = c.req.param();

				const thread = findLiveThreadById(db, id);

				if (!thread) {
					return c.json(
						{
							error: "Thread not found",
						},
						404,
					);
				}

				// Whole-life spend for this thread and the aux-agent threads it directly
				// spawned. SUM over zero rows is NULL — normalize to 0 so the client
				// never has to distinguish "no turns yet" from "spent nothing".
				const { total } = traceApiStep("web.api.threads.cost", () =>
					sumTurnCostByThreadAndDirectChildren(db, id),
				);

				return c.json({ cost_usd: total ?? 0 });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json(
					{
						error: "Failed to get thread cost",
						details: message,
					},
					500,
				);
			}
		})

		.get("/:id/context-debug", (c) => {
			try {
				const { id } = c.req.param();

				const rows = traceApiStep("web.api.threads.context_debug", () =>
					listContextDebugTurnsByThread(db, id),
				);

				const result = rows
					.map((row) => {
						try {
							return {
								turn_id: row.id,
								model_id: row.model_id,
								tokens_in: row.tokens_in,
								tokens_out: row.tokens_out,
								tokens_cache_read: row.tokens_cache_read,
								tokens_cache_write: row.tokens_cache_write,
								context_debug: JSON.parse(row.context_debug ?? ""),
								created_at: row.created_at,
							};
						} catch {
							// Skip turns with malformed context_debug JSON
							return null;
						}
					})
					.filter((r) => r !== null);

				return c.json(result);
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json(
					{
						error: "Failed to get context debug data",
						details: message,
					},
					500,
				);
			}
		});

	return app;
}
