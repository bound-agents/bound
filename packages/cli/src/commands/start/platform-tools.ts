import { callerActingIdentities, cancelTask } from "@bound/agent";
import { findLiveThreadById } from "@bound/core";
import {
	type AgentConnectorToolContext,
	type ConnectorTaskCancel,
	type ConnectorToolContext,
	createConnectorTool,
	type PlatformMcpRegistry,
	type PlatformRegisteredTool,
} from "@bound/platforms";

/** A shared connector tool, or a factory that binds one to the calling thread. */
export type ConnectorToolSource =
	PlatformRegisteredTool | ((threadId: string) => PlatformRegisteredTool) | null;

/**
 * Per-thread connector tools for agent loops. Each tool acts as the calling
 * thread's owner, resolved with the same `callerActingIdentities` policy as
 * `notify` and `task`: operator and system threads keep system scope, any other
 * user acts only as themselves, and a thread with no live owner is refused.
 */
export function createThreadConnectorTools(
	ctx: Omit<AgentConnectorToolContext, "caller">,
	operatorUserId: string | undefined,
): (threadId: string) => PlatformRegisteredTool {
	return (threadId) =>
		createPlatformConnectorTool({
			...ctx,
			caller: {
				threadId,
				resolveActing: () => {
					const thread = findLiveThreadById(ctx.db, threadId);
					if (!thread?.user_id) return null;
					return {
						userId: thread.user_id,
						identities: callerActingIdentities(ctx.db, {
							threadUserId: thread.user_id,
							operatorUserId,
						}),
					};
				},
			},
		});
}

/**
 * The agent's cancel for a detached handle's task (#1053): the handle delete
 * commits with the cancel, the task stays deleted when the cancel is restored,
 * and a task detaching its own handle finishes its turn first.
 */
export function connectorTaskCancel(
	db: ConnectorToolContext["db"],
	siteId: string,
): ConnectorTaskCancel {
	return (taskId, { along, ownRun }) => {
		cancelTask(db, taskId, siteId, { deleteTask: true, along, afterRunHere: ownRun });
	};
}

/** Build the unified connector tool as a `kind: "platform"` registry entry. */
export function createPlatformConnectorTool(ctx: ConnectorToolContext): PlatformRegisteredTool {
	const tool = createConnectorTool(ctx);
	return {
		kind: "platform",
		toolDefinition: tool.toolDefinition,
		execute: tool.execute,
		idempotent: tool.idempotent,
		readOnly: tool.readOnly,
		resolveAnnotations: tool.resolveAnnotations,
	};
}

/**
 * Resolve platform tools for a thread.
 *
 * Event-task threads keep their connector-scoped server tools and also receive
 * the unified connector tool so they can detach a broken subscription. Ordinary
 * threads receive read-only platform tools plus the connector tool.
 */
export function resolvePlatformToolsForThread(
	registry: PlatformMcpRegistry,
	threadId: string,
	connectorSource: ConnectorToolSource,
): PlatformRegisteredTool[] {
	const connectorTool =
		typeof connectorSource === "function" ? connectorSource(threadId) : connectorSource;
	const scopedTools = registry.getToolsForThread(threadId);
	if (scopedTools.size > 0) {
		const tools = Array.from(scopedTools.values());
		if (connectorTool && !scopedTools.has(connectorTool.toolDefinition.function.name)) {
			tools.push(connectorTool);
		}
		return tools;
	}

	const tools = Array.from(registry.getReadOnlyPlatformTools().values());
	if (connectorTool) {
		tools.push(connectorTool);
	}
	return tools;
}
