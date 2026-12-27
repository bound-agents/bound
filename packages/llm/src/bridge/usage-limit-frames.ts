/**
 * Keeps the reset time of a usage limit that arrives inside an SSE stream (#979).
 *
 * The OpenAI SDK validates each frame against a schema without `resets_at` or
 * `resets_in_seconds`, so both are gone from the error it raises. It does keep
 * the message. This adds the reset to the message of such a frame, where
 * `mapError` reads it back. Every other line passes through unchanged.
 */

import { asRecord, errorObjectOf, findUsageLimitCode } from "../usage-limit";
import { findResetField } from "./errors";

function annotateLine(line: string): string {
	if (!line.startsWith("data:") || !/"resets?_/.test(line)) return line;
	let frame: unknown;
	try {
		frame = JSON.parse(line.slice("data:".length));
	} catch {
		return line;
	}
	const type = asRecord(frame)?.type;
	if (type !== "error" && type !== "response.failed") return line;
	const error = errorObjectOf(frame);
	if (typeof error?.message !== "string" || !findUsageLimitCode(frame)) return line;
	const resetsAt = findResetField(error, Date.now(), 0);
	if (resetsAt === undefined || Number.isNaN(new Date(resetsAt).getTime())) return line;
	error.message = `${error.message} (resets at ${new Date(resetsAt).toISOString()})`;
	return `data: ${JSON.stringify(frame)}${line.endsWith("\r") ? "\r" : ""}`;
}

function annotateLines(): TransformStream<string, string> {
	// Pieces of the line still being received, joined once it ends.
	let partial: string[] = [];
	return new TransformStream({
		transform(text, controller) {
			const end = text.lastIndexOf("\n");
			if (end === -1) {
				partial.push(text);
				return;
			}
			partial.push(text.slice(0, end));
			const lines = partial.join("").split("\n");
			partial = [text.slice(end + 1)];
			controller.enqueue(`${lines.map(annotateLine).join("\n")}\n`);
		},
		flush(controller) {
			const rest = partial.join("");
			if (rest) controller.enqueue(annotateLine(rest));
		},
	});
}

/** Wrap a fetch whose successful responses are SSE streams. */
export function withUsageLimitResets(baseFetch: typeof fetch): typeof fetch {
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		const response = await baseFetch(input, init);
		if (!response.ok || !response.body) return response;
		const body = response.body
			.pipeThrough(new TextDecoderStream() as unknown as TransformStream<Uint8Array, string>)
			.pipeThrough(annotateLines())
			.pipeThrough(new TextEncoderStream());
		return new Response(body as unknown as ReadableStream<Uint8Array>, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});
	}) as typeof fetch;
}
