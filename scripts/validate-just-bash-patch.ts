#!/usr/bin/env bun
/**
 * Validates that just-bash preserves UTF-8 through `cat` command substitution.
 *
 * Context (bound-agents/bound#33, #178): just-bash 2.x's `cat` builtin tagged
 * its output `stdoutEncoding: "binary"`, and command substitution dropped the
 * tag, so `--body "$(cat file.md)"` re-encoded raw UTF-8 octets — an em dash
 * (U+2014, `E2 80 94`) became `c3 a2 c2 80 c2 94` (rendered as `â`). bound
 * carried a `patchedDependencies` patch for it through 2.14.4. just-bash 3.0.2
 * fixed the output-boundary decoder upstream, so the patch is gone, but a
 * regression would silently corrupt every non-ASCII issue/PR body again.
 *
 * This script runs `$(cat FILE)` with non-ASCII content through a bare
 * just-bash and confirms the bytes round-trip — a behavioral check that
 * survives chunk-filename changes and internal refactors.
 *
 * Run: bun run scripts/validate-just-bash-patch.ts
 * Wired into: bun check (pre-commit / CI gate)
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Bash, defineCommand, InMemoryFs } from "just-bash";

/**
 * A sample containing characters whose UTF-8 encodings begin with bytes that a
 * latin1 mis-decode corrupts: em dash (U+2014), check mark (U+2713), and CJK.
 */
const SAMPLE = "em—dash ✓ 日本語 🚀";

function resolveJustBashVersion(): string | null {
	try {
		const entry = Bun.resolveSync("just-bash", process.cwd());
		// entry = .../just-bash/dist/bundle/index.js → walk up to package.json
		let dir = dirname(entry);
		for (let i = 0; i < 6; i++) {
			try {
				const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
				if (pkg.name === "just-bash") return pkg.version as string;
			} catch {
				// not the package root yet; keep walking up
			}
			dir = dirname(dir);
		}
	} catch {
		return null;
	}
	return null;
}

async function commandSubstitutionPreservesUtf8(): Promise<{ ok: boolean; captured: string }> {
	let captured = "";
	const probe = defineCommand("probe", async (argv: string[]) => {
		captured = argv[0] ?? "";
		return { stdout: "", stderr: "", exitCode: 0 };
	});
	// InMemoryFs forces just-bash's builtin `cat` (no host /usr/bin/cat), matching
	// the production sandbox which backs file tools with the VFS.
	const bash = new Bash({ customCommands: [probe], fs: new InMemoryFs() });
	await bash.exec(`printf '%s' ${JSON.stringify(SAMPLE)} > /tmp/probe.txt`);
	await bash.exec('probe "$(cat /tmp/probe.txt)"');
	return { ok: captured === SAMPLE, captured };
}

function hex(s: string): string {
	return Buffer.from(s, "utf8").toString("hex");
}

async function main(): Promise<void> {
	const resolvedVersion = resolveJustBashVersion();
	const { ok, captured } = await commandSubstitutionPreservesUtf8();

	if (ok) {
		console.log(`just-bash UTF-8 command substitution: ok (just-bash@${resolvedVersion ?? "?"})`);
		process.exit(0);
	}

	console.error("just-bash UTF-8 command substitution: BROKEN\n");
	console.error("  `$(cat FILE)` corrupted non-ASCII bytes (bound-agents/bound#33, #178):");
	console.error(`    expected: ${JSON.stringify(SAMPLE)}  hex=${hex(SAMPLE)}`);
	console.error(`    actual:   ${JSON.stringify(captured)}  hex=${hex(captured)}`);
	console.error(
		`\n  just-bash@${resolvedVersion ?? "?"} regressed the output-boundary UTF-8 decoding fixed in 3.0.2.
  Fix: pin a just-bash release without the regression, or cut a patch with
    bun patch just-bash   # repair the cat / substitution decoding
    bun patch --commit node_modules/just-bash`,
	);
	process.exit(1);
}

main();
