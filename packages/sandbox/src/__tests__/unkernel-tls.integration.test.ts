import { expect } from "bun:test";
import { test } from "node:test";
import { createClusterFs } from "../cluster-fs";
import { UNKERNEL_DISTRO_NAMES } from "../unkernel/distro";
import { checkUnkernelSupport, createUnkernelExecutor } from "../unkernel/executor";
import { createTlsFixture, TLS_HOST } from "./tls-fixture";

// Run with BOUND_LIVE_SANDBOX_NET=1 bun test packages/sandbox/src/__tests__/unkernel-tls.integration.test.ts
// Requires openssl on the host and the named guest images. TLS itself uses no public endpoints.
const live = process.env.BOUND_LIVE_SANDBOX_NET === "1";
const support = checkUnkernelSupport();
const clients = {
	wget: "wget -T 15 -O /dev/null",
	curl: "curl --disable --silent --show-error --fail --max-time 15 --output /dev/null",
};

for (const name of UNKERNEL_DISTRO_NAMES) {
	test(
		`${name}: trusts a valid certificate and rejects expired and self-signed certificates (#728)`,
		{ skip: !live || !support.supported, timeout: 300_000 },
		async () => {
			const fixture = createTlsFixture();
			const servers = new Map<number, ReturnType<typeof Bun.serve>>();
			const hits: string[] = [];
			const clusterFs = createClusterFs({ hostName: "test", syncEnabled: false });
			const executor = createUnkernelExecutor({
				clusterFs,
				distro: { kind: "named", name },
				network: "allow",
				// Exact fixture routes on this executor only; no external guard override.
				internalRoutes: () =>
					[...servers].map(([port, server]) => ({
						host: TLS_HOST,
						port,
						target: { host: "127.0.0.1", port: server.port as number },
					})),
				timeoutMs: 30_000,
			});
			try {
				for (const [i, { name: kind, cert, key }] of fixture.cases.entries()) {
					servers.set(
						8443 + i,
						Bun.serve({
							hostname: "127.0.0.1",
							port: 0,
							tls: { cert, key },
							fetch() {
								hits.push(kind);
								return new Response("verified fixture");
							},
						}),
					);
				}
				await clusterFs.writeFile("/tmp/tls-fixture-ca.pem", fixture.ca);
				const boot = await executor.exec(
					"cat /tmp/tls-fixture-ca.pem >> /etc/ssl/certs/ca-certificates.crt",
					{
						signal: AbortSignal.timeout(90_000),
					},
				);
				expect(boot.exitCode, boot.stderr).toBe(0);
				expect(executor.activeDistro?.name).toBe(name);

				const curl = await executor.exec("command -v curl || exit 1");
				const available = ["wget"] as (keyof typeof clients)[];
				if (curl.exitCode === 1 && !curl.stderr && !curl.aborted && !curl.timedOut) {
					console.info(`[${name}] curl not installed`);
				} else {
					expect(curl.exitCode, curl.stderr).toBe(0);
					available.push("curl");
				}
				for (const client of available) {
					for (const [i, { name: kind }] of fixture.cases.entries()) {
						const result = await executor.exec(
							`${clients[client]} https://${TLS_HOST}:${8443 + i}/`,
						);
						const details = `[${name}] ${client} ${kind}: exit ${result.exitCode}\n${result.stderr.trim()}`;
						console.info(details);
						expect(result.timedOut || result.aborted, details).toBe(false);
						if (kind === "valid") {
							expect(result.exitCode, details).toBe(0);
						} else {
							expect(result.exitCode, details).not.toBe(0);
							expect(result.stderr, details).toMatch(/certificate/i);
						}
					}
				}
				expect(hits).toEqual(available.map(() => "valid"));
				expect(executor.bootCount).toBe(1);
			} finally {
				try {
					await executor.dispose();
				} finally {
					for (const server of servers.values()) server.stop(true);
				}
			}
		},
	);
}

test(
	"builtin: HTTPS without a fixture route fails DNS (#728)",
	{
		skip: !live || !support.supported,
		timeout: 300_000,
	},
	async () => {
		const executor = createUnkernelExecutor({
			clusterFs: createClusterFs({ hostName: "test", syncEnabled: false }),
			distro: { kind: "builtin" },
			network: "allow",
			timeoutMs: 30_000,
		});
		try {
			const boot = await executor.exec("true", { signal: AbortSignal.timeout(90_000) });
			expect(boot.exitCode, boot.stderr).toBe(0);
			expect(executor.activeDistro?.name ?? "builtin").toBe("builtin");
			for (const client of ["wget", "curl"] as const) {
				if (client === "curl") {
					const probe = await executor.exec("command -v curl || exit 1");
					if (probe.exitCode === 1 && !probe.stderr && !probe.aborted && !probe.timedOut) continue;
					expect(probe.exitCode, probe.stderr).toBe(0);
				}
				const result = await executor.exec(`${clients[client]} https://${TLS_HOST}/`);
				expect(result.timedOut || result.aborted, result.stderr).toBe(false);
				expect(result.exitCode, result.stderr).not.toBe(0);
				expect(result.stderr).toMatch(/bad address|could not resolve host/i);
			}
			expect(executor.bootCount).toBe(1);
		} finally {
			await executor.dispose();
		}
	},
);
