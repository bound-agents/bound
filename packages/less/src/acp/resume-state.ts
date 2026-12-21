// What an ACP server hands to its replacement when it re-execs onto an
// upgraded build (#816). The editor keeps the same stdio connection across the
// swap and never repeats `initialize`, so the replacement replays the saved
// `initialize` internally, re-attaches every open session to its thread with
// the same cwd and MCP servers, and reads whatever input the old process had
// taken off stdin but not yet dispatched. The state travels in a private temp
// file named by an environment variable that only the next process receives.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { InitializeRequest, McpServer } from "@agentclientprotocol/sdk";
import { isCompiledMain } from "../session/installed-build";
import { type ReexecOptions, reexecBoundless } from "../session/reexec-handoff";
import { isSessionModeId, type SessionModeId } from "./modes";

/** Names the resume file for the process an upgrade re-exec starts. */
export const ACP_RESUME_FILE_ENV = "BOUNDLESS_ACP_RESUME_FILE";

const RESUME_DIR_PREFIX = "boundless-acp-resume-";

/** One open ACP session: its id is the bound thread id. */
export interface AcpResumeSession {
	sessionId: string;
	cwd: string;
	mcpServers: McpServer[];
	modelId: string | null;
	modeId: SessionModeId;
}

export interface AcpResumeState {
	version: 1;
	/** The editor's last successful `initialize` request (null: it never initialized). */
	initialize: InitializeRequest | null;
	sessions: AcpResumeSession[];
	/** Base64 of the stdin bytes the old process read but never dispatched. */
	pendingInput: string;
}

function invalid(reason: string): never {
	throw new Error(`invalid ACP resume state: ${reason}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSession(value: unknown, index: number): AcpResumeSession {
	if (!isRecord(value)) invalid(`sessions[${index}] is not an object`);
	const { sessionId, cwd, mcpServers, modelId, modeId } = value;
	if (typeof sessionId !== "string" || sessionId.length === 0) {
		invalid(`sessions[${index}].sessionId is missing`);
	}
	if (typeof cwd !== "string" || cwd.length === 0) invalid(`sessions[${index}].cwd is missing`);
	if (!Array.isArray(mcpServers) || !mcpServers.every(isRecord)) {
		invalid(`sessions[${index}].mcpServers is not a list of servers`);
	}
	if (modelId !== null && typeof modelId !== "string") {
		invalid(`sessions[${index}].modelId is not a string`);
	}
	if (!isSessionModeId(modeId)) invalid(`sessions[${index}].modeId is not a session mode`);
	return { sessionId, cwd, mcpServers: mcpServers as McpServer[], modelId, modeId };
}

/** Validate decoded resume state; throws naming the first bad field. */
export function parseAcpResumeState(value: unknown): AcpResumeState {
	if (!isRecord(value)) invalid("not an object");
	if (value.version !== 1) invalid(`unsupported version ${JSON.stringify(value.version)}`);
	if (value.initialize !== null && !isRecord(value.initialize)) {
		invalid("initialize is not an object");
	}
	if (!Array.isArray(value.sessions)) invalid("sessions is not a list");
	if (typeof value.pendingInput !== "string") invalid("pendingInput is not a string");
	return {
		version: 1,
		initialize: value.initialize as InitializeRequest | null,
		sessions: value.sessions.map(parseSession),
		pendingInput: value.pendingInput,
	};
}

/** Write `state` to a new owner-only temp file and return its path. */
export function writeAcpResumeFile(state: AcpResumeState): string {
	const dir = mkdtempSync(join(tmpdir(), RESUME_DIR_PREFIX));
	const file = join(dir, "state.json");
	writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
	return file;
}

/**
 * Read and delete a resume file. Throws when it is missing or malformed; the
 * replacement process cannot serve the editor's sessions without it.
 */
export function readAcpResumeFile(file: string): AcpResumeState {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		throw new Error(`cannot read ${file}: ${(error as Error).message}`);
	} finally {
		rmSync(file, { force: true });
		const dir = dirname(file);
		if (basename(dir).startsWith(RESUME_DIR_PREFIX)) rmSync(dir, { recursive: true, force: true });
	}
	let decoded: unknown;
	try {
		decoded = JSON.parse(text);
	} catch (error) {
		invalid(`not JSON (${(error as Error).message})`);
	}
	return parseAcpResumeState(decoded);
}

/**
 * The argv an ACP re-exec runs: exactly this process's flags. In source mode
 * (`bun boundless.tsx`) the entry script stays in front of them.
 */
function buildAcpReexecArgv(execPath: string, main: string, args: readonly string[]): string[] {
	return [execPath, ...(isCompiledMain(main) ? [] : [main]), ...args];
}

export interface AcpReexecOptions {
	execPath: string;
	main: string;
	args: readonly string[];
	env: ReexecOptions["env"];
	onExecFailed?: (reason: string) => void;
	/** The #545 handoff (injectable for tests). */
	reexec?: (options: ReexecOptions) => Promise<number>;
}

/**
 * Restart this ACP server onto the installed build, passing `state` to the
 * replacement. POSIX execs in place, so the editor's stdio descriptors carry
 * over; on Windows (or when exec fails) a supervisor that holds the editor's
 * stdio starts the replacement. Resolves only on the supervisor path, with the
 * code to exit with.
 */
export function createAcpReexec(
	opts: AcpReexecOptions,
): (state: AcpResumeState) => Promise<number> {
	return (state) => {
		const file = writeAcpResumeFile(state);
		return (opts.reexec ?? reexecBoundless)({
			threadId: null,
			buildArgv: () => buildAcpReexecArgv(opts.execPath, opts.main, opts.args),
			env: opts.env,
			extraEnv: { [ACP_RESUME_FILE_ENV]: file },
			...(opts.onExecFailed ? { onExecFailed: opts.onExecFailed } : {}),
		});
	};
}
