import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bashToolWithStreaming } from "../tools/bash";
import { DISABLED_SANDBOX } from "../tools/sandbox-policy";
import type { ResolvedShell } from "../tools/shell";
import { resolveShell } from "../tools/shell";

setDefaultTimeout(15000);

const shell = resolveShell(undefined);
const isPosix = shell.kind === "posix";
const normalizeEol = (s: string) => s.replace(/\r\n/g, "\n");

/** First text item after the provenance block. */
function bodyText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter((c) => c.type === "text")
		.map((c) => c.text ?? "")
		.join("\n");
}

describe("bash tool — streaming, db-guard, abort", () => {
	let tempDir: string;
	beforeEach(() => {
		tempDir = join(tmpdir(), `boundless-bashcov-${randomBytes(4).toString("hex")}`);
		mkdirSync(tempDir, { recursive: true });
	});
	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	});

	it("invokes onStdoutChunk with streamed output", async () => {
		const chunks: string[] = [];
		const result = (await bashToolWithStreaming(
			{ command: "echo streamed" },
			new AbortController().signal,
			tempDir,
			{ onStdoutChunk: (c) => chunks.push(c), hostname: "host-x", shell },
		)) as { content: Array<{ type: string; text?: string }> };
		const joined = normalizeEol(chunks.join(""));
		expect(joined).toContain("streamed");
		expect(normalizeEol(bodyText(result))).toContain("streamed");
	});

	it("blocks (fail-closed) a command that invokes the SQLite CLI, without running it", async () => {
		const marker = join(tempDir, "ran.txt");
		const cmd = `echo x > ${JSON.stringify(marker)}; sqlite3 foo.db`;
		const result = (await bashToolWithStreaming(
			{ command: cmd },
			new AbortController().signal,
			tempDir,
			{ hostname: "host-x", shell },
		)) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
		const text = bodyText(result);
		expect(result.isError).toBe(true);
		expect(text).toContain("[guard:db-guard] blocked:");
		expect(text).toContain("sqlite3");
		expect(existsSync(marker)).toBe(false);
	});

	it("lets a command that names a database only as search text run", async () => {
		const result = (await bashToolWithStreaming(
			{ command: isPosix ? "grep -c bound.db /dev/null" : "echo ok" },
			new AbortController().signal,
			tempDir,
			{ hostname: "host-x", shell },
		)) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
		expect(bodyText(result)).toContain("Exit code:");
		expect(bodyText(result)).not.toContain("[guard:db-guard]");
	});

	it("honors a short timeout parameter and returns an exit code", async () => {
		const longCmd = isPosix ? "sleep 30" : "Start-Sleep -Seconds 30";
		const result = (await bashToolWithStreaming(
			{ command: longCmd, timeout: 200 },
			new AbortController().signal,
			tempDir,
			{ hostname: "host-x", shell },
		)) as { content: Array<{ type: string; text?: string }> };
		expect(bodyText(result)).toContain("Exit code:");
	});

	it("returns an error result (with provenance) when spawning the shell throws", async () => {
		// A shell whose binary does not exist makes Bun.spawn throw synchronously;
		// the outer try/catch turns that into an isError result rather than
		// propagating. Provenance is still first.
		const badShell: ResolvedShell = {
			command: "/nonexistent/boundless-shell-xyz-does-not-exist",
			execFlag: "-c",
			toolName: "boundless_shell",
			kind: "posix",
			label: "missing shell",
		};
		const result = (await bashToolWithStreaming(
			{ command: "echo hi" },
			new AbortController().signal,
			tempDir,
			{ hostname: "host-x", shell: badShell, sandbox: DISABLED_SANDBOX },
		)) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("[boundless]");
		expect(bodyText(result)).toContain("Error:");
	});
});
