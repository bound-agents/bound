import { expect } from "bun:test";
import { test } from "node:test";
import { createClusterFs } from "../cluster-fs";
import { UNKERNEL_DISTRO_NAMES } from "../unkernel/distro";
import { checkUnkernelSupport, createUnkernelExecutor } from "../unkernel/executor";

// Run with BOUND_LIVE_SANDBOX_NET=1 bun test packages/sandbox/src/__tests__/unkernel-tls.integration.test.ts
const live = process.env.BOUND_LIVE_SANDBOX_NET === "1";
const support = checkUnkernelSupport();
const clients = {
	wget: "wget -T 15 -O /dev/null",
	curl: "curl --disable --silent --show-error --fail --max-time 15 --output /dev/null",
};
const hosts = ["badssl.com", "expired.badssl.com", "self-signed.badssl.com"] as const;

for (const name of [...UNKERNEL_DISTRO_NAMES, "builtin"] as const) {
	test(
		`${name}: HTTPS fails closed (#728)`,
		{ skip: !live || !support.supported, timeout: 300_000 },
		async (t) => {
			const executor = createUnkernelExecutor({
				clusterFs: createClusterFs({ hostName: "test", syncEnabled: false }),
				distro: name === "builtin" ? { kind: "builtin" } : { kind: "named", name },
				network: "allow",
				timeoutMs: 30_000,
			});
			try {
				const boot = await executor.exec("true", { signal: AbortSignal.timeout(90_000) });
				// Skip only environment-level startup denials, not broken images or failed TLS probes.
				if (
					/^unkernel: boot failed:.*(?:operation not permitted|permission denied|\bEPERM\b|\bEACCES\b)/is.test(
						boot.stderr,
					)
				) {
					const reason = `[${name}] guest boot unavailable: ${boot.stderr.trim()}`;
					console.info(reason);
					t.skip(reason);
					return;
				}
				expect(boot.exitCode, boot.stderr).toBe(0);
				expect(executor.activeDistro?.name ?? "builtin").toBe(name);

				const failures: string[] = [];
				for (const client of ["wget", "curl"] as const) {
					if (client === "curl") {
						const probe = await executor.exec("command -v curl || exit 1");
						if (probe.exitCode === 1 && !probe.stderr) {
							console.info(`[${name}] curl not installed`);
							continue;
						}
						expect(probe.exitCode, probe.stderr).toBe(0);
					}
					for (const host of name === "builtin" ? [hosts[0]] : hosts) {
						const url = `https://${host}/`;
						const result = await executor.exec(`${clients[client]} ${url}`);
						const stderr = result.stderr.trim();
						const details = `[${name}] ${client} ${url}: exit ${result.exitCode}${stderr ? `\n${stderr}` : ""}`;
						console.info(details);
						const expected =
							name === "builtin"
								? result.exitCode !== 0 && /bad address|could not resolve host/i.test(stderr)
								: host === "badssl.com"
									? result.exitCode === 0
									: result.exitCode !== 0 && /certificate/i.test(stderr);
						if (!expected || result.aborted || result.timedOut) failures.push(details);
					}
				}
				expect(executor.bootCount).toBe(1);
				expect(failures).toEqual([]);
			} finally {
				await executor.dispose();
			}
		},
	);
}
