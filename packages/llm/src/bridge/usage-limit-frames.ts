/**
 * Keeps the limit code and reset time of an error inside an SSE stream (#979, #990).
 *
 * Each SDK validates a frame against a schema and drops the fields it does not
 * know: `resets_at` and `resets_in_seconds`, and a code beside the error object.
 * All of them keep the error's message, and its `type` (its `code` in
 * `response.failed`). This copies the code and the reset there, where `mapError`
 * reads them. Every other line passes through unchanged.
 */

import {
	asRecord,
	errorObjectOf,
	findUsageLimitCode,
	hasContextLengthCode,
	isLimitStatus,
	readErrorStatus,
	readLimitOpening,
} from "../usage-limit";
import { findResetField, STREAM_MARKER, STREAM_MARKER_HEADER } from "./errors";

/**
 * The types and codes the SDKs map to a status of their own, apart from limits.
 * `api_error`, `server_error` and names no SDK knows say nothing specific.
 */
const OTHER_CAUSE =
	/request_too_large|authentication|permission|not_found|^billing_error$|invalid|bad_request|context_length|overload|timeout/i;

/**
 * The error object of a frame every SDK reads as an error, or undefined. A frame
 * of another type, or with `choices`, may carry model output.
 */
function streamErrorOf(frame: unknown): Record<string, unknown> | undefined {
	const root = asRecord(frame);
	if (!root) return undefined;
	const isError =
		root.type === undefined
			? asRecord(root.error) !== undefined && root.choices === undefined
			: root.type === "error" || root.type === "response.failed";
	const error = isError ? errorObjectOf(root) : undefined;
	return typeof error?.message === "string" ? error : undefined;
}

/** The structured reset in the error object, else directly in the frame. */
function readReset(frame: Record<string, unknown>, error: Record<string, unknown>, now: number) {
	// Depth 3 is the deepest level read, so nothing nested beside the error counts.
	return findResetField(error, now, 0, false) ?? findResetField(frame, now, 3, false);
}

/** Add what the SDK would drop to `frame`. Returns whether anything changed. */
function annotateFrame(frame: Record<string, unknown>, error: Record<string, unknown>): boolean {
	let changed = false;
	const status = readErrorStatus(frame);
	if (hasContextLengthCode(frame)) return keepContextLength(frame, error);
	const namesOtherCause = [error.type, error.code].some((v) => OTHER_CAUSE.test(String(v)));
	// A code beside the error object gives way to what the error itself says.
	const readsTopLevel = !namesOtherCause && (status === undefined || isLimitStatus(status));
	const limit = findUsageLimitCode(frame, readsTopLevel);
	// Anthropic frames have no number. There the type decides the status, over any
	// code for `request_too_large` and over a throttle code for other named causes.
	const isAnthropic = frame.type === "error" && frame.sequence_number === undefined;
	if (isAnthropic && namesOtherCause) {
		if (error.type === "request_too_large" || limit?.kind === "throttle") return false;
	}
	if (limit && readsTopLevel && error !== frame) {
		const field = frame.type === "response.failed" ? "code" : "type";
		if (error[field] !== limit.code) {
			error[field] = limit.code;
			changed = true;
		}
	}
	const now = Date.now();
	const message = String(error.message);
	// The SDK keeps a reset in the message itself, so only other fields need copying.
	const resetsAt =
		readReset(frame, error, now) ??
		(limit && findResetField({ ...error, message: undefined }, now, 0));
	if (resetsAt === undefined || Number.isNaN(new Date(resetsAt).getTime())) return changed;
	const note = ` (resets at ${new Date(resetsAt).toISOString()})`;
	if (limit || (status !== undefined && isLimitStatus(status))) {
		error.message = message + note;
		return true;
	}
	// Without a code or status only the opening makes a limit, and `mapError`
	// reads a reset no further than the opening goes.
	const opening = status === undefined ? readLimitOpening(message + note) : undefined;
	if (opening === undefined || !readsTopLevel || rejectsRequest(frame, error)) return changed;
	const end = Math.min(opening.trimEnd().length, message.length);
	error.message = message.slice(0, end) + note + message.slice(end);
	return true;
}

/**
 * The SDK drops the type of a `response.failed` error. An oversized prompt named
 * there replaces a limit code, which would otherwise decide (#994).
 */
function keepContextLength(
	frame: Record<string, unknown>,
	error: Record<string, unknown>,
): boolean {
	if (frame.type !== "response.failed" || !findUsageLimitCode(frame)) return false;
	error.code = "context_length_exceeded";
	return true;
}

function rejectsRequest(frame: Record<string, unknown>, error: Record<string, unknown>): boolean {
	return [error.type, error.code, frame.code].some((v) =>
		/^(?:invalid|bad)_?request/i.test(String(v)),
	);
}

function annotateLine(line: string): string {
	// The key or type is unescaped only when it belongs to the frame itself.
	if (!line.includes('"error"') && !line.includes('"response.failed"')) return line;
	const field = /^\uFEFF?data:/.exec(line)?.[0];
	if (field === undefined) return line;
	try {
		const frame: unknown = JSON.parse(line.slice(field.length));
		const error = streamErrorOf(frame);
		if (!error || !annotateFrame(frame as Record<string, unknown>, error)) return line;
		return `${field} ${JSON.stringify(frame)}`;
	} catch {
		// Not JSON, or nested too deeply to read or print (#1022). It must not end the stream.
		return line;
	}
}

function annotateLines(): TransformStream<string, string> {
	// Pieces of the line still being received, joined once it ends.
	let partial: string[] = [];
	const annotate = (text: string) => text.replace(/[^\r\n]+/g, annotateLine);
	return new TransformStream({
		transform(text, controller) {
			// A line ends with LF, CR or CRLF. A CRLF may be split between two chunks.
			const end = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1;
			if (end === 0) {
				partial.push(text);
				return;
			}
			partial.push(text.slice(0, end));
			const lines = partial.join("");
			partial = [text.slice(end)];
			controller.enqueue(annotate(lines));
		},
		flush(controller) {
			const rest = partial.join("");
			if (rest) controller.enqueue(annotate(rest));
		},
	});
}

/** Drop a marker the provider sent itself. */
function withoutMarker(response: Response): Response {
	if (!response.headers.has(STREAM_MARKER_HEADER)) return response;
	const headers = new Headers(response.headers);
	headers.delete(STREAM_MARKER_HEADER);
	const { status, statusText } = response;
	return new Response(response.body, { status, statusText, headers });
}

/**
 * Wrap a fetch whose successful responses are SSE streams. Without `baseFetch`,
 * the global fetch at the time of each call is used.
 */
export function withUsageLimitResets(baseFetch?: typeof fetch): typeof fetch {
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		const response = await (baseFetch ?? globalThis.fetch)(input, init);
		if (!response.ok || !response.body) return withoutMarker(response);
		const decoder = new TextDecoderStream("utf-8", { ignoreBOM: true });
		const body = response.body
			.pipeThrough(decoder as unknown as TransformStream<Uint8Array, string>)
			.pipeThrough(annotateLines())
			.pipeThrough(new TextEncoderStream());
		const headers = new Headers(response.headers);
		headers.set(STREAM_MARKER_HEADER, STREAM_MARKER);
		return new Response(body as unknown as ReadableStream<Uint8Array>, {
			status: response.status,
			statusText: response.statusText,
			headers,
		});
	}) as typeof fetch;
}
