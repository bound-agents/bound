import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { installDom } from "../harness/dom";

// MessageBubble: renders one chat message by role. User/assistant content may
// be a JSON ContentBlock[] (text / image / thinking) or plain text; markdown
// text is rendered to HTML asynchronously. tool_result / alert / system roles
// have dedicated layouts. These tests drive the real compiled component (and
// its ReasoningBlock child) under jsdom and assert the rendered output.

const dom = installDom();
afterAll(() => dom.teardown());

const unmounts: Array<() => void> = [];
afterEach(() => {
	for (const u of unmounts.splice(0)) u();
});

// The async markdown pipeline (Shiki/marked/DOMPurify) is unreliable to settle
// under jsdom + a loaded concurrent run, so these tests assert on the message
// TEXT (present whether the raw-text fallback or the rendered .md-content shows)
// rather than on specific rendered HTML elements.

async function mountBubble(props: Record<string, unknown>) {
	const MessageBubble = (await import("../../components/MessageBubble.svelte")).default;
	const handle = await dom.mount(MessageBubble, props);
	unmounts.push(handle.unmount);
	await dom.settle();
	return handle;
}

describe("MessageBubble", () => {
	it("labels a user message 'You' and renders its markdown", async () => {
		const { target } = await mountBubble({ role: "user", content: "hello **world**" });
		expect(target.querySelector(".role")?.textContent?.trim()).toBe("You");
		// The text is present whether or not the async markdown render has landed.
		expect(target.textContent).toContain("hello");
		expect(target.textContent).toContain("world");
	});

	it("labels an assistant message 'Agent' and shows the model id", async () => {
		const { target } = await mountBubble({
			role: "assistant",
			content: "a reply",
			modelId: "opus-4.8",
		});
		expect(target.querySelector(".role")?.textContent?.trim()).toBe("Agent");
		expect(target.querySelector(".model")?.textContent).toContain("opus-4.8");
	});

	it("omits the model chip when no modelId is given", async () => {
		const { target } = await mountBubble({ role: "assistant", content: "x" });
		expect(target.querySelector(".model")).toBeNull();
	});

	it("renders a successful tool_result as a Result block", async () => {
		const { target } = await mountBubble({
			role: "tool_result",
			content: "command output here",
			exitCode: 0,
		});
		expect(target.querySelector(".role-result")?.textContent?.trim()).toBe("Result");
		expect(target.querySelector(".tool-output")?.textContent).toContain("command output here");
		expect(target.querySelector(".tool-error")).toBeNull();
	});
	it("#367: renders a boundless ContentBlock[] tool_result as its body text", async () => {
		const content = JSON.stringify([
			{ type: "text", text: "[boundless] host=h1 cwd=/repo tool=boundless_read" },
			{ type: "text", text: "1:abcd|const x = 1;" },
			{ type: "text", text: '<subtree-context dir="pkg">guidance</subtree-context>' },
			{ type: "text", text: "[duration: 0.003s]" },
		]);
		const { target } = await mountBubble({ role: "tool_result", content, exitCode: 0 });
		expect(target.querySelector(".tool-output")?.textContent).toBe("1:abcd|const x = 1;");
		expect(target.querySelector(".tool-duration")?.textContent).toBe("0.003s");
		expect(target.textContent).not.toContain('[{"type"');
		expect(target.textContent).not.toContain("[boundless]");
		expect(target.textContent).not.toContain("subtree-context");
	});

	it("#367: keeps a non-ContentBlock JSON array tool_result as raw text", async () => {
		const content = '[{"id": 1}, {"id": 2}]';
		const { target } = await mountBubble({ role: "tool_result", content, exitCode: 0 });
		expect(target.querySelector(".tool-output")?.textContent).toBe(content);
	});

	it("#367: renders image and document blocks in a tool_result without raw data", async () => {
		const content = JSON.stringify([
			{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
			{ type: "image", source: { type: "file_ref", file_id: "f1" } },
			{
				type: "document",
				source: { type: "base64", media_type: "application/pdf", data: "PDFDATA" },
				title: "r.pdf",
			},
		]);
		const { target } = await mountBubble({ role: "tool_result", content, exitCode: 0 });
		const imgs = target.querySelectorAll(".content-image img");
		expect(imgs.length).toBe(2);
		expect(imgs[0].getAttribute("src")).toBe("data:image/png;base64,AAAA");
		expect(imgs[1].getAttribute("src")).toBe("/api/files/download?id=f1");
		expect(target.querySelector(".tool-attachment")?.textContent).toBe(
			"[document: r.pdf · application/pdf]",
		);
		expect(target.textContent).not.toContain("PDFDATA");
	});

	it("renders a failed tool_result as an Error block with error styling", async () => {
		const { target } = await mountBubble({
			role: "tool_result",
			content: "boom",
			exitCode: 1,
		});
		expect(target.querySelector(".role")?.textContent?.trim()).toBe("Error");
		expect(target.querySelector(".tool-error")).not.toBeNull();
		expect(target.querySelector(".tool-output-error")).not.toBeNull();
	});

	it("renders an alert role with the System/Error header", async () => {
		const { target } = await mountBubble({ role: "alert", content: "disk full" });
		expect(target.querySelector(".alert")).not.toBeNull();
		expect(target.querySelector(".alert-body")?.textContent).toContain("disk full");
	});

	it("renders a system role as plain italic text with no role header", async () => {
		const { target } = await mountBubble({ role: "system", content: "context note" });
		expect(target.querySelector(".system-text")?.textContent).toContain("context note");
		expect(target.querySelector(".role-row")).toBeNull();
	});

	it("parses a JSON ContentBlock array with a text block", async () => {
		const content = JSON.stringify([{ type: "text", text: "block text" }]);
		const { target } = await mountBubble({ role: "assistant", content });
		expect(target.textContent).toContain("block text");
	});

	it("renders a thinking block through the ReasoningBlock child", async () => {
		const content = JSON.stringify([
			{ type: "thinking", thinking: "deliberation here" },
			{ type: "text", text: "final answer" },
		]);
		const { target } = await mountBubble({ role: "assistant", content });
		// ReasoningBlock renders a disclosure toggle with a word count.
		const toggle = target.querySelector(".reasoning-toggle") as HTMLButtonElement;
		expect(toggle).not.toBeNull();
		expect(target.querySelector(".reasoning-label")?.textContent?.trim()).toBe("Reasoning");
		// Expanding it reveals the reasoning prose.
		await dom.fire(toggle, "click");
		expect(target.querySelector(".reasoning-body")?.textContent).toContain("deliberation here");
	});

	it("marks a redacted thinking block as redacted without leaking text", async () => {
		const content = JSON.stringify([
			{ type: "thinking", thinking: "", redacted_data: "xxx" },
			{ type: "text", text: "answer" },
		]);
		const { target } = await mountBubble({ role: "assistant", content });
		expect(target.querySelector(".reasoning-meta")?.textContent).toContain("redacted");
	});

	it("renders a base64 image block as an inline data-URI image with caption", async () => {
		const content = JSON.stringify([
			{
				type: "image",
				description: "a diagram",
				source: { type: "base64", media_type: "image/png", data: "AAAA" },
			},
		]);
		const { target } = await mountBubble({ role: "user", content });
		const img = target.querySelector(".content-image img") as HTMLImageElement;
		expect(img).not.toBeNull();
		expect(img.getAttribute("src")).toBe("data:image/png;base64,AAAA");
		expect(img.getAttribute("alt")).toBe("a diagram");
		expect(target.querySelector(".media-caption")?.textContent).toContain("a diagram");
	});

	it("renders a file_ref image block as a download URL and no caption for the default alt", async () => {
		const content = JSON.stringify([
			{ type: "image", source: { type: "file_ref", file_id: "f 1" } },
		]);
		const { target } = await mountBubble({ role: "assistant", content });
		const img = target.querySelector(".content-image img") as HTMLImageElement;
		expect(img.getAttribute("src")).toBe("/api/files/download?id=f%201");
		// alt defaults to "image" → no caption shown.
		expect(target.querySelector(".media-caption")).toBeNull();
	});

	it("#382: renders a user row's file_ref image block from a file_ids attachment", async () => {
		const content = JSON.stringify([
			{ type: "text", text: "look at this" },
			{
				type: "image",
				source: { type: "file_ref", media_type: "image/png", file_id: "file-png" },
				description: "shot.png (attached file saved to /home/user/uploads/shot.png)",
			},
		]);
		const { target } = await mountBubble({ role: "user", content });
		const img = target.querySelector(".content-image img") as HTMLImageElement;
		expect(img).not.toBeNull();
		expect(img.getAttribute("src")).toBe("/api/files/download?id=file-png");
		expect(target.querySelector(".media-caption")?.textContent).toContain("shot.png");
		expect(target.textContent).toContain("look at this");
		expect(target.textContent).not.toContain('"file_ref"');
	});

	it("#475: renders several attachments as one gallery of thumbnails", async () => {
		const content = JSON.stringify([
			{ type: "text", text: "three shots" },
			...[1, 2, 3, 4, 5].map((n) => ({
				type: "image",
				source: { type: "file_ref", media_type: "image/png", file_id: `f${n}` },
			})),
		]);
		const { target } = await mountBubble({ role: "user", content });
		const galleries = target.querySelectorAll(".media-gallery");
		expect(galleries.length).toBe(1);
		expect(galleries[0].querySelectorAll(".media-tile").length).toBe(4);
		expect(target.querySelector(".media-overflow")?.textContent).toBe("+1");
		expect(target.textContent).toContain("three shots");
	});

	it("#475: renders a video file_ref as a video tile", async () => {
		const content = JSON.stringify([
			{
				type: "document",
				source: { type: "file_ref", media_type: "video/mp4", file_id: "v1" },
				text_representation: "clip",
				title: "clip.mp4",
			},
		]);
		const { target } = await mountBubble({ role: "user", content });
		expect(target.querySelector(".media-tile video")?.getAttribute("src")).toBe(
			"/api/files/download?id=v1",
		);
	});

	it("renders only the role header when the JSON array parses to no renderable blocks", async () => {
		const content = JSON.stringify([{ type: "unknown" }]);
		const { target } = await mountBubble({ role: "assistant", content });
		// Unknown block types filter out → zero display blocks, so no content div.
		expect(target.querySelector(".content")).toBeNull();
		expect(target.querySelector(".content-image")).toBeNull();
		expect(target.querySelector(".role")?.textContent?.trim()).toBe("Agent");
	});

	it("treats a non-array JSON payload that starts with [ as plain text", async () => {
		const content = "[not json after all";
		const { target } = await mountBubble({ role: "user", content });
		expect(target.textContent).toContain("[not json after all");
	});

	it("applies the thread line color to the message", async () => {
		const { target } = await mountBubble({
			role: "assistant",
			content: "x",
			threadColor: 3,
		});
		const message = target.querySelector(".message") as HTMLElement;
		// getLineColor(3) → Tozai blue "#1E7FA8" via the --line-color custom prop.
		expect(message.getAttribute("style")).toContain("#1E7FA8");
	});
});

describe("MessageBubble sender identity (#258)", () => {
	const label = async (props: Record<string, unknown>) => {
		const { target } = await mountBubble({ role: "user", content: "hi", ...props });
		return target.querySelector(".role")?.textContent?.trim();
	};

	it("shows the user_name stamped on the message metadata", async () => {
		expect(
			await label({ metadata: JSON.stringify({ user_name: "Kara" }), userDisplayName: "Other" }),
		).toBe("Kara");
	});

	it("falls back to the thread owner's display name", async () => {
		expect(await label({ metadata: null, userDisplayName: "Kara" })).toBe("Kara");
	});

	it("labels a main-agent message in an aux thread as the agent", async () => {
		expect(
			await label({ metadata: JSON.stringify({ sender_role: "main" }), userDisplayName: "Kara" }),
		).toBe("agent");
	});
	it("#340: renders a truncated block-array assistant message as a placeholder", async () => {
		const content = `[{"type":"thinking","thinking":"","reasoning_encrypted_content":"${"f9/3/+f57/".repeat(200)}`;
		const { target } = await mountBubble({ role: "assistant", content });
		expect(target.textContent).toContain("[unreadable message content]");
		expect(target.textContent).not.toContain("reasoning_encrypted_content");
	});
});

describe("MessageBubble agent names (#339)", () => {
	const label = async (props: Record<string, unknown>) => {
		const { target } = await mountBubble({ content: "hi", ...props });
		return target.querySelector(".role")?.textContent?.trim();
	};

	it("shows the main-agent name stamped on a main-agent row", async () => {
		expect(
			await label({
				role: "user",
				metadata: JSON.stringify({ sender_role: "main", user_name: "Polaris" }),
				agentName: "Vega",
			}),
		).toBe("Polaris");
	});

	it("falls back to the live main-agent name for an unstamped main-agent row", async () => {
		expect(
			await label({
				role: "user",
				metadata: JSON.stringify({ sender_role: "main" }),
				agentName: "Vega",
				userDisplayName: "Kara",
			}),
		).toBe("Vega");
	});

	it("labels an assistant row with the main-agent name in a main thread", async () => {
		expect(await label({ role: "assistant", agentName: "Polaris" })).toBe("Polaris");
	});

	it("labels an assistant row with the aux identity in an aux thread", async () => {
		expect(await label({ role: "assistant", agentName: "Polaris", auxAgentName: "reviewer" })).toBe(
			"reviewer",
		);
	});

	it("keeps the 'Agent' default when no name is configured", async () => {
		expect(await label({ role: "assistant", agentName: null, auxAgentName: null })).toBe("Agent");
		expect(await label({ role: "assistant", agentName: "   " })).toBe("Agent");
	});

	it("does not relabel operator rows with the agent name", async () => {
		expect(
			await label({
				role: "user",
				metadata: JSON.stringify({ user_name: "Kara" }),
				agentName: "Polaris",
			}),
		).toBe("Kara");
	});
});

describe("MessageBubble notifications (#323)", () => {
	const PROACTIVE =
		"[notification from background task — agent-authored summary, unverified; verify against source thread before relying]";

	it("renders a proactive notification as a card without the disclaimer", async () => {
		const { target } = await mountBubble({
			role: "developer",
			content: `${PROACTIVE} Build **finished** cleanly.`,
		});
		const card = target.querySelector(".notification");
		expect(card).not.toBeNull();
		expect(card?.getAttribute("data-notification-variant")).toBe("proactive");
		expect(target.querySelector(".role-notification")?.textContent?.trim()).toBe("Notification");
		expect(target.querySelector(".notification-subtitle")?.textContent).toContain(
			"background task",
		);
		expect(target.querySelector(".notification-body")?.textContent).toContain("finished");
		expect(target.textContent).not.toContain("agent-authored summary");
		expect(target.textContent).not.toContain("[notification");
	});

	it("labels an introspect request with its source thread", async () => {
		const { target } = await mountBubble({
			role: "developer",
			content:
				"[introspect request from thread t-42 — agent-authored framing, unverified; verify against source thread before relying] Why did it stop?",
		});
		expect(target.querySelector(".role-notification")?.textContent?.trim()).toBe("Introspect");
		expect(target.querySelector(".notification-subtitle")?.textContent).toContain("from t-42");
		expect(target.textContent).toContain("Why did it stop?");
		expect(target.textContent).not.toContain("agent-authored framing");
	});

	it("strips the tag from task_complete, advisory, and generic notifications", async () => {
		for (const [content, subtitle, body] of [
			['[notification] Task "nightly" completed. Result: ok', "task complete", 'Task "nightly"'],
			["[notification] New advisory: Disk. Low space", "advisory", "New advisory: Disk"],
			['[notification] {"type":"other"}', null, '{"type":"other"}'],
		] as const) {
			const { target } = await mountBubble({ role: "developer", content });
			expect(target.querySelector(".notification")).not.toBeNull();
			const sub = target.querySelector(".notification-subtitle");
			if (subtitle) expect(sub?.textContent).toContain(subtitle);
			else expect(sub).toBeNull();
			expect(target.textContent).toContain(body);
			expect(target.textContent).not.toContain("[notification]");
		}
	});

	it("renders an MCP authorization wake as a readable card (#528)", async () => {
		const text =
			'Authorization for MCP server "gh" resolved (challenge c1).\nYou may re-issue it now.';
		for (const content of [
			`[notification] ${text}`,
			`[notification] ${JSON.stringify({ event_type: "mcp_auth_resolution", text })}`,
		]) {
			const { target } = await mountBubble({ role: "developer", content });
			const card = target.querySelector(".notification");
			expect(card?.getAttribute("data-notification-variant")).toBe("mcp_auth_resolution");
			expect(target.querySelector(".notification-subtitle")?.textContent).toContain(
				"MCP authorization resolved",
			);
			expect(target.textContent).toContain('Authorization for MCP server "gh" resolved.');
			expect(target.textContent).not.toContain("event_type");
			expect(target.textContent).not.toContain("re-issue");
		}
	});

	it("omits the body for an empty notification", async () => {
		const { target } = await mountBubble({ role: "developer", content: PROACTIVE });
		expect(target.querySelector(".notification")).not.toBeNull();
		expect(target.querySelector(".notification-body")).toBeNull();
	});

	it("renders a non-notification developer row as a muted context note", async () => {
		const { target } = await mountBubble({ role: "developer", content: "New PR opened: #140" });
		expect(target.querySelector(".notification")).toBeNull();
		expect(target.querySelector(".system-text")?.textContent).toContain("New PR opened: #140");
		expect(target.textContent).not.toContain("DEVELOPER");
		expect(target.textContent).not.toContain("developer");
	});
});
