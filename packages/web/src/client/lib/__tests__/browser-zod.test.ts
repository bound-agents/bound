import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

// Use a fresh process: Zod caches the eval probe and shares config across imports.
function runBrowserZodProbe(jitless: boolean) {
	const result = Bun.spawnSync({
		cmd: [
			process.execPath,
			"-e",
			`
			if (${jitless}) await import("./browser-zod.ts");
			const { z } = await import("zod");
			let attempts = 0;
			globalThis.Function = new Proxy(Function, {
				construct() { attempts++; throw new EvalError("blocked by CSP"); },
				apply() { attempts++; throw new EvalError("blocked by CSP"); },
			});
			const schema = z.object({ path: z.string() });
			const valid = schema.parse({ path: "/doc.txt" });
			const invalid = schema.safeParse({ path: 1 });
			console.log(JSON.stringify([attempts, valid, invalid.success]));
		`,
		],
		cwd: fileURLToPath(new URL("../", import.meta.url)),
	});
	expect(result.stderr.toString()).toBe("");
	expect(result.exitCode).toBe(0);
	return JSON.parse(result.stdout.toString());
}

test("browser Zod validates objects without probing string compilation", () => {
	expect(runBrowserZodProbe(true)).toEqual([0, { path: "/doc.txt" }, false]);
});

test("without jitless, browser Zod attempts string compilation once", () => {
	expect(runBrowserZodProbe(false)).toEqual([1, { path: "/doc.txt" }, false]);
});
