import { describe, expect, it } from "bun:test";
import { errorPayloadSchema, isExternalNotifyWakeup, parseNotifyWakeup } from "../relay-schemas";

// Antigravity piece 13, first slice (R-ET75 to R-ET79): the external form of
// `notify_wakeup`. Legacy forms must parse exactly as before.

function externalWake(): Record<string, unknown> {
	return {
		thread_id: "thread-1",
		model: "gemini-4-neon",
		route_id: "site-a:antigravity:gemini-4-neon",
		thinking_level: "high",
		triggers: [{ message_id: "m1", client_id: "c1", sequence: 3 }, { message_id: "m2" }],
		owner_user_id: "user-1",
		agent: { kind: "main" },
		tools: [{ name: "memory", description: "d", parameters: {} }],
		file_read_scope: ["user-1"],
		context: {
			identity: "persona",
			stable: "stable",
			project: { text: "AGENTS.md", satellite: "bound@host", directory: "/repo" },
			history: [{ kind: "inline", message: { role: "user", content: "hi" } }],
			history_sources: [{ id: "m1", content_hash: "0123456789abcdef" }],
			varying: "tail",
		},
		idempotency_key: "external:turn-1",
	};
}

describe("parseNotifyWakeup legacy forms", () => {
	it("keeps a notification wake as today", () => {
		const parsed = parseNotifyWakeup(
			JSON.stringify({ thread_id: "t", payload: { note: "x" }, notification_id: "n1" }),
		);
		expect(parsed).toEqual({
			form: "legacy",
			value: { thread_id: "t", payload: { note: "x" }, notification_id: "n1" },
		});
	});

	it("keeps a message wake as today", () => {
		const parsed = parseNotifyWakeup(JSON.stringify({ thread_id: "t", message_id: "m" }));
		expect(parsed).toEqual({ form: "legacy", value: { thread_id: "t", message_id: "m" } });
	});

	it("strips unknown extra fields from a legacy wake, as today", () => {
		const parsed = parseNotifyWakeup(
			JSON.stringify({ thread_id: "t", payload: {}, something_new: 1 }),
		);
		expect(parsed).toEqual({ form: "legacy", value: { thread_id: "t", payload: {} } });
	});

	it("rejects an invalid legacy wake as a legacy failure", () => {
		const bothMissing = parseNotifyWakeup(JSON.stringify({ thread_id: "t" }));
		expect(bothMissing.form).toBe("legacy-invalid");
		expect(parseNotifyWakeup("{not json").form).toBe("legacy-invalid");
	});
});

describe("isExternalNotifyWakeup", () => {
	it("tells the external form from the legacy ones", () => {
		expect(isExternalNotifyWakeup(externalWake())).toBe(true);
		expect(isExternalNotifyWakeup({ thread_id: "t", payload: {}, route_id: "r" })).toBe(true);
		expect(isExternalNotifyWakeup({ thread_id: "t", payload: { note: "x" } })).toBe(false);
		expect(isExternalNotifyWakeup({ thread_id: "t", message_id: "m" })).toBe(false);
		expect(isExternalNotifyWakeup(null)).toBe(false);
		expect(isExternalNotifyWakeup("route_id")).toBe(false);
	});
});

describe("parseNotifyWakeup external form", () => {
	it("accepts a complete external wake", () => {
		const parsed = parseNotifyWakeup(JSON.stringify(externalWake()));
		expect(parsed.form).toBe("external");
		if (parsed.form !== "external") return;
		expect(parsed.value.route_id).toBe("site-a:antigravity:gemini-4-neon");
		expect(parsed.value.triggers).toHaveLength(2);
		expect(parsed.value.context.history_sources[0]?.content_hash).toBe("0123456789abcdef");
	});

	it("accepts an aux agent, an `all` read scope, no project, and no triggers", () => {
		const wake = externalWake();
		wake.agent = { kind: "aux", id: "agent-7" };
		wake.file_read_scope = "all";
		wake.triggers = [];
		(wake.context as Record<string, unknown>).project = null;
		expect(parseNotifyWakeup(JSON.stringify(wake)).form).toBe("external");
	});

	it("ignores unknown extra fields on an external wake", () => {
		const wake = { ...externalWake(), from_a_newer_release: true };
		expect(parseNotifyWakeup(JSON.stringify(wake)).form).toBe("external");
	});

	it("treats a payload that names any external field as external", () => {
		const parsed = parseNotifyWakeup(
			JSON.stringify({ thread_id: "t", payload: { note: "x" }, route_id: "r" }),
		);
		expect(parsed.form).toBe("external-invalid");
	});

	// Written out rather than read from the implementation: R-ET75 (model, route,
	// thinking level, triggers), R-ET76 (owner, agent, tools, file read scope),
	// R-ET77 (the assembled context), and the thread the wake is for.
	for (const field of [
		"thread_id",
		"model",
		"route_id",
		"thinking_level",
		"triggers",
		"owner_user_id",
		"agent",
		"tools",
		"file_read_scope",
		"context",
	]) {
		it(`refuses an external wake without ${field}`, () => {
			const wake = externalWake();
			delete wake[field];
			const parsed = parseNotifyWakeup(JSON.stringify(wake));
			expect(parsed.form).toBe("external-invalid");
			if (parsed.form === "external-invalid") expect(parsed.error).toContain(field);
		});
	}

	for (const field of ["owner_user_id", "agent", "tools", "file_read_scope"]) {
		it(`does not take null as a default for ${field}`, () => {
			const wake = { ...externalWake(), [field]: null };
			expect(parseNotifyWakeup(JSON.stringify(wake)).form).toBe("external-invalid");
		});
	}

	it("refuses an agent that is neither the main agent nor a named aux", () => {
		const wake = { ...externalWake(), agent: { kind: "aux" } };
		expect(parseNotifyWakeup(JSON.stringify(wake)).form).toBe("external-invalid");
	});

	it("refuses project instructions without their satellite and directory", () => {
		const wake = externalWake();
		(wake.context as Record<string, unknown>).project = { text: "AGENTS.md" };
		expect(parseNotifyWakeup(JSON.stringify(wake)).form).toBe("external-invalid");
	});

	it("refuses a history source without its content hash", () => {
		const wake = externalWake();
		(wake.context as Record<string, unknown>).history_sources = [{ id: "m1" }];
		expect(parseNotifyWakeup(JSON.stringify(wake)).form).toBe("external-invalid");
	});

	it("accepts each native effort value as the thinking level", () => {
		for (const level of ["none", "minimal", "low", "medium", "high", "xhigh", "max"]) {
			const wake = { ...externalWake(), thinking_level: level };
			expect(parseNotifyWakeup(JSON.stringify(wake)).form).toBe("external");
		}
	});

	it("refuses a thinking level outside the native effort values", () => {
		for (const level of ["turbo", "HIGH", "", 3]) {
			const wake = { ...externalWake(), thinking_level: level };
			expect(parseNotifyWakeup(JSON.stringify(wake)).form).toBe("external-invalid");
		}
	});

	it("stores a read scope list sorted and without duplicates", () => {
		const wake = { ...externalWake(), file_read_scope: ["u2", "u1", "u2"] };
		const parsed = parseNotifyWakeup(JSON.stringify(wake));
		expect(parsed.form === "external" && parsed.value.file_read_scope).toEqual(["u1", "u2"]);
	});

	it("accepts an empty read scope list, which reads shared files only", () => {
		const wake = { ...externalWake(), file_read_scope: [] };
		const parsed = parseNotifyWakeup(JSON.stringify(wake));
		expect(parsed.form === "external" && parsed.value.file_read_scope).toEqual([]);
	});

	it("refuses a read scope that is neither `all` nor a list of user IDs", () => {
		for (const scope of ["some", ["u1", ""], { all: true }]) {
			const wake = { ...externalWake(), file_read_scope: scope };
			expect(parseNotifyWakeup(JSON.stringify(wake)).form).toBe("external-invalid");
		}
	});

	it("names the missing field in a refusal's error without the wake's own values", () => {
		const MARKER = "zz-context-marker-7731";
		const wake = externalWake();
		delete wake.owner_user_id;
		wake.thinking_level = MARKER;
		const context = wake.context as Record<string, unknown>;
		context.identity = MARKER;
		context.history = [
			{ kind: "inline", message: { role: "user", content: MARKER } },
			{ kind: MARKER, text: MARKER },
		];
		const parsed = parseNotifyWakeup(JSON.stringify(wake));
		expect(parsed.form).toBe("external-invalid");
		if (parsed.form !== "external-invalid") return;
		expect(parsed.error).toContain("owner_user_id");
		expect(parsed.error).not.toContain(MARKER);
	});
});

describe("errorPayloadSchema refusal code", () => {
	it("decodes the external wake refusal code", () => {
		const parsed = errorPayloadSchema.parse({
			error: "x",
			retriable: false,
			code: "external_wake_refused",
		});
		expect(parsed.code).toBe("external_wake_refused");
	});
});
