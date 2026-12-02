/**
 * Runtime reasoning-effort resolution on the executing host
 * (2026-11-21-model-routing.md §5.6).
 *
 * The host that runs the provider request reads the synced
 * `routing.default_effort` / `routing.model_efforts` rows from its own replica
 * on every inference, so an operator edit takes effect on the next request
 * without a restart. Precedence:
 *
 *   explicit invocation > logical-model override > cluster default >
 *   static `model_backends` effort.
 *
 * The router then applies the per-backend reasoning gates (tool-thinking and
 * non-reasoning suppression, ladder clamp) to the winning value.
 */

import type { Database } from "bun:sqlite";
import { findClusterConfigValueByKey } from "@bound/core";
import type { ModelRouter } from "@bound/llm";
import {
	type ClusterEffortConfig,
	parseClusterEffortConfig,
	ROUTING_DEFAULT_EFFORT_KEY,
	ROUTING_MODEL_EFFORTS_KEY,
	resolveRequestedEffort,
} from "@bound/shared";

/** Per-request effort inputs above the cluster rows. */
export interface EffortRequest {
	/** Per-invocation effort (aux invoke, Yard `infer()`, relay payload). */
	explicit?: string;
}

/** Read the two synced effort rows from this host's replica. */
function readClusterEffortConfig(db: Database): ClusterEffortConfig {
	return parseClusterEffortConfig(
		findClusterConfigValueByKey(db, ROUTING_DEFAULT_EFFORT_KEY)?.value,
		findClusterConfigValueByKey(db, ROUTING_MODEL_EFFORTS_KEY)?.value,
	);
}

/**
 * The effort to send for `backendId` on this host, or undefined when nothing
 * is configured at any level (or the backend's reasoning gates suppress it).
 */
export function resolveRuntimeEffort(
	db: Database,
	modelRouter: ModelRouter,
	backendId: string,
	request?: EffortRequest,
): string | undefined {
	const requested = resolveRequestedEffort({
		explicit: request?.explicit,
		logicalModel: modelRouter.getLogicalModel(backendId),
		cluster: readClusterEffortConfig(db),
	});
	return modelRouter.getEffort(backendId, requested?.effort);
}
