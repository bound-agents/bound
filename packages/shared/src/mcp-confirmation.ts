export function mcpApprovalUnavailable(serverName: string, toolName: string): string {
	return `MCP tool "${serverName}/${toolName}" is listed in "confirm", but approval is not available in this context.`;
}

/** Inspect HTTP MCP App messages before relay or fetch. Forward the parsed form
 * so upstream parsers cannot interpret duplicate keys differently from the gate. */
export function checkMcpAppRequestConfirmation(
	serverName: string,
	confirm: readonly string[] | undefined,
	body: Uint8Array<ArrayBuffer> | undefined,
	controls?: { allowTools?: readonly string[]; disabledTools?: ReadonlySet<string> },
): { body: Uint8Array<ArrayBuffer> | undefined } | { error: string; status: 400 | 403 } {
	if (
		!body?.length ||
		(!confirm?.length && !controls?.allowTools && !controls?.disabledTools?.size)
	) {
		return { body };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
	} catch {
		return {
			status: 400,
			error: "Cannot check MCP tool policy: expected a JSON request body.",
		};
	}
	const messages: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
	for (const message of messages) {
		if (
			typeof message !== "object" ||
			message === null ||
			!("method" in message) ||
			message.method !== "tools/call"
		)
			continue;
		const params = "params" in message ? message.params : undefined;
		if (
			typeof params !== "object" ||
			params === null ||
			!("name" in params) ||
			typeof params.name !== "string"
		) {
			return {
				status: 400,
				error: "Cannot check MCP tool policy: tools/call requires a string name.",
			};
		}
		if (confirm?.includes(params.name)) {
			return { status: 403, error: mcpApprovalUnavailable(serverName, params.name) };
		}
		if (controls?.allowTools && !controls.allowTools.includes(params.name)) {
			return {
				status: 403,
				error: `MCP tool "${serverName}/${params.name}" is not listed in "allow_tools".`,
			};
		}
		if (controls?.disabledTools?.has(params.name)) {
			return { status: 403, error: `MCP tool "${serverName}/${params.name}" is disabled.` };
		}
	}
	return { body: new TextEncoder().encode(JSON.stringify(parsed)) };
}
