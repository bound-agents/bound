/// <reference path="./guest-tools-embedded.d.ts" />
/**
 * The guest baseline (#1030) at run time: the pinned tools and licence
 * notices staged by `scripts/stage-guest-tools.ts`, checked against their pins
 * once per process, and laid into an in-memory filesystem the executor mounts
 * read-only at {@link GUEST_TOOLS_DIR} on every boot. Nothing is installed
 * into the guest root, so data disks and guest root layers never see them.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createLogger } from "@bound/shared";
import { GUEST_TOOL_FILES } from "./_guest-tools/embedded";
import { GUEST_TOOL_PINS, type GuestToolPin } from "./guest-tools-pins";

/** Guest directory holding the baseline tools; last on every guest PATH. */
export const GUEST_TOOLS_DIR = "/run/bound/bin";

/** Guest directory holding each tool's licence notices, one subdirectory per tool. */
export const GUEST_TOOL_LICENSES_DIR = `${GUEST_TOOLS_DIR}/LICENSES`;

interface GuestToolNoticeText {
	readonly file: string;
	readonly covers: string;
	readonly bytes: Uint8Array;
}

export interface GuestTool {
	readonly name: string;
	readonly version: string;
	readonly license: string;
	readonly builtFrom: string;
	readonly bytes: Uint8Array;
	readonly notices: readonly GuestToolNoticeText[];
}

export interface GuestToolSet {
	readonly tools: readonly GuestTool[];
	/** Pinned tools this build has no staged bytes, or not every notice, for. */
	readonly missing: readonly string[];
}

interface StagedFile {
	readonly name: string;
	readonly path: string;
	readonly notices: ReadonlyArray<{ readonly file: string; readonly path: string }>;
}

let cached: GuestToolSet | null = null;

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function readPinned(path: string, pin: { size: number; sha256: string }, what: string): Uint8Array {
	const bytes = new Uint8Array(readFileSync(path));
	if (bytes.byteLength !== pin.size || sha256(bytes) !== pin.sha256) {
		throw new Error(
			`${what}: staged bytes do not match the pinned SHA-256; run bun run scripts/stage-guest-tools.ts`,
		);
	}
	return bytes;
}

/**
 * The staged baseline tools. A staged file whose bytes differ from its pin
 * throws: the guest never runs an unverified binary. A tool is returned only
 * with every notice its pin lists; without one it is reported missing.
 */
export function loadGuestTools(
	files: readonly StagedFile[] = GUEST_TOOL_FILES,
	pins: readonly GuestToolPin[] = GUEST_TOOL_PINS,
): GuestToolSet {
	const defaults = files === GUEST_TOOL_FILES && pins === GUEST_TOOL_PINS;
	if (defaults && cached) return cached;
	const tools: GuestTool[] = [];
	const missing: string[] = [];
	for (const pin of pins) {
		const file = files.find((f) => f.name === pin.name);
		if (!file) {
			missing.push(pin.name);
			continue;
		}
		const bytes = readPinned(file.path, pin, `guest tool ${pin.name}`);
		const notices: GuestToolNoticeText[] = [];
		for (const notice of pin.notices) {
			const staged = file.notices.find((n) => n.file === notice.file);
			if (!staged) break;
			notices.push({
				file: notice.file,
				covers: notice.covers,
				bytes: readPinned(staged.path, notice, `guest tool ${pin.name} notice ${notice.file}`),
			});
		}
		if (notices.length < pin.notices.length) {
			missing.push(pin.name);
			continue;
		}
		tools.push({
			name: pin.name,
			version: pin.version,
			license: pin.license,
			builtFrom: pin.builtFrom,
			bytes,
			notices,
		});
	}
	const set = { tools, missing };
	if (defaults) cached = set;
	return set;
}

/** The `README` beside a tool's notices: what each one covers. */
function guestToolNoticeIndex(tool: GuestTool): string {
	return [
		`${tool.name} ${tool.version}`,
		`License: ${tool.license}`,
		`Bound builds this program from unmodified upstream sources: ${tool.builtFrom}`,
		"Its licences require these notices to accompany every copy:",
		...tool.notices.map((n) => `  ${n.file}: ${n.covers}`),
		"",
	].join("\n");
}

/**
 * Write `tools` as executables at the root of `fs` (an unkernel `MemoryFs`),
 * each tool's notices and their index under `/LICENSES/<tool>/`.
 */
export function populateGuestTools(
	fs: {
		writeFile(path: string, content: Uint8Array, opts?: { mode?: number }): void;
		mkdir(path: string, mode: number): void;
	},
	tools: readonly GuestTool[],
): void {
	const encoder = new TextEncoder();
	if (tools.length > 0) fs.mkdir("/LICENSES", 0o755);
	for (const tool of tools) {
		fs.writeFile(`/${tool.name}`, tool.bytes, { mode: 0o555 });
		const dir = `/LICENSES/${tool.name}`;
		fs.mkdir(dir, 0o755);
		fs.writeFile(`${dir}/README`, encoder.encode(guestToolNoticeIndex(tool)), { mode: 0o444 });
		for (const notice of tool.notices) {
			fs.writeFile(`${dir}/${notice.file}`, notice.bytes, { mode: 0o444 });
		}
	}
}

/** What `bound --licenses` and `boundctl --licenses` print. */
export function formatGuestToolLicenses(set: GuestToolSet = loadGuestTools()): string {
	const decoder = new TextDecoder();
	const out = [
		"Third-party programs embedded in this binary and served read-only in every",
		`sandbox guest at ${GUEST_TOOLS_DIR}, with the notices their licences require.`,
		`The same files are in each guest under ${GUEST_TOOL_LICENSES_DIR}/<tool>/.`,
	];
	if (set.tools.length === 0) out.push("", "This build embeds none.");
	for (const tool of set.tools) {
		out.push("", `==== ${guestToolNoticeIndex(tool).trimEnd()}`);
		for (const notice of tool.notices) {
			out.push("", `---- ${tool.name}: ${notice.file} (${notice.covers})`, "");
			out.push(decoder.decode(notice.bytes).trimEnd());
		}
	}
	if (set.missing.length > 0) {
		out.push("", `Not embedded in this build: ${set.missing.join(", ")}.`);
	}
	return out.join("\n");
}

const warnedSets = new WeakSet<GuestToolSet>();
let defaultWarn: ((message: string) => void) | null = null;

/**
 * Log, once per tool set (so once per process for the staged set), that
 * pinned tools are absent from this build, so a guest missing `jq` is
 * explained in the host log. Returns whether it logged.
 */
export function warnMissingGuestTools(
	set: GuestToolSet,
	warn: (message: string) => void = (message) => {
		defaultWarn ??= (m) => createLogger("@bound/sandbox", "guest-tools").warn(m);
		defaultWarn(message);
	},
): boolean {
	if (set.missing.length === 0 || warnedSets.has(set)) return false;
	warnedSets.add(set);
	warn(
		`guest baseline tools not staged in this build: ${set.missing.join(", ")}; sandbox guests will not have them at ${GUEST_TOOLS_DIR}. Run bun run scripts/stage-guest-tools.ts (needs network), or reinstall.`,
	);
	return true;
}
