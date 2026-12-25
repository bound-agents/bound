import { BOUND_NAMESPACE, deterministicUUID, SYSTEM_TASK_OWNER } from "@bound/shared";
import stableStringify from "json-stable-stringify";

/**
 * Generates a deterministic ID for a connector handle from its identity tuple.
 * Same inputs always produce the same UUID, regardless of key ordering in event_args.
 *
 * A system-owned subscription (no `ownerUserId`, or `SYSTEM_TASK_OWNER`) keeps
 * the id derived from (server, event, args) alone. A user-owned subscription
 * folds the owner into the key, so two users subscribing to the same event each
 * get their own handle and neither id reveals the other's subscription.
 */
export function connectorHandleId(
	serverName: string,
	eventName: string,
	eventArgs: Record<string, unknown>,
	ownerUserId?: string,
): string {
	const identity: Record<string, unknown> = {
		server: serverName,
		event: eventName,
		args: eventArgs,
	};
	if (ownerUserId && ownerUserId !== SYSTEM_TASK_OWNER) identity.owner = ownerUserId;
	const key = stableStringify(identity);
	// stableStringify returns string, typescript just doesn't infer it properly
	return deterministicUUID(BOUND_NAMESPACE, key as string);
}
