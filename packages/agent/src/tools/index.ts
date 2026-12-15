import type { RegisteredTool, ToolContext } from "../types.js";
import { createAdvisoryTool } from "./advisory.js";
import { createArchiveTool } from "./archive.js";
import { createAuxTool } from "./auxiliary.js";
import { createCancelTool } from "./cancel.js";
import { createClusterinfoTool } from "./clusterinfo.js";
import { createDaemonTool } from "./daemon.js";
import { createLogsTool } from "./logs.js";
import { createMemoryTool } from "./memory.js";
import { createModelHintTool } from "./model-hint.js";
import { createNotifyTool } from "./notify.js";
import { createPurgeTool } from "./purge.js";
import { createQueryTool } from "./query.js";
import { createShowTool } from "./show.js";
import { createSkillTool } from "./skill.js";
import { createTaskTool } from "./task.js";
import { createWebFetchTool } from "./web-fetch.js";
import { createWebSearchTool } from "./web-search.js";
import { createYardTool } from "./yard.js";

export function createAgentTools(ctx: ToolContext): RegisteredTool[] {
	return [
		// Standalone (Phase 2)
		createTaskTool(ctx),
		createCancelTool(ctx),
		createQueryTool(ctx),
		createPurgeTool(ctx),
		createAdvisoryTool(ctx),
		createNotifyTool(ctx),
		createArchiveTool(ctx),
		createModelHintTool(ctx),
		createClusterinfoTool(ctx),
		createShowTool(ctx),
		createDaemonTool(ctx),
		// Read-only daemon log search on any host (#738)
		createLogsTool(ctx),
		// Grouped (Phase 3)
		createMemoryTool(ctx),
		createSkillTool(ctx),
		createAuxTool(ctx),
		// Yard (actionless QuickJS orchestration)
		createYardTool(ctx),
		// Web access (#169), read-only and gated by the network policy at call time
		createWebFetchTool(ctx),
		createWebSearchTool(ctx),
	];
}
