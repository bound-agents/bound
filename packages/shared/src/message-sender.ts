/**
 * Sender identity for a `role: "user"` message, shared by the web UI and the
 * boundless TUI so both surfaces label the same row the same way (#258).
 *
 * A user-role row is not always the operator: in an auxiliary thread the main
 * agent writes its errand as a user-role message stamped `sender_role: "main"`
 * (the #201 sender-envelope role axis). Operator messages carry the display name
 * the intake site froze at send time in `user_name`; rows written before that
 * stamp existed fall back to the thread owner's `users.display_name`.
 *
 * A main-agent row (#339) carries the main agent's configured name in the same
 * `user_name` field, frozen at send time; rows written before the name was set
 * fall back to the live `agentName`, then to {@link DEFAULT_AGENT_SENDER_NAME}.
 */
export type UserMessageSender =
	/** The main agent speaking into an auxiliary conversation. */
	| { kind: "agent"; name: string }
	/** An operator. `name` is null when no identity is known — the surface shows its own default. */
	| { kind: "user"; name: string | null };

export interface ResolveUserMessageSenderInput {
	/** The message row's metadata bag: JSON text (DB/API form) or an already-parsed object. */
	metadata: string | Record<string, unknown> | null | undefined;
	/** The thread owner's `users.display_name`, used when the row carries no `user_name`. */
	userDisplayName?: string | null;
	/** The main agent's live configured name, for main-agent rows with no stamped `user_name`. Defaults to `"agent"`. */
	agentName?: string | null;
}

export const DEFAULT_AGENT_SENDER_NAME = "agent";

function parseMetadata(
	metadata: ResolveUserMessageSenderInput["metadata"],
): Record<string, unknown> | null {
	if (!metadata) return null;
	if (typeof metadata === "object") return metadata;
	try {
		const parsed: unknown = JSON.parse(metadata);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function nonEmpty(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function trimmedOrNull(value: string | null | undefined): string | null {
	const trimmed = typeof value === "string" ? value.trim() : "";
	return trimmed.length > 0 ? trimmed : null;
}

export function resolveUserMessageSender(input: ResolveUserMessageSenderInput): UserMessageSender {
	const bag = parseMetadata(input.metadata);
	if (bag?.sender_role === "main") {
		return {
			kind: "agent",
			name: nonEmpty(bag.user_name) ?? nonEmpty(input.agentName) ?? DEFAULT_AGENT_SENDER_NAME,
		};
	}
	return { kind: "user", name: nonEmpty(bag?.user_name) ?? nonEmpty(input.userDisplayName) };
}

export interface ResolveAssistantLabelInput {
	/** In an auxiliary thread, the aux identity's name (`ThreadDetail.auxAgentName`); null otherwise. */
	auxAgentName?: string | null;
	/** The main agent's configured name (`ThreadDetail.agentName`); null when unset. */
	agentName?: string | null;
}

/**
 * Header label for an assistant-authored row (#339). An aux thread's assistant
 * is the aux identity; any other thread's assistant is the main agent. Returns
 * null when no name applies, so each surface keeps its own default (`"Agent"`
 * on the web, `"agent"` in the TUI).
 */
export function resolveAssistantLabel({
	auxAgentName,
	agentName,
}: ResolveAssistantLabelInput): string | null {
	const aux = trimmedOrNull(auxAgentName);
	if (aux) return aux;
	return trimmedOrNull(agentName);
}
