import type { Database } from "bun:sqlite";
import {
	findFirstMessageContentByThreadAndRole,
	findThreadTitleById,
	updateRow,
} from "@bound/core";
import type { LLMBackend } from "@bound/llm";
import type { Result, TypedEventEmitter } from "@bound/shared";

/**
 * Extract a human-readable title from a JSON task payload.
 * Returns null if the content isn't a recognized JSON payload.
 */
function titleFromPayload(content: string): string | null {
	if (!content.startsWith("{")) return null;
	try {
		const payload = JSON.parse(content) as Record<string, unknown>;
		// Try common fields in priority order
		const description =
			(typeof payload.topic === "string" && payload.topic) ||
			(typeof payload.instructions === "string" && payload.instructions) ||
			(typeof payload.prompt === "string" && payload.prompt) ||
			(typeof payload.task === "string" && payload.task);
		if (!description) return null;

		const type = typeof payload.type === "string" ? payload.type : "task";
		const label = type.replace(/_/g, " ");

		// Take the first sentence or clause, cap at 70 chars to leave room for label
		let desc = description.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
		if (desc.length > 70) {
			desc = `${desc.substring(0, 67).trimEnd()}...`;
		}
		return `[${label}] ${desc}`;
	} catch {
		return null;
	}
}

/**
 * Build a fallback title from raw message content.
 * Tries JSON payload extraction first, then truncates at a word boundary.
 */
function fallbackTitleFromContent(content: string): string {
	const payloadTitle = titleFromPayload(content);
	if (payloadTitle) return payloadTitle;

	// Sanitize newlines/whitespace (same treatment as the LLM path)
	let text = content.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();

	// Truncate at word boundary before 50 chars
	if (text.length > 50) {
		const cut = text.substring(0, 50);
		const lastSpace = cut.lastIndexOf(" ");
		text = lastSpace > 10 ? `${cut.substring(0, lastSpace)}...` : `${cut}...`;
	}

	return text;
}

/**
 * Generate and store a thread title once. When `eventBus` is given, a stored
 * title (LLM or fallback) is announced as `thread:updated` (#540) so open web
 * views refresh without a reload.
 */
export async function generateThreadTitle(
	db: Database,
	threadId: string,
	llmBackend: LLMBackend,
	siteId: string,
	eventBus?: TypedEventEmitter,
): Promise<Result<string, Error>> {
	const storeTitle = (title: string): void => {
		updateRow(db, "threads", threadId, { title }, siteId);
		eventBus?.emit("thread:updated", { thread_id: threadId, title });
	};
	try {
		// Check if thread already has a title (at-most-once guarantee)
		const thread = findThreadTitleById(db, threadId);

		if (thread?.title) {
			// Title already exists, return early
			return { ok: true, value: thread.title };
		}

		// Get the first user message
		const firstUserMessage = findFirstMessageContentByThreadAndRole(db, threadId, "user");

		// Get the first assistant response
		const firstAssistantMessage = findFirstMessageContentByThreadAndRole(db, threadId, "assistant");

		if (!firstUserMessage) {
			return {
				ok: false,
				error: new Error("No user message found to generate title from"),
			};
		}

		// Build a prompt for title generation
		const prompt = `Generate a short, single-line title (5-10 words) for this conversation. Describe what the user asked about, not the response. No markdown, no quotes, no punctuation at the start. Return ONLY the title text on one line.

User: ${firstUserMessage.content}
${firstAssistantMessage ? `Assistant: ${firstAssistantMessage.content}` : ""}`;

		// Call the LLM to generate title
		const chunks: string[] = [];
		for await (const chunk of llmBackend.chat({
			threadId,
			messages: [
				{
					role: "user",
					content: prompt,
				},
			],
			max_tokens: 100,
		})) {
			if (chunk.type === "text") {
				chunks.push(chunk.content);
			}
		}

		let title = chunks.join("").trim();

		// Sanitize: collapse to single line, strip markdown headers and leading punctuation
		title = title
			.replace(/\r?\n/g, " ") // newlines → spaces
			.replace(/\s+/g, " ") // collapse whitespace
			.replace(/^[#*_>-]+\s*/, "") // strip leading markdown syntax
			.replace(/^["']+|["']+$/g, "") // strip wrapping quotes
			.trim();

		// Cap title length — LLMs sometimes return verbose multi-sentence "titles"
		if (title.length > 80) {
			title = `${title.substring(0, 77).trimEnd()}...`;
		}

		// Fallback per spec R-E17: use first 50 chars of user message if LLM returned empty
		if (!title) {
			title = fallbackTitleFromContent(firstUserMessage.content);
		}

		// Drop a title whose input was redacted while it was being written (#909)
		const unchanged = (role: string, input: { content: string } | null) =>
			input === null ||
			findFirstMessageContentByThreadAndRole(db, threadId, role)?.content === input.content;
		if (!unchanged("user", firstUserMessage) || !unchanged("assistant", firstAssistantMessage)) {
			return { ok: false, error: new Error("Title input changed while the title was generated") };
		}

		// Store the generated title
		storeTitle(title);

		return { ok: true, value: title };
	} catch (error) {
		// Fallback per spec R-E17: on failure, use first 50 chars of user's first message
		try {
			const fallbackMsg = findFirstMessageContentByThreadAndRole(db, threadId, "user");

			if (fallbackMsg) {
				const fallbackTitle = fallbackTitleFromContent(fallbackMsg.content);
				storeTitle(fallbackTitle);
				return { ok: true, value: fallbackTitle };
			}
		} catch {
			// If even the fallback fails, just return the original error
		}

		return {
			ok: false,
			error: error instanceof Error ? error : new Error("Unknown error"),
		};
	}
}
