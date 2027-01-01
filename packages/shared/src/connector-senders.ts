/**
 * Who sent a connector event batch (#1110). A platform connector reports the
 * author of each event (`author.id` for messages, `user.id` for slash commands
 * and context-menu actions). The scheduler stamps the senders of a folded batch
 * on its wakeup row, and a spoke stamps the sender of each event it forwards to
 * the hub on the message it writes, under `metadata.connector_senders`.
 *
 * An event with no identifiable author records `id: ""`, which maps to no user.
 */
export interface ConnectorSender {
	/** Connector server name; the key under `allowlist.users.<name>.platforms`. */
	platform: string;
	/** Platform user id, or "" when the event named no author. */
	id: string;
}

/** The platform user id that authored one connector event, or "" when it names none. */
export function connectorEventSenderId(data: unknown): string {
	if (data === null || typeof data !== "object" || Array.isArray(data)) return "";
	const event = data as Record<string, unknown>;
	for (const key of ["author", "user"]) {
		const who = event[key];
		if (who && typeof who === "object" && !Array.isArray(who)) {
			const id = (who as Record<string, unknown>).id;
			if (typeof id === "string" && id.length > 0) return id;
			if (typeof id === "number" && Number.isFinite(id)) return String(id);
		}
	}
	return "";
}

/**
 * Senders of a stored connector event batch: a JSON array of event data
 * objects (the `connector_intake` payload and relayed message content shape).
 * A payload that is not such an array yields one unidentified sender, so it
 * can never widen access.
 */
export function connectorBatchSenders(platform: string, payload: string): ConnectorSender[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(payload);
	} catch {
		return [{ platform, id: "" }];
	}
	const events = Array.isArray(parsed) ? parsed : [parsed];
	if (events.length === 0) return [{ platform, id: "" }];
	return events.map((data) => ({ platform, id: connectorEventSenderId(data) }));
}

/** `metadata.connector_senders` as stored, or null when absent or malformed. */
export function parseConnectorSenders(raw: unknown): ConnectorSender[] | null {
	let value = raw;
	if (typeof value === "string") {
		try {
			value = JSON.parse(value);
		} catch {
			return null;
		}
	}
	if (!Array.isArray(value)) return null;
	return value.map((entry) => {
		const e = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
		return {
			platform: typeof e.platform === "string" ? e.platform : "",
			id: typeof e.id === "string" ? e.id : "",
		};
	});
}
