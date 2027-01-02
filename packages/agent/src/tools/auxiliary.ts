import { randomUUID } from "node:crypto";
import {
	auxPlaceholderText,
	enqueueMessage,
	failureText,
	findActiveAgentByName,
	findAgentByNameIncludingRetired,
	findThreadUserAndInterfaceById,
	insertMessageRow,
	insertRow,
	listAgentsForToolView,
	updateRow,
	writeMessageMetadata,
} from "@bound/core";
import { type Agent, REASONING_EFFORT_LEVELS } from "@bound/shared";
import { z } from "zod";
import { extractAssistantText } from "../agent-loop-utils";
import { loadAgentName } from "../agent-name";
import { resolveThreadSatelliteUserId } from "../satellite-principal";
import type {
	DeferredToolResult,
	RegisteredTool,
	ToolContext,
	ToolResultWithMetadata,
} from "../types";
import {
	AUX_DISPATCH_REASON_KEY,
	AUX_DISPATCH_REJECTED_KEY,
	AUX_LOOP_ABORTED_KEY,
} from "./aux-dispatch-rejection";
import {
	currentAuxDispatchSignal,
	inAuxThreadHookScope,
	notifyAuxThreadCreated,
} from "./aux-thread-hook";
import { defineToolSchema } from "./tool-schema";

/**
 * Auxiliary-agent identity management (#201), define/list/retire slice.
 *
 * An auxiliary agent is a durable, named identity with its own memory namespace;
 * each invocation is ephemeral. Definitions are persona-scoped, not
 * use-case-scoped: the persona says who the aux IS (temperament, working style,
 * standing habits), not which job it does — the job arrives per-invocation in
 * `instructions` once the invoke slice lands. This slice covers only the CRUD
 * over identities; invoke/send/cancel (the nested loop) follow.
 *
 * Everything rides one action-dispatcher tool in the house style of
 * memory/task/advisory. Dispatch is a STRICT discriminated union: each action's
 * required fields are validated up front, so a param that belongs to another
 * action can never silently steer the wrong branch (the advisory
 * create-branch-shadowing bug is the cautionary tale).
 */

/** Aux name shares the skill-name grammar: lowercase alphanumeric, hyphens between segments. */
const AUX_NAME_REGEX = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_AUX_NAME_LENGTH = 64;
const MAX_PERSONA_LENGTH = 8192;

const auxSchema = z.object({
	action: z
		.enum(["define", "update", "retire", "list", "invoke"])
		.describe("Auxiliary-agent operation to perform"),
	name: z.string().optional().describe("Identity name (for define, update, retire, invoke)"),
	persona: z
		.string()
		.optional()
		.describe(
			"Who the aux IS — temperament, working style, standing habits. NOT a job description, NOT the main persona (for define; optional for update).",
		),
	tools: z
		.array(z.string())
		.optional()
		.describe(
			"Allowlisted tool names — a subset of the toolset where the aux runs. Omit for unrestricted (structural denials still apply). The allowlist also scopes the dispatching client session's tools: an aux invoked from a boundless thread gets `boundless_shell` / `boundless_processes` only if they are listed (or the list is omitted), and its context names any session tools the list withheld. (for define / update)",
		),
	model_hint: z
		.string()
		.optional()
		.describe(
			"Default model for this identity (for define / update). Use a logical model name or a cluster role/alias as listed in <stable-context> (e.g. `gpt-6-astra`, `opus`) — it routes across every host and provider serving that model. A provider-specific backend id pins one route and loses failover; use one only when debugging that route.",
		),
	instructions: z
		.string()
		.optional()
		.describe(
			"The errand to run — what the aux should do this invocation. Arrives as a user-role message with sender_role='main' (and the main agent's configured name, when set, as the sender) in the aux thread. (for invoke)",
		),
	model: z
		.string()
		.optional()
		.describe(
			"Override the definition's model_hint for this invocation only (for invoke). Same rule: a logical model name or role/alias, not a provider-specific backend id.",
		),
	effort: z
		.enum(REASONING_EFFORT_LEVELS)
		.optional()
		.describe(
			"Reasoning effort for this invocation only (for invoke). Overrides the cluster's routing.model_efforts entry and the backend's static effort; the executing host still clamps it to what the model supports.",
		),
	background: z
		.boolean()
		.optional()
		.describe(
			"Run the auxiliary agent in the background without blocking the current loop. Only valid for 'invoke' action. The tool returns immediately with a placeholder; the real result arrives when the aux agent completes. (for invoke)",
		),
});

type AuxInput = z.infer<typeof auxSchema>;

export function createAuxTool(ctx: ToolContext): RegisteredTool {
	const toolSchema = defineToolSchema(
		"aux",
		"Manage auxiliary-agent identities: define, update, retire, list, or invoke. An auxiliary agent is a durable, persona-scoped identity with its own memory namespace, invoked to handle side errands without dragging the main agent's context or identity along. The persona says who it IS, not what it's for. Before defining a new identity or writing a long invocation, activate the `aux-agents` skill — it carries the persona-vs-errand doctrine, roster design by role, and the overprompting smell that means an identity is missing.",
		auxSchema,
	);

	return {
		kind: "builtin",
		toolDefinition: toolSchema.definition,
		resolveAnnotations: (args: Record<string, unknown>) => {
			switch (args.action) {
				case "list":
					return { idempotent: true, readOnly: true };
				case "define":
				case "update":
				case "retire":
					// Each converges to the same final state on replay: define by
					// deterministic name-keyed check, update/retire by LWW on the row.
					return { idempotent: true, readOnly: false };
				case "invoke":
					// Not idempotent — each invocation creates a new thread.
					return { idempotent: false, readOnly: false };
				default:
					return {};
			}
		},
		execute: async (
			raw: Record<string, unknown>,
			callId?: string,
		): Promise<string | DeferredToolResult | ToolResultWithMetadata> => {
			const parsed = toolSchema.safeParse(raw);
			if (!parsed.ok) return parsed.error;
			const input = parsed.value;

			try {
				switch (input.action) {
					case "define":
						return handleDefine(ctx, input);
					case "update":
						return handleUpdate(ctx, input);
					case "retire":
						return handleRetire(ctx, input);
					case "invoke":
						return await handleInvoke(ctx, input, callId);
					case "list":
						return handleList(ctx);
					default:
						return `Error: Invalid action '${input.action}'. Valid actions: define, update, retire, list, invoke`;
				}
			} catch (error) {
				return `Error: ${error instanceof Error ? error.message : String(error)}`;
			}
		},
	};
}

/** Validate the name against the shared grammar + length. Returns an error string, or null when valid. */
function validateName(name: string): string | null {
	if (!AUX_NAME_REGEX.test(name)) {
		return `Error: Invalid aux name '${name}': must match ^[a-z0-9]+(-[a-z0-9]+)*$ (lowercase alphanumeric, hyphens allowed between segments)`;
	}
	if (name.length > MAX_AUX_NAME_LENGTH) {
		return `Error: aux name '${name}' exceeds maximum length of ${MAX_AUX_NAME_LENGTH} characters`;
	}
	return null;
}

function validatePersona(persona: string): string | null {
	if (persona.trim().length === 0) {
		return "Error: 'persona' must be non-empty";
	}
	if (persona.length > MAX_PERSONA_LENGTH) {
		return `Error: 'persona' exceeds maximum length of ${MAX_PERSONA_LENGTH} characters`;
	}
	return null;
}

function handleDefine(ctx: ToolContext, input: AuxInput): string {
	if (!input.name) return "Error: 'name' is required for define action";
	if (input.persona === undefined) return "Error: 'persona' is required for define action";

	const nameErr = validateName(input.name);
	if (nameErr) return nameErr;
	const personaErr = validatePersona(input.persona);
	if (personaErr) return personaErr;

	// Reuse an existing active identity rather than mint a near-duplicate:
	// identity sprawl is worse than tool sprawl, since every duplicate splits a
	// memory namespace. `define` on an existing active name is refused; the
	// caller should `update` it or pick a distinct name.
	const existing = findActiveAgentByName(ctx.db, input.name);
	if (existing) {
		return `Error: an active auxiliary agent named '${input.name}' already exists. Use action 'update' to change its persona/tools/model, or choose a different name.`;
	}

	const now = new Date().toISOString();
	const row: Agent = {
		id: randomUUID(),
		name: input.name,
		persona: input.persona,
		tools: input.tools ? JSON.stringify(input.tools) : null,
		model_hint: input.model_hint ?? null,
		retired_at: null,
		created_by_thread: ctx.threadId ?? null,
		created_at: now,
		modified_at: now,
		deleted: 0,
	};
	insertRow(ctx.db, "agents", row, ctx.siteId);

	return `Defined auxiliary agent '${input.name}'. Its memory namespace is now scoped to this identity; invoke it to hand off an errand (the use case rides in the invocation's instructions, not the persona).`;
}

function handleUpdate(ctx: ToolContext, input: AuxInput): string {
	if (!input.name) return "Error: 'name' is required for update action";

	const nameErr = validateName(input.name);
	if (nameErr) return nameErr;

	// Update resolves against the active (non-retired, non-deleted) identity:
	// changing a retired identity's persona would be surprising. To bring a
	// retired identity back, that's a distinct un-retire path (not this slice).
	const existing = findActiveAgentByName(ctx.db, input.name);
	if (!existing) {
		return `Error: no active auxiliary agent named '${input.name}'. Use action 'define' to create it, or 'list' to see existing identities.`;
	}

	const updates: Partial<Agent> = {};
	if (input.persona !== undefined) {
		const personaErr = validatePersona(input.persona);
		if (personaErr) return personaErr;
		updates.persona = input.persona;
	}
	if (input.tools !== undefined) {
		updates.tools = JSON.stringify(input.tools);
	}
	if (input.model_hint !== undefined) {
		updates.model_hint = input.model_hint;
	}

	if (Object.keys(updates).length === 0) {
		return "Error: update requires at least one of 'persona', 'tools', or 'model_hint'.";
	}

	updates.modified_at = new Date().toISOString();
	updateRow(ctx.db, "agents", existing.id, updates, ctx.siteId);

	const changed = Object.keys(updates)
		.filter((k) => k !== "modified_at")
		.join(", ");
	return `Updated auxiliary agent '${input.name}' (${changed}). Everything it has learned carries over — the change applies to the next invocation; any in-flight turn finishes on the definition it started with.`;
}

function handleRetire(ctx: ToolContext, input: AuxInput): string {
	if (!input.name) return "Error: 'name' is required for retire action";

	const nameErr = validateName(input.name);
	if (nameErr) return nameErr;

	// Retire is domain state, NOT deletion: set retired_at so the identity
	// drops from list/invoke, but its memory namespace stays readable to the
	// main agent. We look it up including-retired so retiring an
	// already-retired identity is an idempotent no-op message, not an error.
	const existing = findAgentByNameIncludingRetired(ctx.db, input.name);
	if (!existing) {
		return `Error: no auxiliary agent named '${input.name}' to retire.`;
	}
	if (existing.retired_at) {
		return `Auxiliary agent '${input.name}' is already retired; nothing to do. Its memory namespace remains readable.`;
	}

	const now = new Date().toISOString();
	updateRow(ctx.db, "agents", existing.id, { retired_at: now, modified_at: now }, ctx.siteId);

	return `Retired auxiliary agent '${input.name}'. It is gone from list/invoke; its memory namespace stays readable to you. Any open conversations archive; a later define under the same name starts a fresh identity.`;
}

function handleList(ctx: ToolContext): string {
	const rows = listAgentsForToolView(ctx.db);
	if (rows.length === 0) {
		return "No auxiliary agents defined. Use action 'define' to create one.";
	}

	const lines: string[] = [];
	lines.push("NAME             MODEL           PERSONA");
	lines.push("-".repeat(80));
	for (const row of rows) {
		const name = row.name.padEnd(16);
		const model = (row.model_hint ?? "(default)").slice(0, 15).padEnd(15);
		const persona = row.persona.replace(/\s+/g, " ").slice(0, 60);
		lines.push(`${name} ${model} ${persona}`);
	}
	return lines.join("\n");
}

/**
 * #201 Car B: create the child thread + seed the instructions.
 *
 * The thread carries agent_id (the aux identity) and parent_thread_id (the
 * dispatching thread). The instructions arrive as a user-role message with
 * sender_role='main' in metadata — the envelope role axis from step zero —
 * plus the main agent's configured name (#339) as `user_name`, when set.
 *
 * interface='aux' is descriptive only: it must NOT join CLIENT_TOOL_INTERFACES
 * (which gate boundless client-tool relays). Behavioral code identifies aux
 * threads by `agent_id IS NOT NULL`, never by interface.
 *
 * Car C (the nested loop execution) wires the actual agent loop over this
 * thread and blocks for the result. Until then, invoke creates + seeds the
 * thread and returns the handle.
 */
async function handleInvoke(
	ctx: ToolContext,
	input: AuxInput,
	callId?: string,
): Promise<string | DeferredToolResult | ToolResultWithMetadata> {
	if (!input.name) return "Error: 'name' is required for invoke action";
	if (!input.instructions) return "Error: 'instructions' is required for invoke action";

	const nameErr = validateName(input.name);
	if (nameErr) return nameErr;

	// The identity must exist and be active (non-retired).
	const agent = findActiveAgentByName(ctx.db, input.name);
	if (!agent) {
		return `Error: no active auxiliary agent named '${input.name}'. Use action 'define' to create it, or 'list' to see existing identities.`;
	}

	// Resolve the owning human from the parent thread. The aux thread inherits
	// the same user_id so ownership cascades naturally (archive/delete on the
	// parent cascades to children).
	if (!ctx.threadId) {
		return "Error: invoke requires a parent thread context (ctx.threadId is undefined)";
	}
	const parentThreadId = ctx.threadId;
	const parentInfo = findThreadUserAndInterfaceById(ctx.db, ctx.threadId);
	if (!parentInfo) {
		return `Error: parent thread '${ctx.threadId}' not found`;
	}

	const now = new Date().toISOString();
	const threadId = randomUUID();
	const messageId = randomUUID();

	// Create the child thread with the aux identity and parent linkage.
	insertRow(
		ctx.db,
		"threads",
		{
			id: threadId,
			user_id: parentInfo.user_id,
			interface: "aux",
			host_origin: ctx.siteId,
			color: 0,
			title: `aux: ${input.name}`,
			summary: null,
			summary_through: null,
			summary_model_id: null,
			extracted_through: null,
			created_at: now,
			last_message_at: now,
			modified_at: now,
			deleted: 0,
			model_hint: input.model ?? agent.model_hint ?? null,
			agent_id: agent.id,
			parent_thread_id: ctx.threadId,
		},
		ctx.siteId,
	);

	// Seed the instructions as a user-role message with sender_role='main'.
	// The #201 sender-envelope role axis stamps this as a main→aux dispatch,
	// distinguishable from user→aux messages (which carry sender_role='user').
	//
	// #339: the main agent's configured name rides as `user_name`, the field the
	// annotator renders as `from="..."` and the #258 resolver reads. It is
	// stamped once at insert and never rewritten, so a later rename leaves older
	// envelopes byte-stable (and an unset name renders exactly as before).
	//
	// #76: a background invocation additionally stamps the parent correlation
	// (parent thread + placeholder call_id) on the seed. The correlation lives on
	// durable state — never in this process's memory — so whichever process
	// finishes the run (this one, or the next daemon after a restart) knows
	// exactly which placeholder to resolve.
	const agentName = loadAgentName(ctx.db);
	const seedMetadata: Record<string, unknown> = {
		sender_role: "main",
		...(agentName ? { user_name: agentName } : {}),
		// The invocation effort rides the durable seed so a background run (or
		// its post-restart recovery) applies the same value the caller asked for.
		...(input.effort !== undefined ? { effort: input.effort } : {}),
		// #1110: the user whose satellites the errand reaches, fixed now. A background errand
		// outlives the parent's turn, and a connector parent's next batch may come from someone
		// else. Null pins nobody; an aux parent passes on its own pin.
		satellite_principal: resolveThreadSatelliteUserId(ctx.db, parentThreadId),
	};
	if (input.background && callId) {
		seedMetadata.background_parent = {
			thread_id: parentThreadId,
			call_id: callId,
			agent_name: input.name,
		};
	}
	// #1082: a foreground errand runs nested in the parent's turn, which stores its result only
	// after the whole batch. The correlation lets boot recovery rerun the errand, or deliver its
	// stored report, when a restart ends that turn first. A Yard program that awaits the errand
	// dies with the restart too, so its errands are never recovered.
	// An errand's parent must be a main thread: an aux thread's own loop never takes the held
	// notification recovery would leave there.
	const recoverable =
		!input.background &&
		callId !== undefined &&
		!!ctx.auxLoopRunner &&
		!ctx.agentId &&
		!inAuxThreadHookScope();
	if (recoverable) {
		seedMetadata.foreground_parent = {
			thread_id: parentThreadId,
			call_id: callId,
			agent_name: input.name,
		};
	}
	// The child now exists durably. Surface this before the synchronous nested
	// loop blocks the parent so subscribed UIs can render a live invocation card.
	ctx.eventBus.emit("aux:started", {
		thread_id: threadId,
		parent_thread_id: parentThreadId,
		agent_name: input.name,
		...(callId ? { call_id: callId } : {}),
		...(input.background ? { background: true } : {}),
	});
	// A synchronous caller awaiting this invoke (Yard) learns the child thread
	// now rather than from the resolved result, so it can link the live run (#479).
	if (!input.background) notifyAuxThreadCreated(threadId);

	insertMessageRow(
		ctx.db,
		{
			id: messageId,
			thread_id: threadId,
			role: "user",
			content: input.instructions,
			model_id: null,
			tool_name: null,
			created_at: now,
			modified_at: now,
			host_origin: ctx.siteId,
			deleted: 0,
			exit_code: null,
			metadata: JSON.stringify(seedMetadata),
		},
		ctx.siteId,
	);

	// Background mode (#76): durable, dispatcher-owned execution. The original
	// shape fired an untracked in-process promise, which died with the process
	// and stranded the parent's placeholder forever. Instead, the seed message is
	// enqueued through the dispatch spool and the thread handed to the server
	// dispatcher, which recognizes the correlation stamped on the seed, runs an
	// AuxAgentLoop over the child thread, and resolves the placeholder on
	// completion. Restart recovery is the ordinary dispatch machinery: bootstrap
	// resets interrupted entries to pending; recovery re-dispatches the thread.
	if (input.background && callId) {
		enqueueMessage(ctx.db, messageId, threadId);
		ctx.eventBus.emit("notify:enqueued", { thread_id: threadId });
		// aux_thread on the placeholder row's metadata links the parent's
		// tool_result to the child thread for the web chat card. It survives
		// resolution: resolveDeferredToolResult drops only the `background`
		// marker and preserves sibling keys.
		return {
			deferred: true,
			description: auxPlaceholderText(input.name, threadId),
			metadata: { aux_thread: threadId },
		};
	}

	// Synchronous mode: execute the nested loop and block for the result.
	if (ctx.auxLoopRunner) {
		const allowlistedTools = agent.tools ? (JSON.parse(agent.tools) as string[]) : null;
		// #558: a Yard caller's tree signal (root deadline, parent abort, run
		// teardown) rides into the nested loop alongside the parent's own.
		const dispatchSignal = currentAuxDispatchSignal();
		let outcome: ToolResultWithMetadata;
		try {
			let result: Awaited<ReturnType<NonNullable<ToolContext["auxLoopRunner"]>>>;
			try {
				result = await ctx.auxLoopRunner({
					threadId,
					agentId: agent.id,
					persona: agent.persona,
					modelHint: input.model ?? agent.model_hint ?? null,
					...(input.effort !== undefined && { effort: input.effort }),
					allowlistedTools,
					instructions: input.instructions,
					userId: parentInfo.user_id,
					parentThreadId: ctx.threadId,
					seedMessageId: messageId,
					...(dispatchSignal ? { abortSignal: dispatchSignal } : {}),
				});
			} catch (error) {
				// A throw while the turn is being stopped (shutdown, cancel) leaves the seed open:
				// recovery reruns the errand, or drops it when a cancel notice names the parent.
				// Any other throw is a finished errand. The parent stores it as an error, and if a
				// restart ends the turn first, recovery delivers this report once instead of a rerun.
				const stopping = ctx.abortSignal?.aborted === true || dispatchSignal?.aborted === true;
				if (recoverable && !stopping) {
					const text = error instanceof Error ? error.message : String(error);
					settleForegroundSeed(ctx, messageId, {
						foreground_report: {
							content: `Error: auxiliary agent '${input.name}' failed: ${text}`,
							is_error: true,
						},
					});
				}
				throw error;
			}
			// aux_thread rides the persisted tool_result row's metadata bag — the
			// web chat view reads it to render the inline card linking to the aux
			// thread (which is excluded from the thread directory, so that card is
			// its only door). Metadata, not a content trailer: the LLM-visible
			// content stays the summary alone.
			if (result.rejected) {
				// Starts with "Error:" so a direct call reads as a failure (#295).
				// The typed metadata marker tells Yard the rejection is fatal for
				// the whole run, so it never keys on the message text (#316).
				const reason = result.error ?? result.summary.replace(/^Error:\s*/, "");
				outcome = {
					content: `Error: auxiliary agent '${input.name}' was not started: ${reason}`,
					metadata: {
						aux_thread: threadId,
						[AUX_DISPATCH_REJECTED_KEY]: true,
						[AUX_DISPATCH_REASON_KEY]: reason,
					},
				};
			} else if (result.aborted) {
				// The parent loop was cancelled mid-errand. Every later aux in the
				// same Yard tree would abort the same way, so the typed marker tells
				// Yard to end the run instead of settling it as a catchable error.
				// No report is stored: an abort at shutdown is what recovery reruns (#1082).
				// A stopped external turn may have run (#1085): its report is stored, so
				// recovery delivers it instead of running the errand again.
				const reason = result.error ?? "parent loop was aborted";
				const content = `Error: auxiliary agent '${input.name}' was aborted: ${reason}`;
				if (recoverable && result.mayHaveRun === true) {
					settleForegroundSeed(
						ctx,
						messageId,
						{ foreground_report: { content, is_error: true } },
						result.settle,
					);
				} else settleForegroundSeed(ctx, messageId, null, result.settle);
				return {
					content,
					metadata: {
						aux_thread: threadId,
						[AUX_LOOP_ABORTED_KEY]: true,
						[AUX_DISPATCH_REASON_KEY]: reason,
					},
				};
			} else if (result.error !== undefined) {
				// "Error:" gives the result a failing exit code, and makes Yard reject
				// the effect as a catchable error (#973).
				const ending = result.notStarted ? "did not start" : "completed with error";
				outcome = {
					content: `Error: auxiliary agent '${input.name}' ${ending}: ${failureText(result.error)}`,
					metadata: { aux_thread: threadId },
				};
			} else {
				outcome = {
					content: extractAssistantText(result.summary),
					metadata: { aux_thread: threadId },
				};
			}
			// #1082: the errand is finished. If a restart ends the parent's turn before it stores
			// the batch, recovery delivers this report instead of running the errand again.
			if (recoverable) {
				const content =
					typeof outcome.content === "string"
						? outcome.content
						: extractAssistantText(JSON.stringify(outcome.content));
				settleForegroundSeed(
					ctx,
					messageId,
					{ foreground_report: { content, is_error: content.startsWith("Error:") } },
					result.settle,
				);
			} else settleForegroundSeed(ctx, messageId, null, result.settle);
			return outcome;
		} finally {
			ctx.eventBus.emit("aux:completed", {
				thread_id: threadId,
				parent_thread_id: parentThreadId,
				...(callId ? { call_id: callId } : {}),
			});
		}
	}

	return `Invoked auxiliary agent '${input.name}' — thread ${threadId} created and seeded with instructions. Agent ID: ${agent.id}. Parent: ${ctx.threadId}. Loop runner not available — thread is ready for manual execution.`;
}

/**
 * Record how a foreground errand ended on its seed (#1082), inside `settle` when the run had an
 * external turn (#1085 S5f): the report and the mark or retire share one write, so a failed
 * write marks nothing. Null entries: nothing to store, the turn is still ended. A failed write
 * only loses recovery.
 */
function settleForegroundSeed(
	ctx: ToolContext,
	seedMessageId: string,
	entries: Record<string, unknown> | null,
	settle?: (write: () => void) => void,
): void {
	if (!entries && !settle) return;
	const write = () => {
		if (entries) writeMessageMetadata(ctx.db, seedMessageId, entries, ctx.siteId);
	};
	try {
		if (settle) settle(write);
		else write();
	} catch (error) {
		ctx.logger.warn("[aux] Could not record a foreground errand's outcome on its seed", {
			seedMessageId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}
