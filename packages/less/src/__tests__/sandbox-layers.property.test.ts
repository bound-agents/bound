import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { type SandboxOverride, SandboxOverrideStore } from "../tools/sandbox-override";
import {
	DISABLED_SANDBOX,
	guardReadTarget,
	guardWriteTarget,
	isReadDenied,
	type ResolvedSandboxConfig,
	resolveSandboxConfig,
} from "../tools/sandbox-policy";

const keys = ["", "0", "1", "-1", "__proto__", "a:b|c"] as const;

test("resolving a new sandbox config with empty lists does not retain base paths", () => {
	const home = tmpdir();
	// A missing cwd fails git discovery without probing the enclosing checkout.
	const cwd = join(home, "sandbox-property-missing", "work");
	const chunk = fc.array(fc.constantFrom("0", "1", "-1", "__proto__"), {
		minLength: 1,
		maxLength: 4,
	});
	fc.assert(
		fc.property(chunk, chunk, chunk, (deny, read, write) => {
			const base = resolveSandboxConfig(
				{ denyRead: deny, readPaths: read, writablePaths: write.map((name) => join(home, name)) },
				cwd,
				home,
			);
			expect(base.denyRead).toEqual([...new Set(deny)].map((name) => join(home, name)));
			expect(base.readPaths).toEqual([...new Set(read)].map((name) => join(home, name)));
			const replacement = resolveSandboxConfig(
				{ ...base, denyRead: [], readPaths: [], writablePaths: [] },
				cwd,
				home,
			);
			expect(replacement.denyRead ?? []).toEqual([]);
			expect(replacement.readPaths ?? []).toEqual([]);
			expect(replacement.writablePaths).toEqual([]);
		}),
		{ numRuns: 8 },
	);
});

test("captured per-thread resolvers refine an override journal and preserve deny-read precedence", () => {
	const dir = mkdtempSync(join(tmpdir(), "sandbox-override-property-"));
	try {
		const cwd = realpathSync(dir);
		const denied = join(cwd, "0");
		mkdirSync(denied);
		const pathParts = fc.constantFrom("0", "1", "-1", "__proto__");
		const operation = fc.record({
			id: fc.constantFrom(...keys),
			action: fc.constantFrom("clear", "off", "allow", "add", "reject"),
			paths: fc.array(pathParts, { maxLength: 4 }),
		});
		fc.assert(
			fc.property(
				fc.array(pathParts, { minLength: 1, maxLength: 4 }),
				fc.array(operation, { minLength: 3, maxLength: 12 }),
				fc.boolean(),
				(basePaths, ops, eager) => {
					const base = {
						writablePaths: basePaths.map((part) => join(cwd, part)),
						readPaths: [denied],
						denyRead: [denied],
						env: { FIXTURE: "1" },
						network: "blocked",
						enabled: true,
						onUnavailable: "error",
					} satisfies ResolvedSandboxConfig;
					const store = new SandboxOverrideStore();
					const resolvers = keys.map((key) => store.resolverFor(key));
					const journal: { id: string; override: SandboxOverride | undefined }[] = [];
					const current = (id: string) => journal.findLast((record) => record.id === id)?.override;
					const observe = () => {
						for (const [i, key] of keys.entries()) {
							const wanted = current(key);
							const resolved = resolvers[i](base);
							expect(resolved).toEqual(
								wanted?.mode === "off"
									? DISABLED_SANDBOX
									: wanted?.mode === "allow"
										? {
												...base,
												writablePaths: Array.from(
													new Set([...base.writablePaths, ...wanted.writablePaths]),
												),
											}
										: base,
							);
							expect(store.get(key)).toEqual(wanted);
						}
					};
					store.set(keys[0], { mode: "allow", writablePaths: [] });
					journal.push({ id: keys[0], override: { mode: "allow", writablePaths: [] } });
					if (eager) observe();
					for (const { id, action, paths } of ops) {
						let override: SandboxOverride | undefined;
						if (action === "reject") {
							expect(store.addWritablePath(id, "missing", cwd).ok).toBe(false);
						} else if (action === "add") {
							expect(store.addWritablePath(id, "0", cwd)).toEqual({ ok: true, value: denied });
							const before = current(id);
							override = {
								mode: "allow",
								writablePaths: [
									...(before?.mode === "allow" ? before.writablePaths : []),
									...(before?.mode === "allow" && before.writablePaths.includes(denied)
										? []
										: [denied]),
								],
							};
						} else if (action === "clear") store.clear(id);
						else {
							override =
								action === "off"
									? { mode: "off" }
									: { mode: "allow", writablePaths: paths.map((part) => join(cwd, part)) };
							store.set(id, override);
						}
						if (action !== "reject") journal.push({ id, override });
						if (eager) observe();
					}
					observe();
					for (const resolver of [resolvers[0], resolvers[keys.indexOf(ops[ops.length - 1].id)]]) {
						const effective = resolver(base);
						for (const [path, underDeny] of [
							[denied, true],
							[join(denied, "1"), true],
							[join(denied, "..notes"), true],
							[join(cwd, "01"), false],
							[join(cwd, "..notes"), false],
						] as const) {
							const blocked = effective.enabled && underDeny;
							expect(isReadDenied(path, effective)).toBe(blocked);
							expect(guardReadTarget("read", path, cwd, effective) !== null).toBe(blocked);
							expect(guardWriteTarget("write", path, cwd, effective) !== null).toBe(blocked);
						}
					}
				},
			),
			{ numRuns: 55 },
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
