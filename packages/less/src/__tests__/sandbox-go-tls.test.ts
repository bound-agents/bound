import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { checkSandboxAvailable, spawnSandboxed } from "../tools/sandbox";
import type { ResolvedSandboxConfig } from "../tools/sandbox-policy";

/**
 * Live Go TLS through the boundless sandbox (#345). On macOS, Go's
 * `crypto/x509` verifies certificate chains through Security.framework, which
 * calls trustd over Mach IPC; without the `TLS_TRUST_MACH_LOOKUPS` grant every
 * handshake fails with `x509: OSStatus -26276` while `curl` (CA bundle file)
 * succeeds. On Linux, Go reads `/etc/ssl` CA files through bubblewrap's read
 * grant, so the same check guards against a regression there.
 *
 * Gating mirrors `sandbox.test.ts`: the suite runs only where mxc can contain
 * and the runner is not itself inside a sandbox (an outer seatbelt rejects the
 * inner `sandbox_init`). Windows uses the lowbox, not this spawn path. In CI a
 * missing Go toolchain is an error rather than a skip, so a dropped
 * `actions/setup-go` step cannot turn the suite silently green.
 */
const MISE_GO = "/Users/lucalc/.local/share/mise/installs/go/1.24.5/bin/go";
const goBin = Bun.which("go") ?? (existsSync(MISE_GO) ? MISE_GO : null);
if (!goBin && process.env.CI && process.platform !== "win32") {
	throw new Error("[sandbox-go-tls.test] Go toolchain not found on PATH; CI must install it");
}

const sandboxAvailability = await checkSandboxAvailable();
const sandboxLive = sandboxAvailability.supported;
if (!sandboxLive) {
	console.warn(`[sandbox-go-tls.test] live Go TLS skipped: ${sandboxAvailability.reason}`);
}

const nestedRunner = (() => {
	const probe = join(homedir(), `.boundless-nesting-probe-${randomBytes(4).toString("hex")}`);
	try {
		writeFileSync(probe, "probe");
		rmSync(probe, { force: true });
		return false;
	} catch (e) {
		const code = (e as NodeJS.ErrnoException).code;
		if (code !== "EPERM" && code !== "EACCES") throw e;
		console.warn(`[sandbox-go-tls.test] live Go TLS skipped: nested sandbox (${code})`);
		return true;
	}
})();

const PROBE_SOURCE = `package main

import (
	"fmt"
	"net/http"
	"os"
	"time"
)

func main() {
	client := http.Client{Timeout: 20 * time.Second}
	resp, err := client.Get("https://api.github.com/")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	defer resp.Body.Close()
	fmt.Printf("tls-ok %d\\n", resp.StatusCode)
}
`;

describe.skipIf(!sandboxLive || nestedRunner || process.platform === "win32" || !goBin)(
	"spawnSandboxed (Go TLS verification)",
	() => {
		const cfg: ResolvedSandboxConfig = {
			enabled: true,
			writablePaths: [],
			network: "open",
			onUnavailable: "passthrough",
		};
		let dir = "";
		let binPath = "";

		beforeAll(() => {
			// Build unsandboxed so go-build cache writes stay out of the measurement.
			dir = mkdtempSync(join(tmpdir(), "bound-go-tls-"));
			writeFileSync(join(dir, "main.go"), PROBE_SOURCE);
			binPath = join(dir, "gotls");
			const build = spawnSync(goBin as string, ["build", "-o", binPath, "main.go"], {
				cwd: dir,
				encoding: "utf-8",
				// Keep the build cache inside the scratch dir so the test leaves nothing behind.
				env: { ...process.env, GOCACHE: join(dir, "gocache"), GOTMPDIR: dir },
			});
			if (build.status !== 0) {
				throw new Error(`go build failed (${build.status}): ${build.stderr}`);
			}
		}, 120_000);

		afterAll(() => {
			if (dir) cleanupTmpDirSync(dir);
		});

		it("completes a TLS handshake with system trust inside the sandbox", async () => {
			// cwd must be process.cwd(): see the note in sandbox.test.ts.
			const proc = await spawnSandboxed(`"${binPath}"`, process.cwd(), cfg);
			const [code, stdout, stderr] = await Promise.all([
				proc.exited,
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
			]);
			expect(stderr).not.toContain("x509");
			expect(code).toBe(0);
			expect(stdout).toContain("tls-ok");
		}, 60_000);
	},
);
