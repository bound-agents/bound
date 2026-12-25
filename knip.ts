import type { KnipConfig } from "knip";

// Dead-code gate (`bun run knip`). Test files count as usage: the bun plugin
// treats `*.test.ts` as entries, so helpers exported for tests stay live.
// Every suppression below carries the reason it cannot be statically traced.
const config: KnipConfig = {
	workspaces: {
		".": {
			entry: ["scripts/*.ts", "scripts/__tests__/**/*.ts", "e2e/**/*.ts"],
			project: ["scripts/**/*.ts", "e2e/**/*.ts"],
			ignoreDependencies: [
				// Pinned so node-gyp's lifecycle deps resolve for the kotlin postinstall build.
				"abbrev",
				"node-gyp",
				"nopt",
				// Root scripts resolve these from the hoisted workspace packages that declare them.
				"svelte",
				/^tree-sitter(-.+)?$/,
			],
		},
		"packages/cli": {
			// Spawned by path from the supervisor tests, not imported.
			entry: ["src/**/__tests__/fixtures/*.ts"],
			project: ["src/**/*.ts"],
		},
		"packages/less": {
			// Fixtures are spawned by path; benchmarks run directly under Bun.
			entry: [
				"src/boundless.tsx",
				"src/**/__tests__/fixtures/*.ts",
				"scripts/bench-query-pane.tsx",
			],
			project: ["src/**/*.{ts,tsx}"],
			// Windows system binaries the lowbox tests spawn to inspect ACLs and PATH resolution.
			ignoreBinaries: ["icacls", "icacls.exe", "where"],
		},
		"packages/web": {
			entry: ["scripts/**/*.ts"],
			project: ["src/**/*.{ts,svelte}", "scripts/**/*.ts"],
		},
		"packages/docs": {
			entry: ["scripts/*.ts", "src/sidebar.ts"],
			ignoreDependencies: [
				// Direct dep so Vite externalizes it: Starlight imports satteri, and the bundled
				// copy cannot resolve its native @bruits/satteri-* binding from dist/.prerender.
				"satteri",
			],
		},
		"packages/agent": {
			// query-worker.ts is also run directly as a child process (query-pool.ts).
			entry: ["scripts/**/*.ts", "src/tools/query-worker.ts"],
			project: ["src/**/*.ts", "scripts/**/*.ts"],
		},
		"packages/sync": {
			// Spawned by path from source; the compiled CLI imports this directly.
			entry: [
				"src/recovery-verification-worker.ts",
				"src/**/__tests__/fixtures/recovery-worker.ts",
			],
			project: ["src/**/*.ts"],
		},
		"packages/shared": {
			entry: ["scripts/**/*.ts"],
			project: ["src/**/*.ts", "scripts/**/*.ts"],
			ignoreDependencies: [
				// Loaded by string name in scripts/probe-read-structure-grammars.ts (grammar candidates).
				"tree-sitter-c-sharp",
				"tree-sitter-lua",
				"tree-sitter-php",
				"tree-sitter-sql",
			],
		},
		"packages/*": {
			project: ["src/**/*.ts"],
		},
	},
};

export default config;
