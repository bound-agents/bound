/**
 * Seeds a synthetic thread shaped like the long production thread in #677
 * (14,616 rows, ~41 MB): mostly tool cycles with several tool_use blocks per
 * call, thinking blocks with long signatures, tool results as text-block arrays
 * or tab-separated query output, and high-entropy identifiers throughout.
 *
 * The older bench seed repeats a small set of contents, so the per-piece and
 * per-content caches absorb almost all tokenization and cold history looks fast.
 * Production text has ~470k distinct multi-token pieces, which is what a cold
 * assembly after a restart actually pays for.
 */
import type { Database } from "bun:sqlite";

/** Rows per role in the production thread, in the same proportions. */
const ROLE_MIX = {
	tool_result: 10_157,
	tool_call: 2_776,
	assistant: 1_213,
	developer: 427,
} as const;
const PRODUCTION_ROWS = 14_616;

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

export interface ProductionShapeThread {
	rows: number;
	chars: number;
}

/**
 * Inserts `scale * 14,616` messages into `threadId`. Deterministic for a given
 * seed. The caller creates the user and thread rows.
 */
export function seedProductionShapeThread(
	db: Database,
	threadId: string,
	opts: { scale?: number; seed?: number; startMs?: number } = {},
): ProductionShapeThread {
	const rand = mulberry32(opts.seed ?? 677);
	const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
	const hex = (n: number) => {
		let s = "";
		for (let i = 0; i < n; i++) s += "0123456789abcdef"[Math.floor(rand() * 16)];
		return s;
	};
	const uuid = () => `${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}`;
	const alnum = (n: number) => {
		const a = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
		let s = "";
		for (let i = 0; i < n; i++) s += a[Math.floor(rand() * a.length)];
		return s;
	};
	const COMMON = [
		"the",
		"and",
		"is",
		"on",
		"a",
		"to",
		"of",
		"in",
		"for",
		"not",
		"with",
		"that",
		"run",
		"test",
		"main",
	];
	const word = (): string => {
		const r = rand();
		if (r < 0.35) return pick(COMMON);
		if (r < 0.45) return String(Math.floor(rand() * 1e6));
		if (r < 0.52) return hex(8);
		if (r < 0.58)
			return `packages/${alnum(5).toLowerCase()}/src/${alnum(7).toLowerCase()}.ts:${Math.floor(rand() * 900)}`;
		if (r < 0.62) return `\`${alnum(4 + Math.floor(rand() * 8))}\``;
		const len = 2 + Math.floor(rand() * 10);
		let w = "";
		for (let i = 0; i < len; i++) w += "abcdefghijklmnopqrstuvwxyz"[Math.floor(rand() * 26)];
		return rand() < 0.1 ? `${w},` : rand() < 0.08 ? `${w}.\n` : w;
	};
	const prose = (n: number) => {
		const out: string[] = [];
		for (let i = 0; i < n; i++) out.push(word());
		return out.join(" ");
	};
	const tsv = (rows: number) => {
		const lines = ["id\tstatus\tnext_run_at\tlast_turn\tcost"];
		for (let i = 0; i < rows; i++) {
			lines.push(
				`${uuid()}\t${pick(["ran", "pending", "failed"])}\t2026-12-31T${String(Math.floor(rand() * 24)).padStart(2, "0")}:${String(Math.floor(rand() * 60)).padStart(2, "0")}:00.${hex(3)}Z\t${uuid()}\t${(rand() * 3).toFixed(6)}`,
			);
		}
		return lines.join("\n");
	};
	const thinking = (words: number) => ({
		type: "thinking",
		thinking: prose(words),
		signature: alnum(2_000 + Math.floor(rand() * 7_000)),
	});

	const scale = opts.scale ?? 1;
	const total = Math.max(8, Math.round(PRODUCTION_ROWS * scale));
	const insert = db.prepare(
		"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'local', 0)",
	);
	let t = opts.startMs ?? Date.parse("2026-12-01T00:00:00.000Z");
	let rows = 0;
	let chars = 0;
	const put = (role: string, content: string, tool: string | null, model: string | null) => {
		t += 1000;
		const at = new Date(t).toISOString();
		insert.run(`ps-${rows}`, threadId, role, content, model, tool, at, at);
		rows++;
		chars += content.length;
	};
	// Results per call and calls per assistant reply follow the role mix.
	const resultsPerCall = ROLE_MIX.tool_result / ROLE_MIX.tool_call;
	const callsPerReply = ROLE_MIX.tool_call / ROLE_MIX.assistant;
	const developerEvery = Math.round(PRODUCTION_ROWS / ROLE_MIX.developer);
	db.transaction(() => {
		put("user", prose(30), null, null);
		while (rows < total) {
			const calls = Math.max(1, Math.round(callsPerReply * (0.5 + rand())));
			for (let c = 0; c < calls && rows < total; c++) {
				const uses = Math.max(1, Math.round(resultsPerCall * (0.5 + rand())));
				const ids = Array.from({ length: uses }, () => `tooluse_${alnum(22)}`);
				const blocks: unknown[] = [thinking(150 + Math.floor(rand() * 250))];
				if (rand() < 0.45) blocks.push({ type: "text", text: prose(40) });
				for (const id of ids) {
					blocks.push({
						type: "tool_use",
						id,
						name: pick(["query", "boundless_shell", "boundless_read", "github"]),
						input: { command: prose(25), cwd: ".worktrees/x" },
					});
				}
				put("tool_call", JSON.stringify(blocks), null, "claude-opus-5-5");
				for (const id of ids) {
					if (rows >= total) break;
					const r = rand();
					const body =
						r < 0.43
							? JSON.stringify([
									{
										type: "text",
										text: `[boundless] host=7cf34dd659c0 cwd=/repo tool=boundless_shell\nExit code: 0\nstdout:\n${prose(150 + Math.floor(rand() * 350))}`,
									},
								])
							: r < 0.7
								? tsv(5 + Math.floor(rand() * 25))
								: prose(120 + Math.floor(rand() * 400));
					put("tool_result", body, id, null);
				}
				if (rows % developerEvery < uses + 1 && rows < total) {
					put("developer", `[notification from you] ${prose(120)}`, null, null);
				}
			}
			if (rows < total) {
				put(
					"assistant",
					JSON.stringify([
						thinking(200),
						{ type: "text", text: prose(250 + Math.floor(rand() * 300)) },
					]),
					null,
					"claude-opus-5-5",
				);
			}
		}
	})();
	return { rows, chars };
}
