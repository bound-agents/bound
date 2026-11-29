import { afterEach } from "bun:test";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { justBashWorkerRewritePlugin } from "./just-bash-worker-rewrite-plugin";
import { svelteTestPlugin } from "./svelte-test-plugin";

declare global {
	// Populated lazily only when a test imports ink-testing-library.
	var __boundInkTestingCleanup__: (() => void) | undefined;
}

// Ink 8 + React 19 keeps unmounted test trees subscribed and ticking across
// tests unless `ink-testing-library`'s `cleanup()` runs after each test. Hook
// it lazily on load so non-TUI packages never import React or Ink.
Bun.plugin({
	name: "bound-ink-testing-cleanup",
	setup(build) {
		build.onLoad({ filter: /[\\/]ink-testing-library[\\/]build[\\/]index\.js$/ }, (args) => ({
			contents: `${readFileSync(args.path, "utf8")}\nglobalThis.__boundInkTestingCleanup__ = cleanup;\n`,
			loader: "js",
		}));
	},
});

afterEach(() => {
	globalThis.__boundInkTestingCleanup__?.();
});

// Register the just-bash worker-path rewrite as a runtime plugin so `bun test`
// spawns the SHIMMED materialized worker — identical to the compiled `bound`
// binary, which applies the same plugin at `Bun.build` time. Without this, a
// js-exec/python3 command run through `createSandbox` resolves `new Worker(new
// URL("./js-exec-worker.js", import.meta.url))` to the raw node_modules worker,
// whose top-level `import { stripTypeScriptTypes } from "node:module"` Bun
// cannot link, so the worker dies and the command hangs to its deadman timer
// (bound#157). The rewrite redirects the chunk's `new URL(...)` to consult
// `globalThis.__boundSandboxWorkerPath__`, populated by
// `materializeSandboxRuntime()` inside `createSandbox()`. The onLoad hook is
// lazy: it fires only when a test actually imports a just-bash worker chunk.
Bun.plugin(justBashWorkerRewritePlugin());

// Compile .svelte imports so component tests run real component code and
// coverage measures it (see svelte-test-plugin.ts).
Bun.plugin(svelteTestPlugin(join(import.meta.dir, "..")));

// Never launch a real browser from a test. `bound login` falls back to the
// platform opener when no `openBrowser` is injected; a test that covers that
// fallback would otherwise open its fixture URL (https://idp.example/...) in the
// operator's default browser on every run.
process.env.BOUND_NO_BROWSER = "1";

if (!process.env.LOG_LEVEL) {
	process.env.LOG_LEVEL = "silent";
	process.env.BOUND_LOG_STDERR = "0";
}

// Pin color OFF for the whole test run. ink-testing-library frame-capture tests
// (packages/less) assert on plain-text frames, but chalk derives its color level
// from supports-color, which keys off process.stdout.isTTY when FORCE_COLOR is
// unset. So the same TUI test renders plain when the suite is piped (CI, an
// editor task) and ANSI-laden when stdout is a real terminal (an interactive
// `git commit` driving the pre-commit hook) — the inverse-video cursor cell and
// [remote] tool prefix then carry SGR codes into the captured frame and the
// toBe / toContain assertions fail. FORCE_COLOR takes precedence over TTY
// detection and chalk reads its level once at import, so setting it here (before
// any test imports chalk) makes frame output deterministic regardless of how the
// suite was launched. Honors an explicit override for local color debugging.
if (process.env.FORCE_COLOR === undefined) {
	process.env.FORCE_COLOR = "0";
}

// createSandbox() materializes the embedded WASM workers to disk, defaulting
// to ~/.bound/sandbox-runtime/. Under test that pollutes the developer's real
// bound install, and under the boundless mxc sandbox (seatbelt/bubblewrap)
// writes outside cwd + the system temp dir are denied — so the whole sandbox
// suite died with `EPERM: mkdir '~/.bound/...'` when run through boundless.
// Redirect materialization into $TMPDIR, which the sandbox allows and which is
// safe to share: the materializer keys each binary's assets under a content
// hash subdir + .ready marker, so a stable base path caches the ~30MB copy
// across runs instead of re-copying every time.
if (!process.env.BOUND_SANDBOX_RUNTIME_ROOT) {
	process.env.BOUND_SANDBOX_RUNTIME_ROOT = join(tmpdir(), "bound-sandbox-runtime-test");
}

// Tests run on a single host with no sync, so the cross-host lease-verification
// settle wait in scheduler.runTask provides no value here and only eats into
// the waitFor budgets of scheduler tests. The verification logic itself still
// runs (catches local bugs); only the heuristic settle delay is skipped.
if (!process.env.BOUND_LEASE_VERIFY_SETTLE_MS) {
	process.env.BOUND_LEASE_VERIFY_SETTLE_MS = "0";
}

// The introspect tool polls the target thread's messages on a 2s interval in
// production. Tests exercise the full polling loop (dispatch -> poll -> detect
// response / timeout / error) and pay one or more full 2s sleeps each, which
// dominated the agent suite wall time (~14s in introspect.test.ts alone). The
// polling LOGIC still runs unchanged; only the inter-poll sleep is collapsed.
if (!process.env.BOUND_INTROSPECT_POLL_INTERVAL_MS) {
	process.env.BOUND_INTROSPECT_POLL_INTERVAL_MS = "5";
}
