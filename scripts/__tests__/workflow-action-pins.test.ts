import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const directory = join(import.meta.dir, "../../.github/workflows");
const workflows = readdirSync(directory).filter((name) => /\.ya?ml$/.test(name));

test.each(workflows)("%s pins external actions with a version comment", (name) => {
	const text = readFileSync(join(directory, name), "utf8");
	for (const [, value] of text.matchAll(/^\s*(?:-\s+)?uses:\s*(.+)$/gm)) {
		if (/^["']?\.\//.test(value)) continue;
		expect(value).toMatch(/^(["']?)[\w./-]+@[a-f0-9]{40}\1\s+# v\d+(?:\.\d+){0,2}\s*$/);
	}
});
