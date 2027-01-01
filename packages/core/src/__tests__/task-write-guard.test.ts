import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// #1112: every synced write to `tasks` goes through the core helpers that keep its
// ordering keys (insertRow, updateRow, updateRowIf, softDelete, logTaskCasWrite).
// Any other write that can reach `tasks` is listed here with the reason its keys are safe.

const PACKAGES = join(import.meta.dir, "..", "..", "..");

/** Each pattern runs over the whole file, so SQL split across lines is found too. */
const PATTERNS: Record<string, RegExp> = {
	// UPDATE tasks / INSERT [OR x] INTO tasks / REPLACE INTO tasks, across line breaks.
	raw: /\b(UPDATE|INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO)\s+tasks\b/gi,
	// A table name interpolated into a write: can be `tasks` at run time.
	dynamic: /\b(UPDATE|INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO)\s+\$\{/gi,
	// Kysely writes.
	kysely: /\.(updateTable|insertInto|replaceInto)\(\s*["'`]tasks["'`]/g,
	// A hand-built change-log entry for tasks, which may carry a partial row.
	changeLog: /createChangeLogEntry\(\s*[\w.]+\s*,\s*["'`]tasks["'`]/g,
};

type Kind = keyof typeof PATTERNS;

export function scan(text: string): Partial<Record<Kind, number>> {
	const out: Partial<Record<Kind, number>> = {};
	for (const [kind, re] of Object.entries(PATTERNS) as [Kind, RegExp][]) {
		const n = text.match(re)?.length ?? 0;
		if (n > 0) out[kind] = n;
	}
	return out;
}
const ALLOWED: Record<string, { found: Partial<Record<Kind, number>>; why: string }> = {
	"agent/src/scheduler.ts": {
		found: { raw: 3 },
		why: "three CAS claims/starts, each followed by logTaskCasWrite (checked below)",
	},
	"agent/src/task-resolution.ts": {
		found: { raw: 2 },
		why: "host-local no_history repair via dangerouslyExecuteRawWrite; not synced",
	},
	"core/src/change-log.ts": {
		found: { raw: 1, dynamic: 6, changeLog: 1 },
		why: "the helpers themselves: stampTaskKeys, logTaskCasWrite (full row), insertRow/updateRow/updateRowIf/softDelete and the restore writers writeRestoredRow/tombstoneRestoredRow",
	},
	"core/src/schema.ts": {
		found: { dynamic: 2 },
		why: "table rebuild copies rows unchanged (INSERT ... SELECT * FROM _old); keys copy with them",
	},
	"sync/src/reducers.ts": {
		found: { dynamic: 10, raw: 3 },
		why: "applies a peer's row as sent; a keyless winning tasks copy clears keys (withClearedTaskKeys); chunk appends never target tasks. The three raw tasks writes are the keyed merge (#1112: applyLWWReducer's update, upsertKeyedTaskCopy's insert and update), which write mergeTaskRows' output and never clear keys",
	},
	"sync/src/recovery-merge.ts": {
		found: { dynamic: 1 },
		why: "recovery applies a full row image with every column, keys included (page columns must equal the local schema)",
	},
};
function sources(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		if (name === "node_modules" || name === "__tests__" || name === "dist") continue;
		const path = join(dir, name);
		if (statSync(path).isDirectory()) sources(path, out);
		else if (/\.(ts|tsx)$/.test(name) && !/\.test\.ts$/.test(name)) out.push(path);
	}
	return out;
}

function allSources(): Map<string, string> {
	const files = new Map<string, string>();
	for (const pkg of readdirSync(PACKAGES)) {
		const src = join(PACKAGES, pkg, "src");
		try {
			statSync(src);
		} catch {
			continue;
		}
		for (const file of sources(src))
			files.set(relative(PACKAGES, file).replaceAll("\\", "/"), readFileSync(file, "utf8"));
	}
	return files;
}

describe("task writes go through the key-keeping helpers (#1112)", () => {
	it("no unlisted write that can reach tasks", () => {
		const found: Record<string, Partial<Record<Kind, number>>> = {};
		for (const [file, text] of allSources()) {
			const hits = scan(text);
			if (Object.keys(hits).length > 0) found[file] = hits;
		}
		const expected = Object.fromEntries(Object.entries(ALLOWED).map(([f, v]) => [f, v.found]));
		expect(found).toEqual(expected);
	});

	it("each raw claim and start in scheduler.ts is followed by logTaskCasWrite", () => {
		const text = allSources().get("agent/src/scheduler.ts") ?? "";
		const re = /UPDATE\s+tasks\b/g;
		let count = 0;
		for (let m = re.exec(text); m; m = re.exec(text)) {
			count++;
			const next = text.slice(m.index, m.index + 1200);
			expect(next).toMatch(/logTaskCasWrite\(/);
			expect(text.slice(Math.max(0, m.index - 600), m.index)).toMatch(/readTaskRowForWrite\(/);
		}
		expect(count).toBe(3);
	});

	it("catches a planted example of each bypass", () => {
		expect(scan('db.run(`UPDATE tasks\n  SET status = "x"`)')).toEqual({ raw: 1 });
		expect(scan("db.run(`INSERT OR REPLACE INTO tasks (id) VALUES (?)`)")).toEqual({ raw: 1 });
		expect(scan("db.run(`UPDATE ${table} SET a = ?`)")).toEqual({ dynamic: 1 });
		expect(scan("db.run(`INSERT INTO ${event.table_name} (id)`)")).toEqual({ dynamic: 1 });
		expect(scan('k.updateTable("tasks").set({})')).toEqual({ kysely: 1 });
		expect(scan("k.insertInto(\n 'tasks').values({})")).toEqual({ kysely: 1 });
		expect(scan('createChangeLogEntry(this.ctx.db, "tasks", id, site, { status })')).toEqual({
			changeLog: 1,
		});
		expect(scan('createChangeLogEntry(\n\tdb,\n\t"tasks",')).toEqual({ changeLog: 1 });
	});
});
