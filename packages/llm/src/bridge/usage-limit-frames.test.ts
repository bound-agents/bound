import { describe, expect, it } from "bun:test";
import { withUsageLimitResets } from "./usage-limit-frames";

const encoder = new TextEncoder();

/** Send `pieces` through the reader and return what the SDK would receive. */
async function through(pieces: Uint8Array[]): Promise<string> {
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const piece of pieces) controller.enqueue(piece);
			controller.close();
		},
	});
	const wrapped = withUsageLimitResets((async () => new Response(body)) as unknown as typeof fetch);
	const bytes = await (await wrapped("https://provider.test")).arrayBuffer();
	return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

function split(text: string, size: number): Uint8Array[] {
	const bytes = encoder.encode(text);
	const pieces: Uint8Array[] = [];
	for (let i = 0; i < bytes.length; i += size) pieces.push(bytes.slice(i, i + size));
	return pieces;
}

const limit = { code: "usage_limit_reached", resets_in_seconds: 7200 };
const quoted = JSON.stringify({ ...limit, error: { message: "Slow down" } });

// Nothing here is an error frame with a limit, so every byte must pass.
const untouched = [
	": keep-alive",
	"event: error",
	`data: {"choices":[{"delta":{"content":${JSON.stringify(quoted)}}}]}`,
	`data: {"choices":[],"code":"usage_limit_reached","error":{"message":"Größe 😀"}}`,
	`data: {"type":"response.output_text.delta","delta":"x","code":"usage_limit_reached","error":{"message":"m"}}`,
	`data:   {"error": {"message": "Bad  input", "code":  1.0}}`,
	`data: {"error":{"message":${JSON.stringify(quoted)}}}`,
	`data: ${quoted.slice(0, -4)}`,
	`data: {"error":"Usage limit reached","code":"usage_limit_reached"}`,
	"data: [DONE]",
];

describe("the limit frame reader (#990)", () => {
	describe.each(["\n", "\r\n", "\r"])("with the line ending %j", (eol) => {
		it.each([1, 2, 3, 7, 64, 100_000])("passes other lines through in pieces of %i", async (n) => {
			for (const start of ["", "\uFEFF"]) {
				for (const end of ["", eol, eol + eol]) {
					const text = start + untouched.join(eol + eol) + end;
					expect(await through(split(text, n))).toBe(text);
				}
			}
		});

		it.each([1, 2, 3, 7, 64, 100_000])("changes only the limit in pieces of %i", async (n) => {
			const before = untouched.join(eol + eol) + eol + eol;
			const text = `${before}data: ${quoted}${eol}${eol}data: [DONE]${eol}${eol}`;
			const received = await through(split(text, n));
			expect(received.startsWith(before)).toBe(true);
			const [frame, ...rest] = received.slice(before.length).split(eol);
			expect(rest).toEqual(["", "data: [DONE]", "", ""]);
			const { error, ...top } = JSON.parse((frame ?? "").slice("data: ".length));
			expect(top).toEqual(limit);
			expect(error.type).toBe("usage_limit_reached");
			expect(error.message).toMatch(/^Slow down \(resets at \d{4}-.*Z\)$/);
		});

		it("does not hold back a finished event", async () => {
			let send: ReadableStreamDefaultController<Uint8Array> | undefined;
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					send = controller;
				},
			});
			const wrapped = withUsageLimitResets(
				(async () => new Response(body)) as unknown as typeof fetch,
			);
			const reader = (await wrapped("https://provider.test")).body?.getReader();
			for (const line of untouched) {
				// The source stays open, so a held event would never arrive.
				send?.enqueue(encoder.encode(line + eol + eol));
				const { value } = (await reader?.read()) ?? {};
				expect(new TextDecoder().decode(value)).toBe(line + eol + eol);
			}
			await reader?.cancel();
		});
	});

	it("leaves an HTTP error body alone", async () => {
		const response = new Response(`data: ${quoted}\n\n`, { status: 500 });
		const wrapped = withUsageLimitResets((async () => response) as unknown as typeof fetch);
		expect(await wrapped("https://provider.test")).toBe(response);
	});

	it("removes a marker the provider sent with an unwrapped response", async () => {
		const headers = { "x-bound-stream": "1", "retry-after": "5" };
		for (const [body, status] of [
			["No", 500],
			[null, 204],
		] as const) {
			const wrapped = withUsageLimitResets(
				(async () => new Response(body, { status, headers })) as unknown as typeof fetch,
			);
			const response = await wrapped("https://provider.test");
			expect(response.headers.has("x-bound-stream")).toBe(false);
			expect(response.headers.get("retry-after")).toBe("5");
			expect(response.status).toBe(status);
			expect(await response.text()).toBe(body ?? "");
		}
	});
});
