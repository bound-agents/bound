export function mcpApprovalUnavailable(serverName: string, toolName: string): string {
	return `MCP tool "${serverName}/${toolName}" is listed in "confirm", but approval is not available in this context.`;
}

/** Operator tool controls applied to an MCP App's `tools/list` and `tools/call`. */
export interface McpAppToolControls {
	allowTools?: readonly string[];
	disabledTools?: ReadonlySet<string>;
}

/** Whether `name` passes `allow_tools` and per-tool disables. */
export function isMcpAppToolAllowed(
	name: string,
	controls: McpAppToolControls | undefined,
): boolean {
	if (controls?.allowTools && !controls.allowTools.includes(name)) return false;
	return !controls?.disabledTools?.has(name);
}

/**
 * Intersect `allow_tools` lists from several policy sources. An absent list
 * places no restriction; two present lists keep only the tools both allow, so
 * no source can widen another.
 */
export function intersectAllowTools(
	...lists: ReadonlyArray<readonly string[] | undefined>
): string[] | undefined {
	let out: string[] | undefined;
	for (const list of lists) {
		if (!list) continue;
		out = out ? out.filter((tool) => list.includes(tool)) : [...list];
	}
	return out;
}

function hasControls(controls: McpAppToolControls | undefined): boolean {
	return Boolean(controls?.allowTools || controls?.disabledTools?.size);
}

/** Whether any tool control applies, so MCP App responses must be filtered. */
export function mcpAppToolControlsApply(controls: McpAppToolControls | undefined): boolean {
	return hasControls(controls);
}

/** Inspect HTTP MCP App messages before relay or fetch. Forward the parsed form
 * so upstream parsers cannot interpret duplicate keys differently from the gate.
 * `filterResponses` is true when a tool control applies: every response then
 * passes through the tools/list filter, whatever this request asked, so a list
 * answered under another id or replayed through `Last-Event-ID` resumption is
 * filtered too. */
export function checkMcpAppRequestConfirmation(
	serverName: string,
	confirm: readonly string[] | undefined,
	body: Uint8Array<ArrayBuffer> | undefined,
	controls?: McpAppToolControls,
):
	| { body: Uint8Array<ArrayBuffer> | undefined; filterResponses: boolean }
	| { error: string; status: 400 | 403 } {
	const filterResponses = hasControls(controls);
	if (!body?.length || (!confirm?.length && !filterResponses)) {
		return { body, filterResponses };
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
		if (typeof message !== "object" || message === null || !("method" in message)) continue;
		if (message.method !== "tools/call") continue;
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
	return {
		body: new TextEncoder().encode(JSON.stringify(parsed)),
		filterResponses,
	};
}

/** Largest response or single SSE event the tools/list filter buffers. */
export const MCP_APP_LIST_FILTER_MAX_BYTES = 4 * 1024 * 1024;
/** Longest a response, or one incomplete SSE event, may stay buffered. */
export const MCP_APP_LIST_FILTER_MAX_MS = 30_000;

/** Text that could be a tool list a client would read. */
const CLAIMS_TOOLS = /tools/;

/**
 * Drop disallowed tools from every result carrying a `tools` field, whatever
 * its id: a response to a tools/list cannot be matched reliably by id (batches,
 * replays, id reuse), so every list is filtered. A `tools` that is not an array
 * becomes empty.
 */
function filterJsonRpcPayload(payload: unknown, controls: McpAppToolControls): unknown {
	const filterOne = (message: unknown): unknown => {
		if (typeof message !== "object" || message === null || !("result" in message)) return message;
		const result = message.result;
		if (typeof result !== "object" || result === null || !("tools" in result)) return message;
		const tools = Array.isArray(result.tools)
			? result.tools.filter(
					(tool: unknown) =>
						typeof tool === "object" &&
						tool !== null &&
						"name" in tool &&
						typeof tool.name === "string" &&
						isMcpAppToolAllowed(tool.name, controls),
				)
			: [];
		return { ...message, result: { ...result, tools } };
	};
	return Array.isArray(payload) ? payload.map(filterOne) : filterOne(payload);
}

/**
 * Filter one SSE event (lines already split on CR, LF or CRLF, no trailing
 * blank line). Data lines are joined as a client joins them. Returns the
 * rewritten event, or null to drop an event whose data mentions tools but is
 * not parseable JSON: it must not reach the App unfiltered.
 */
function filterSseEvent(event: string, controls: McpAppToolControls): string | null {
	const lines = event.split("\n");
	const isData = (line: string) => line === "data" || line.startsWith("data:");
	const dataLines = lines.filter(isData);
	if (dataLines.length === 0) return event;
	const data = dataLines.map((line) => line.slice(5).replace(/^ /, "")).join("\n");
	let parsed: unknown;
	try {
		parsed = JSON.parse(data);
	} catch {
		return CLAIMS_TOOLS.test(data) ? null : event;
	}
	const rewritten = `data: ${JSON.stringify(filterJsonRpcPayload(parsed, controls))}`;
	return [...lines.filter((line) => !isData(line)), rewritten].join("\n");
}

/** Strip a leading BOM and normalize CR, LF and CRLF line endings to LF. */
function normalizeSse(text: string): string {
	return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

/**
 * Apply `allow_tools` and per-tool disables to every tool list in a buffered
 * MCP App response body (`application/json` or `text/event-stream`). JSON that
 * does not parse but mentions tools is replaced by an empty body; an SSE event
 * like that is dropped. Other bodies pass through: a client cannot read tools
 * out of them either.
 */
export function filterMcpAppToolsListBody(
	text: string,
	contentType: string | null | undefined,
	controls: McpAppToolControls,
): string {
	if (!hasControls(controls)) return text;
	if (contentType?.toLowerCase().includes("text/event-stream")) {
		const out: string[] = [];
		for (const event of normalizeSse(text).split("\n\n")) {
			if (event === "") continue;
			const kept = filterSseEvent(event, controls);
			if (kept !== null) out.push(`${kept}\n\n`);
		}
		return out.join("");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
	} catch {
		return CLAIMS_TOOLS.test(text) ? "" : text;
	}
	return JSON.stringify(filterJsonRpcPayload(parsed, controls));
}

/**
 * Streaming SSE tools/list filter: each event is filtered and forwarded as soon
 * as its blank line arrives, so other responses keep streaming. Handles CR, LF
 * and CRLF line endings and a leading BOM. One event larger than `maxEventBytes`
 * UTF-8 bytes, or left incomplete for `maxEventMs`, errors the stream rather than
 * passing unfiltered. An unterminated final event is dropped, as a client would.
 */
export function createMcpAppToolsListSseFilter(
	controls: McpAppToolControls,
	limits: { maxEventBytes?: number; maxEventMs?: number } = {},
): TransformStream<Uint8Array, Uint8Array> {
	const maxBytes = limits.maxEventBytes ?? MCP_APP_LIST_FILTER_MAX_BYTES;
	const maxMs = limits.maxEventMs ?? MCP_APP_LIST_FILTER_MAX_MS;
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	let buffer = "";
	let carriageReturn = false;
	let first = true;
	let timer: ReturnType<typeof setTimeout> | null = null;
	const clear = () => {
		if (timer) clearTimeout(timer);
		timer = null;
	};
	return new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			let text = (carriageReturn ? "\r" : "") + decoder.decode(chunk, { stream: true });
			if (first && text.length > 0) {
				text = text.replace(/^\uFEFF/, "");
				first = false;
			}
			// A CR at the chunk edge may be the first half of CRLF.
			carriageReturn = text.endsWith("\r");
			if (carriageReturn) text = text.slice(0, -1);
			buffer += text.replace(/\r\n?/g, "\n");
			let at = buffer.indexOf("\n\n");
			while (at !== -1) {
				const event = buffer.slice(0, at);
				buffer = buffer.slice(at + 2);
				if (event !== "") {
					const kept = filterSseEvent(event, controls);
					if (kept !== null) controller.enqueue(encoder.encode(`${kept}\n\n`));
				}
				clear();
				at = buffer.indexOf("\n\n");
			}
			if (Buffer.byteLength(buffer, "utf8") > maxBytes) {
				clear();
				controller.error(new Error("MCP App SSE event exceeds the tools/list filter limit"));
				return;
			}
			if (buffer.length > 0 && !timer) {
				timer = setTimeout(() => {
					timer = null;
					controller.error(new Error("MCP App SSE event stayed incomplete too long"));
				}, maxMs);
			}
		},
		flush() {
			clear();
		},
	});
}

/**
 * Read a whole response body for filtering, bounded by size and time. Returns
 * null when the body is too large or too slow; the caller must then refuse it.
 */
export async function readMcpAppBodyBounded(
	body: ReadableStream<Uint8Array> | null,
	maxBytes: number = MCP_APP_LIST_FILTER_MAX_BYTES,
	maxMs: number = MCP_APP_LIST_FILTER_MAX_MS,
): Promise<string | null> {
	if (!body) return "";
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), maxMs);
	});
	try {
		for (;;) {
			const next = await Promise.race([reader.read(), timeout]);
			if (next === "timeout") return null;
			if (next.done) break;
			size += next.value.byteLength;
			if (size > maxBytes) return null;
			chunks.push(next.value);
		}
		return new TextDecoder().decode(Buffer.concat(chunks));
	} finally {
		clearTimeout(timer);
		reader.cancel().catch(() => {});
	}
}
