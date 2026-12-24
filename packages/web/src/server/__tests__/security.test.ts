import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import type { Hono } from "hono";
import { createWebApp } from "../index";

/**
 * Security regression tests for API endpoints.
 * Each test targets a specific vulnerability that was identified and fixed.
 */
describe("API Security", () => {
	let db: Database;
	let eventBus: TypedEventEmitter;
	let app: Hono;

	beforeEach(async () => {
		db = createDatabase(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		eventBus = new TypedEventEmitter();
		app = await createWebApp(db, eventBus, { operatorUserId: "test-operator" });
	});

	afterEach(() => db.close());

	it("serves GET / with an enforced CSP and anti-framing header", async () => {
		const root = await mkdtemp(join(tmpdir(), "bound-web-security-"));
		try {
			const html = '<!doctype html><div id="app"></div>';
			await Bun.write(join(root, "index.html"), html);
			const web = await createWebApp(db, eventBus, {
				operatorUserId: "test-operator",
				staticRoot: root,
			});
			const res = await web.request("http://localhost/");
			expect(res.status).toBe(200);
			expect(await res.text()).toBe(html);
			expect(res.headers.get("x-frame-options")).toBe("DENY");
			const directives = res.headers.get("content-security-policy")?.split("; ");
			expect(directives).toContain("default-src 'none'");
			expect(directives).toContain("frame-ancestors 'none'");
			expect(directives).toContain("script-src 'self' 'wasm-unsafe-eval'");
		} finally {
			await cleanupTmpDir(root);
		}
	});

	it("gives the Mermaid measurement document a separate no-network policy", async () => {
		const root = await mkdtemp(join(tmpdir(), "bound-web-mermaid-"));
		try {
			await Bun.write(join(root, "mermaid-renderer.html"), "<!doctype html>");
			const web = await createWebApp(db, eventBus, {
				operatorUserId: "test-operator",
				staticRoot: root,
			});
			const res = await web.request("http://localhost/mermaid-renderer.html");
			expect(res.status).toBe(200);
			expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
			expect(res.headers.get("content-security-policy")?.split("; ")).toEqual([
				"default-src 'none'",
				"script-src 'self'",
				"style-src 'unsafe-inline'",
				"img-src data:",
				"frame-ancestors 'self'",
				"base-uri 'none'",
				"form-action 'none'",
			]);
		} finally {
			await cleanupTmpDir(root);
		}
	});

	it("serves MCP App documents with a separate, sandboxed default policy", async () => {
		const res = await app.request("http://localhost/mcp-app-frame", {
			method: "POST",
			body: new URLSearchParams({ html: "<script>/* app */</script>" }),
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/html");
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
		expect(res.headers.get("content-security-policy")).toContain("sandbox allow-scripts;");
		expect(res.headers.get("content-security-policy")).toContain("connect-src 'none'");
		expect(await res.text()).toContain("/* app */");
	});

	it("maps only validated App origins to their corresponding directives", async () => {
		const res = await app.request("http://localhost/mcp-app-frame", {
			method: "POST",
			body: new URLSearchParams({
				html: "<p>app</p>",
				csp: JSON.stringify({
					connectDomains: [
						"wss://api.test",
						"https:",
						"*",
						"https://api.test; script-src *",
						"https://api.test,https://other.test",
						"https://api.test/path",
						"https://api.test\t*",
					],
					resourceDomains: ["https://*.cdn.test", "https://cdn.test:8443", "wss://no.test"],
					frameDomains: "https://not-an-array.test",
					baseUriDomains: ["https://base.test/"],
				}),
			}),
		});
		const directives = res.headers.get("content-security-policy")?.split("; ");
		expect(directives).toContain("connect-src wss://api.test");
		expect(directives).toContain(
			"script-src 'unsafe-inline' https://*.cdn.test https://cdn.test:8443",
		);
		expect(directives).toContain("frame-src 'none'");
		expect(directives).toContain("base-uri https://base.test");
		expect(directives).toContain("frame-ancestors 'self'");
	});

	it("does not accept cross-origin App frame submissions", async () => {
		const res = await app.request("http://localhost/mcp-app-frame", {
			method: "POST",
			headers: { Origin: "https://other.test" },
			body: new URLSearchParams({ html: "<p>app</p>" }),
		});
		expect(res.status).toBe(403);
	});

	async function createThread(): Promise<string> {
		const res = await app.fetch(
			new Request("http://localhost:3000/api/threads", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({}),
			}),
		);
		const t = await res.json();
		return t.id;
	}

	function createMessage(threadId: string, content: string): string {
		const msgId = randomUUID();
		const now = new Date().toISOString();
		db.exec(
			`INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			[msgId, threadId, "user", content, now, now, "localhost", 0],
		);
		return msgId;
	}

	// 1. Deleted/redacted messages must NOT appear in GET listing
	describe("deleted messages filtered from GET listing", () => {
		it("excludes soft-deleted messages from thread message listing", async () => {
			const threadId = await createThread();
			const msgId = createMessage(threadId, "sensitive secret data");

			// Soft-delete the message (simulating redaction)
			db.exec("UPDATE messages SET deleted = 1 WHERE id = ?", [msgId]);

			const res = await app.fetch(
				new Request(`http://localhost:3000/api/threads/${threadId}/messages`),
			);
			expect(res.status).toBe(200);
			const messages = await res.json();

			// The deleted message MUST NOT appear
			expect(messages.length).toBe(0);
			const ids = messages.map((m: { id: string }) => m.id);
			expect(ids).not.toContain(msgId);
		});

		it("returns only non-deleted messages when mix of deleted and active exist", async () => {
			const threadId = await createThread();
			createMessage(threadId, "keep this");
			const secretId = createMessage(threadId, "delete this secret");
			createMessage(threadId, "also keep");

			db.exec("UPDATE messages SET deleted = 1 WHERE id = ?", [secretId]);

			const res = await app.fetch(
				new Request(`http://localhost:3000/api/threads/${threadId}/messages`),
			);
			const messages = await res.json();

			expect(messages.length).toBe(2);
			expect(messages.map((m: { content: string }) => m.content)).toEqual([
				"keep this",
				"also keep",
			]);
		});
	});

	// 2. Path traversal in file upload filename
	describe("file upload path traversal prevention", () => {
		it("strips directory traversal from uploaded filename", async () => {
			const form = new FormData();
			form.append("file", new File(["malicious"], "../../etc/passwd", { type: "text/plain" }));

			const res = await app.fetch(
				new Request("http://localhost:3000/api/files/upload", { method: "POST", body: form }),
			);
			expect(res.status).toBe(201);
			const file = await res.json();

			// Path must NOT contain traversal sequences
			expect(file.path).not.toContain("..");
			// #159: a 12-char content hash is folded in before the extension.
			expect(file.path).toMatch(/^\/home\/user\/uploads\/etc_passwd\.[a-f0-9]{12}$/);
		});

		it("strips slashes from uploaded filename", async () => {
			const form = new FormData();
			form.append("file", new File(["data"], "sub/dir/file.txt", { type: "text/plain" }));

			const res = await app.fetch(
				new Request("http://localhost:3000/api/files/upload", { method: "POST", body: form }),
			);
			expect(res.status).toBe(201);
			const file = await res.json();

			// Should flatten to just the sanitized form
			expect(file.path).not.toContain("sub/dir");
			// #159: stem retains the flattened name; a content hash precedes the extension.
			expect(file.path).toMatch(/sub_dir_file\.[a-f0-9]{12}\.txt$/);
		});
	});

	// 3. Content-Disposition header injection
	describe("Content-Disposition header injection prevention", () => {
		it("sanitizes quotes in filename for Content-Disposition header", async () => {
			const form = new FormData();
			form.append("file", new File(["test"], 'file"injected.txt', { type: "text/plain" }));

			const uploadRes = await app.fetch(
				new Request("http://localhost:3000/api/files/upload", { method: "POST", body: form }),
			);
			const uploaded = await uploadRes.json();

			const res = await app.fetch(
				new Request(
					`http://localhost:3000/api/files/download?path=${encodeURIComponent(uploaded.path)}`,
				),
			);
			const disposition = res.headers.get("Content-Disposition") ?? "";

			// The header must not contain unescaped quotes that break the value
			expect(disposition).not.toMatch(/filename="[^"]*"[^"]*"/);
			expect(res.status).toBe(200);
		});

		it("sanitizes newlines in filename for Content-Disposition header", async () => {
			// Insert a file directly with newlines in the path (bypassing upload sanitization)
			const now = new Date().toISOString();
			db.exec(
				`INSERT INTO files (id, path, content, is_binary, size_bytes, created_at, modified_at, deleted, created_by, host_origin)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					"crlf-file",
					"/home/user/uploads/file\r\nX-Injected: true",
					"data",
					0,
					4,
					now,
					now,
					0,
					"test",
					"localhost",
				],
			);

			const res = await app.fetch(
				new Request(
					`http://localhost:3000/api/files/download?path=${encodeURIComponent("/home/user/uploads/file\r\nX-Injected: true")}`,
				),
			);
			const disposition = res.headers.get("Content-Disposition") ?? "";

			// Must not contain CR or LF
			expect(disposition).not.toMatch(/[\r\n]/);
			expect(res.status).toBe(200);
		});
	});

	// 4. JSON.parse crash in context-debug endpoint
	describe("context-debug endpoint resilience", () => {
		it("does not crash when context_debug contains malformed JSON", async () => {
			const threadId = await createThread();

			// Insert a turn with malformed JSON in context_debug
			db.exec(
				`INSERT INTO turns (id, thread_id, model_id, tokens_in, tokens_out, context_debug, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
				[
					randomUUID(),
					threadId,
					"test-model",
					100,
					50,
					"NOT VALID JSON {{{",
					new Date().toISOString(),
				],
			);

			const res = await app.fetch(
				new Request(`http://localhost:3000/api/threads/${threadId}/context-debug`),
			);

			// Must not return 500 — should gracefully handle malformed data
			expect(res.status).toBe(200);
			const data = await res.json();
			expect(Array.isArray(data)).toBe(true);
		});
	});

	// 5. File upload size limit
	describe("file upload size limit", () => {
		it("rejects files larger than 50MB", async () => {
			// Create a file that exceeds 50MB
			const bigContent = "x".repeat(51 * 1024 * 1024);
			const form = new FormData();
			form.append("file", new File([bigContent], "huge.txt", { type: "text/plain" }));

			const res = await app.fetch(
				new Request("http://localhost:3000/api/files/upload", { method: "POST", body: form }),
			);

			expect(res.status).toBe(413);
			const body = await res.json();
			expect(body.error).toContain("too large");
		});

		it("accepts files within the size limit", async () => {
			const form = new FormData();
			form.append("file", new File(["small file"], "small.txt", { type: "text/plain" }));

			const res = await app.fetch(
				new Request("http://localhost:3000/api/files/upload", { method: "POST", body: form }),
			);

			expect(res.status).toBe(201);
		});
	});
});
