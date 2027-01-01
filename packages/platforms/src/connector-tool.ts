import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	drainExternalWakeErasures,
	findTaskById,
	insertRow,
	listFreshRemoteMcpEventServers,
	softDelete,
	withTx,
} from "@bound/core";
import type { ToolDefinition } from "@bound/llm";
import { type Logger, SYSTEM_TASK_OWNER } from "@bound/shared";
import { z } from "zod";
import {
	createConnectorHandle,
	getConnectorHandle,
	getConnectorHandlesByServer,
} from "./connector-handle.js";
import { connectorHandleId } from "./connector-handle-id.js";
import {
	type DeliveryMode,
	EVENTS_EXTENSION_ID,
	serverAdvertisesEvents,
} from "./events-protocol.js";
import type { PlatformMcpRegistry, RemotePlatformRequest } from "./mcp-registry.js";

/**
 * Return type for the connector tool factory.
 * Structurally compatible with RegisteredTool from @bound/agent.
 */
export interface ConnectorToolDef {
	kind: "builtin";
	toolDefinition: ToolDefinition;
	execute?: (input: Record<string, unknown>) => Promise<string>;
	/** Static idempotency hint (per agent retry policy). */
	idempotent?: boolean;
	/** Static read-only hint (per agent retry policy). */
	readOnly?: boolean;
	/** Per-action idempotency resolver — overrides static fields when set. */
	resolveAnnotations?: (args: Record<string, unknown>) => {
		idempotent?: boolean;
		readOnly?: boolean;
	};
}

/**
 * Context for the connector tool.
 */
/**
 * The identity a connector call acts as. `userId` owns any subscription the
 * call creates; `identities` are the owners whose subscriptions it may see or
 * detach. A caller whose identities include `SYSTEM_TASK_OWNER` (operator or
 * system work) creates system-owned subscriptions, as before.
 */
interface ConnectorActing {
	userId: string;
	identities: ReadonlySet<string>;
}

/** Resolves the calling thread's acting identity; null when it cannot be established. */
export interface ConnectorCaller {
	resolveActing(): ConnectorActing | null;
	/** The calling thread, so a task detaching its own handle can finish its turn (#1053). */
	threadId?: string;
}

/**
 * Cancels a handle's task through the agent's `cancelTask` (#1053), which
 * `@bound/platforms` cannot import. `along` holds the handle delete and must
 * commit with the cancel or not at all; `ownRun` says the caller is the task's
 * own run, which must finish its turn before the cancel lands. Throws when the
 * task may not be cancelled.
 */
export type ConnectorTaskCancel = (
	taskId: string,
	options: { along: () => void; ownRun: boolean },
) => void;

interface ConnectorToolBase {
	registry: PlatformMcpRegistry;
	db: Database;
	siteId: string;
	/** Proxies an MCP protocol request to a remote platform host via relay. */
	remotePlatformRequest?: RemotePlatformRequest;
	logger?: Logger;
}

/**
 * An agent-facing connector tool: it acts as the calling thread and must cancel
 * a detached handle's task through the agent (#1053). The type requires the
 * cancel, and `createConnectorTool` refuses a caller without one (#1055).
 */
export type AgentConnectorToolContext = ConnectorToolBase & {
	caller: ConnectorCaller;
	cancelTask: ConnectorTaskCancel;
};

/**
 * A trusted in-process connector tool (startup wiring, tests), which acts as
 * the system. Without `cancelTask`, detach soft-deletes the handle and task in
 * one transaction.
 */
export type TrustedConnectorToolContext = ConnectorToolBase & {
	caller?: undefined;
	cancelTask?: ConnectorTaskCancel;
};

export type ConnectorToolContext = AgentConnectorToolContext | TrustedConnectorToolContext;

const SYSTEM_ACTING: ConnectorActing = {
	userId: SYSTEM_TASK_OWNER,
	identities: new Set([SYSTEM_TASK_OWNER]),
};

function resolveActing(ctx: ConnectorToolContext): ConnectorActing | null {
	return ctx.caller ? ctx.caller.resolveActing() : SYSTEM_ACTING;
}

/** Owner of the subscription behind a handle; legacy or orphaned handles count as system-owned. */
function handleOwner(ctx: ConnectorToolContext, taskId: string | null): string {
	if (!taskId) return SYSTEM_TASK_OWNER;
	return findTaskById(ctx.db, taskId)?.owner_user_id ?? SYSTEM_TASK_OWNER;
}

/** Operator/system callers reach every subscription; anyone else only their own. */
function mayAccessHandle(
	ctx: ConnectorToolContext,
	acting: ConnectorActing,
	taskId: string | null,
): boolean {
	return (
		acting.identities.has(SYSTEM_TASK_OWNER) || acting.identities.has(handleOwner(ctx, taskId))
	);
}

/**
 * Zod schema for connector tool inputs — action-dispatcher pattern.
 */
const connectorSchema = z.object({
	action: z
		.enum(["list", "channels", "attach", "detach"])
		.describe(
			"Connector operation: list servers, list event channels, attach to event, detach from event",
		),
	server_name: z
		.string()
		.optional()
		.describe("Platform server name (required for channels, attach)"),
	event_name: z.string().optional().describe("Event type to subscribe to (required for attach)"),
	event_args: z
		.record(z.string(), z.unknown())
		.optional()
		.describe("Subscription filter parameters (required for attach, e.g. { channel_id: '123' })"),
	delivery_mode: z
		.enum(["push", "poll"])
		.optional()
		.describe(
			"Delivery mode for attach; must be one the event lists in `delivery` (default: push when offered)",
		),
	handle_id: z.string().optional().describe("Connector handle ID to detach (required for detach)"),
});

async function handleList(ctx: ConnectorToolContext): Promise<string> {
	const clusterServers = new Set<string>(ctx.registry.getServerNames());
	const rows = ctx.db
		.query("SELECT platforms FROM hosts WHERE deleted = 0 AND platforms IS NOT NULL")
		.all() as Array<{ platforms: string }>;
	for (const row of rows) {
		try {
			const platforms = JSON.parse(row.platforms) as string[];
			if (Array.isArray(platforms)) {
				for (const p of platforms) clusterServers.add(p);
			}
		} catch {
			ctx.logger?.warn("hosts.platforms is not valid JSON; skipping row for server discovery");
		}
	}
	const servers = Array.from(clusterServers);
	// External MCP servers (mcp.json / cluster-registered) that advertise the
	// Events extension, connected here or on a fresh peer.
	const eventServers = new Set<string>(ctx.registry.getExternalEventServerNames());
	for (const name of listFreshRemoteMcpEventServers(ctx.db, ctx.siteId)) eventServers.add(name);
	for (const name of servers) eventServers.delete(name);
	const lines: string[] = [];
	if (servers.length > 0) lines.push(`Connected platform servers: ${servers.join(", ")}`);
	if (eventServers.size > 0) {
		lines.push(`MCP servers with events: ${Array.from(eventServers).join(", ")}`);
	}
	return lines.length > 0 ? lines.join("\n") : "No platform servers connected.";
}

type EventListEntry = {
	name: string;
	description?: string;
	delivery?: string[];
	inputSchema?: Record<string, unknown>;
	payloadSchema?: Record<string, unknown>;
};

/**
 * Safety ceiling on `events/list` pages followed. It only stops a server whose
 * cursors never terminate; hitting it is reported in the tool output.
 */
const MAX_EVENT_LIST_PAGES = 50;

type EventListing = {
	events: EventListEntry[];
	/** Set when pagination stopped while the server still offered a `nextCursor`. */
	truncationNotice?: string;
};

/**
 * Fetches every page of a server's `events/list`, from the local registry
 * when this host runs the connector, else through the relay. Returns an error
 * string when the server is unreachable or does not advertise the Events
 * extension. A repeated cursor or the page ceiling stops pagination and sets
 * `truncationNotice`, so a partial event list is never presented as complete.
 */
async function listEvents(
	ctx: ConnectorToolContext,
	serverName: string,
): Promise<EventListing | string> {
	const client = ctx.registry.getClient(serverName);
	let request: (params: Record<string, unknown>) => Promise<unknown>;
	if (client) {
		if (!serverAdvertisesEvents(client)) {
			return `Error: server '${serverName}' does not advertise the ${EVENTS_EXTENSION_ID} extension`;
		}
		// MCP SDK client.request() requires a real Zod v4 schema (with `_zod`)
		// as the second arg; the SDK's safeParse falls back to v3 when `_zod`
		// is missing and crashes if the value isn't a Zod schema at all.
		// Use a permissive passthrough schema to accept any response shape.
		// See e028985 for the relay-processor sibling fix.
		request = (params) =>
			client.request({ method: "events/list", params }, z.object({}).passthrough());
	} else if (ctx.remotePlatformRequest) {
		const remote = ctx.remotePlatformRequest;
		request = (params) => remote(serverName, "events/list", params);
	} else {
		return `Error: server '${serverName}' not found locally and no remote relay configured`;
	}

	const events: EventListEntry[] = [];
	const seenCursors = new Set<string>();
	let cursor: string | undefined;
	for (let page = 1; ; page++) {
		const result = (await request(cursor === undefined ? {} : { cursor })) as {
			events?: EventListEntry[];
			nextCursor?: string;
		};
		events.push(...(result.events ?? []));
		const next = result.nextCursor;
		if (!next) return { events };
		if (seenCursors.has(next)) {
			const truncationNotice = `[events/list for '${serverName}' truncated: server repeated cursor '${next}' after ${page} page(s); ${events.length} event(s) listed, more may exist]`;
			ctx.logger?.warn(truncationNotice);
			return { events, truncationNotice };
		}
		if (page >= MAX_EVENT_LIST_PAGES) {
			const truncationNotice = `[events/list for '${serverName}' truncated: stopped after ${MAX_EVENT_LIST_PAGES} pages with nextCursor still present; ${events.length} event(s) listed, more may exist]`;
			ctx.logger?.warn(truncationNotice);
			return { events, truncationNotice };
		}
		seenCursors.add(next);
		cursor = next;
	}
}

async function handleChannels(
	ctx: ConnectorToolContext,
	input: z.infer<typeof connectorSchema>,
): Promise<string> {
	if (!input.server_name) {
		return "Error: server_name is required for the 'channels' action";
	}

	const serverName = input.server_name;

	const listed = await listEvents(ctx, serverName);
	if (typeof listed === "string") return listed;
	const eventsResult = listed;

	// Annotate with existing bindings, grouped by event_name. Each event
	// gets the full list of bound handles (id + event_args + delivery_mode
	// + task_id + created_at) so the caller can see which specific argument
	// sets are bound — important for events like Discord message.received
	// where the event itself is meaningless without channel_id, and where
	// multiple bindings can coexist on the same event with different args.
	// (connector_handles is synced, so this works on any host.)
	const acting = resolveActing(ctx);
	const existingHandles = acting
		? getConnectorHandlesByServer(ctx.db, serverName).filter((h) =>
				mayAccessHandle(ctx, acting, h.task_id),
			)
		: [];
	const handlesByEvent = new Map<
		string,
		Array<{
			id: string;
			event_args: unknown;
			delivery_mode: string;
			task_id: string | null;
			created_at: string;
		}>
	>();
	for (const h of existingHandles) {
		let parsedArgs: unknown;
		try {
			parsedArgs = JSON.parse(h.event_args);
		} catch {
			// Preserve the raw string so the binding is still surfaced even
			// if event_args is corrupt — the caller can still detach it.
			parsedArgs = h.event_args;
		}
		const list = handlesByEvent.get(h.event_name) ?? [];
		list.push({
			id: h.id,
			event_args: parsedArgs,
			delivery_mode: h.delivery_mode,
			task_id: h.task_id,
			created_at: h.created_at,
		});
		handlesByEvent.set(h.event_name, list);
	}

	const annotated = eventsResult.events.map((evt) => ({
		...evt,
		bindings: handlesByEvent.get(evt.name) ?? [],
	}));

	const body = JSON.stringify(annotated, null, 2);
	return eventsResult.truncationNotice ? `${body}\n${eventsResult.truncationNotice}` : body;
}

/**
 * Handler for the "attach" action — bind to a platform event stream.
 */
async function handleAttach(
	ctx: ConnectorToolContext,
	input: z.infer<typeof connectorSchema>,
): Promise<string> {
	if (!input.server_name) {
		return "Error: server_name is required for the 'attach' action";
	}
	if (!input.event_name) {
		return "Error: event_name is required for the 'attach' action";
	}
	if (!input.event_args) {
		return "Error: event_args is required for the 'attach' action";
	}

	const acting = resolveActing(ctx);
	if (!acting) {
		return "Error: attach refused: the calling thread's owner could not be established";
	}
	// Operator and system callers keep system-owned subscriptions; anyone else
	// owns their own, so its deliveries run with that user's scope.
	const ownerUserId = acting.identities.has(SYSTEM_TASK_OWNER) ? SYSTEM_TASK_OWNER : acting.userId;

	const serverName = input.server_name;
	const eventName = input.event_name;
	const eventArgs = input.event_args;

	// A non-operator's handle id folds in the owner, so two users can hold the
	// same subscription side by side; a hit here is always the caller's own
	// (or, for operator/system callers, the system-owned one).
	const handleId = connectorHandleId(serverName, eventName, eventArgs, ownerUserId);
	const existing = getConnectorHandle(ctx.db, handleId);
	if (existing) {
		return `Error: subscription already exists for (${serverName}, ${eventName}, ${JSON.stringify(eventArgs)}). Handle ID: ${handleId}`;
	}

	// Pick the delivery mode from the event type's advertised `delivery` list.
	const listed = await listEvents(ctx, serverName);
	if (typeof listed === "string") return listed;
	const descriptor = listed.events.find((e) => e.name === eventName);
	if (!descriptor) {
		const notice = listed.truncationNotice ? ` ${listed.truncationNotice}` : "";
		return `Error: server '${serverName}' offers no event named '${eventName}'${notice}`;
	}
	const offered = (descriptor.delivery ?? []).filter(
		(m): m is DeliveryMode => m === "push" || m === "poll",
	);
	const deliveryMode: DeliveryMode | undefined =
		input.delivery_mode ?? (offered.includes("push") ? "push" : offered[0]);
	if (!deliveryMode || !offered.includes(deliveryMode)) {
		return `Error: ${serverName}:${eventName} does not offer ${input.delivery_mode ?? "push or poll"} delivery; allowed modes: ${offered.length > 0 ? offered.join(", ") : "none"}`;
	}

	// 1. Create thread for the event task (history retention enabled)
	const threadId = randomUUID();
	const now = new Date().toISOString();
	insertRow(
		ctx.db,
		"threads",
		{
			id: threadId,
			user_id: ownerUserId,
			interface: "platform",
			host_origin: ctx.siteId,
			color: 0,
			title: `${serverName}:${eventName}`,
			summary: null,
			summary_through: null,
			summary_model_id: null,
			extracted_through: null,
			created_at: now,
			last_message_at: now,
			modified_at: now,
			deleted: 0,
			model_hint: null,
		},
		ctx.siteId,
	);

	// 2. Create event task linked to thread
	// Use per-handle trigger_spec so only THIS task wakes when THIS handle delivers
	const taskId = randomUUID();
	insertRow(
		ctx.db,
		"tasks",
		{
			id: taskId,
			type: "event",
			status: "pending",
			trigger_spec: `connector:event:${handleId}`,
			payload: JSON.stringify({ handle_id: handleId, server_name: serverName }),
			created_at: now,
			created_by: ownerUserId === SYSTEM_TASK_OWNER ? "system" : ctx.siteId,
			thread_id: threadId,
			origin_thread_id: null,
			owner_user_id: ownerUserId,
			claimed_by: null,
			claimed_at: null,
			lease_id: null,
			next_run_at: null,
			last_run_at: null,
			run_count: 0,
			max_runs: null,
			requires: null,
			model_hint: null,
			no_history: 0, // retain conversation history
			inject_mode: "results",
			depends_on: null,
			require_success: 0,
			alert_threshold: 5,
			consecutive_failures: 0,
			event_depth: 0,
			no_quiescence: 0,
			allow_fallback: 0,
			system_prompt_addition: null,
			heartbeat_at: null,
			result: null,
			error: null,
			modified_at: now,
			deleted: 0,
		},
		ctx.siteId,
	);

	// 3. Create connector handle with task link
	createConnectorHandle(ctx.db, ctx.siteId, {
		serverName,
		eventName,
		eventArgs,
		deliveryMode,
		taskId,
		ownerUserId,
	});

	// 4. Activate the subscription on the platform leader.
	// If we ARE the leader (local client exists for this server), activate immediately.
	// Otherwise, the handle syncs to the leader via changelog and the
	// connector:handle_synced event triggers activation there.
	if (ctx.registry.getClient(serverName)) {
		const handle = getConnectorHandle(ctx.db, handleId);
		if (handle) {
			try {
				await ctx.registry.activateSubscription(handle);
			} catch (err) {
				// The connector permanently rejected the subscription (e.g. the
				// Discord bot can't view the channel). Roll back the thread, task,
				// and handle we just created so nothing looks bound when it will
				// never deliver, and report the reason instead of a false success.
				// Transient stream failures never reach here — the registry only
				// rethrows subscription-rejected errors (InvalidParams, NotFound,
				// Forbidden, Unsupported).
				softDelete(ctx.db, "connector_handles", handleId, ctx.siteId);
				softDelete(ctx.db, "tasks", taskId, ctx.siteId);
				softDelete(ctx.db, "threads", threadId, ctx.siteId);
				drainExternalWakeErasures(ctx.db, ctx.siteId);
				const reason = err instanceof Error ? err.message : String(err);
				return `Error: subscription rejected for (${serverName}, ${eventName}, ${JSON.stringify(eventArgs)}): ${reason}`;
			}
		}
	}

	return `Attached: created handle ${handleId}, task ${taskId}, thread ${threadId} for ${serverName}:${eventName}`;
}

/**
 * Handler for the "detach" action — unbind from a platform event stream.
 */
async function handleDetach(
	ctx: ConnectorToolContext,
	input: z.infer<typeof connectorSchema>,
): Promise<string> {
	if (!input.handle_id) {
		return "Error: handle_id is required for the 'detach' action";
	}

	const handleId = input.handle_id;

	const acting = resolveActing(ctx);
	if (!acting) {
		return "Error: detach refused: the calling thread's owner could not be established";
	}
	// A handle the caller may not reach reads exactly like a missing one, so
	// detach never confirms that another user's subscription exists. Detach
	// cancels the handle's task, so an agent caller needs the same standing as
	// `cancel`: the task's owner must be an identity it acts for (#891). An
	// operator sees every handle but detaches only system and own ones.
	const handle = getConnectorHandle(ctx.db, handleId);
	const mayDetach =
		handle !== null &&
		(ctx.caller === undefined || acting.identities.has(handleOwner(ctx, handle.task_id)));
	if (!handle || !mayDetach) {
		return `Error: handle '${handleId}' not found`;
	}

	// 1. Delete the handle and cancel its task in one commit. The cancel stops a
	// run on this host at once, a run elsewhere at its next heartbeat, and is
	// restored, still deleted, if the running host overturns it (#1053). A task
	// detaching its own handle finishes its turn first.
	const detach = () => softDelete(ctx.db, "connector_handles", handleId, ctx.siteId);
	const taskId = handle.task_id;
	try {
		if (taskId && ctx.cancelTask) {
			const ownRun =
				ctx.caller?.threadId !== undefined &&
				findTaskById(ctx.db, taskId)?.thread_id === ctx.caller.threadId;
			ctx.cancelTask(taskId, { along: detach, ownRun });
		} else {
			withTx(ctx.db, () => {
				detach();
				if (taskId) softDelete(ctx.db, "tasks", taskId, ctx.siteId);
			});
		}
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		return `Error: detach of handle '${handleId}' failed, nothing changed: ${reason}`;
	}

	// 2. Stop the local subscription if this host runs it. Other hosts stop
	// theirs when the tombstoned handle syncs (or on their next reconnect).
	ctx.registry.stopSubscription(handleId);

	return `Detached: handle ${handleId} (${handle.server_name}:${handle.event_name}) soft-deleted and task ${taskId ?? "none"} cancelled`;
}

/**
 * Creates a unified connector tool with action-dispatcher pattern.
 * Replaces the 4 individual dispatcher tool factories.
 *
 * Actions:
 * - list: Show all connected platform servers (local + cluster-wide)
 * - channels: Show available events from a server, annotated with the list
 *   of bound handles per event (handle id, event_args, delivery_mode,
 *   task_id, created_at)
 * - attach: Create connector handle, event task, and thread; activate subscription
 * - detach: Delete the handle and cancel its task
 */
export function createConnectorTool(ctx: ConnectorToolContext): ConnectorToolDef {
	if (ctx.caller && !ctx.cancelTask) {
		throw new Error("An agent-facing connector tool needs cancelTask (#1055)");
	}
	const { $schema: _, ...parameters } = z.toJSONSchema(connectorSchema) as Record<string, unknown>;

	return {
		kind: "builtin",
		toolDefinition: {
			type: "function",
			function: {
				name: "connector",
				description:
					"Manage platform event subscriptions. Actions: list (show servers), channels (show events), attach (subscribe), detach (unsubscribe).",
				parameters,
			},
		},
		// Per-action idempotency:
		// - list/channels: pure read of the platform registry / events list.
		// - attach: creates a connector handle keyed on (server, event, args).
		//   Re-running with the same args produces "subscription already
		//   exists"; final state is the same. Idempotent.
		// - detach: soft-deletes a handle by id. Already-deleted is reported
		//   as "handle not found"; final state is the same. Idempotent.
		resolveAnnotations: (args: Record<string, unknown>) => {
			switch (args.action) {
				case "list":
				case "channels":
					return { idempotent: true, readOnly: true };
				case "attach":
				case "detach":
					return { idempotent: true, readOnly: false };
				default:
					return {};
			}
		},
		execute: async (raw: Record<string, unknown>) => {
			const result = connectorSchema.safeParse(raw);
			if (!result.success) {
				const issues = result.error.issues
					.map((i) => `${i.path.join(".")}: ${i.message}`)
					.join("; ");
				return `Error: invalid parameters for "connector": ${issues}`;
			}
			const input = result.data;

			switch (input.action) {
				case "list":
					return handleList(ctx);
				case "channels":
					return handleChannels(ctx, input);
				case "attach":
					return handleAttach(ctx, input);
				case "detach":
					return handleDetach(ctx, input);
				default: {
					const _exhaustive: never = input.action;
					return "Error: unknown action";
				}
			}
		},
	};
}
