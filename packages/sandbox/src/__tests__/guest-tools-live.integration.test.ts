import { expect } from "bun:test";
import { test } from "node:test";
import { createKernel } from "unkernel";
import { createClusterFs } from "../cluster-fs";
import { loadUnkernelKernel } from "../unkernel/assets";
import type { UnkernelDistroSpec } from "../unkernel/distro";
import { resolveUnkernelDistro } from "../unkernel/distro";
import {
	checkUnkernelSupport,
	createUnkernelExecutor,
	UNKERNEL_BUILTIN_PATH,
	UNKERNEL_GUEST_PATH,
} from "../unkernel/executor";
import { GUEST_TOOLS_DIR } from "../unkernel/guest-tools";

// #1030 acceptance: the guest baseline works in a fresh guest with no network.
// The named image is fetched (provisioned) first; every boot below is jailed.
// Run with BOUND_LIVE_SANDBOX_NET=1 bun test packages/sandbox/src/__tests__/guest-tools-live.integration.test.ts
const live = process.env.BOUND_LIVE_SANDBOX_NET === "1";
const support = checkUnkernelSupport();

const MCP_RESULT = JSON.stringify({
	content: [
		{
			type: "text",
			text: JSON.stringify({ items: [{ number: 1030, labels: [{ name: "sandbox" }] }] }),
		},
	],
});

const specs: Array<[string, UnkernelDistroSpec]> = [
	["alpine", { kind: "named", name: "alpine", offlineFallback: false }],
	["debian", { kind: "named", name: "debian", offlineFallback: false }],
	["builtin", { kind: "builtin" }],
];

for (const [label, distro] of specs) {
	test(
		`${label}: jq runs in a fresh jailed guest (#1030)`,
		{ skip: !live || !support.supported, timeout: 600_000 },
		async () => {
			const clusterFs = createClusterFs({ hostName: "test", syncEnabled: false });
			await clusterFs.writeFile("/tmp/mcp.json", MCP_RESULT);
			const executor = createUnkernelExecutor({ clusterFs, distro, network: "deny" });
			try {
				const version = await executor.exec("jq --version", {
					signal: AbortSignal.timeout(300_000),
				});
				expect(version.exitCode, version.stderr).toBe(0);
				expect(version.stdout.trim()).toBe("jq-1.8.1");
				if (label !== "builtin") expect(executor.activeDistro?.name).toBe(label);

				const scalar = await executor.exec("printf %s 42 | jq -e .");
				expect(scalar.exitCode, scalar.stderr).toBe(0);
				expect(scalar.stdout.trim()).toBe("42");

				const nested = await executor.exec(
					"jq -r '.content[0].text | fromjson | .items[] | \"\\(.number) \\(.labels[0].name)\"' /tmp/mcp.json",
				);
				expect(nested.exitCode, nested.stderr).toBe(0);
				expect(nested.stdout.trim()).toBe("1030 sandbox");

				const ro = await executor.exec("rm -f /run/bound/bin/jq");
				expect(ro.exitCode).not.toBe(0);

				// The licence notices travel with the binary, readable in the guest.
				const notices = await executor.exec(
					"ls /run/bound/bin/LICENSES/jq && grep -c 'Stephen Dolan' /run/bound/bin/LICENSES/jq/COPYING",
				);
				expect(notices.exitCode, notices.stderr).toBe(0);
				expect(notices.stdout.split(/\s+/).filter(Boolean)).toEqual([
					"COPYING",
					"README",
					"musl-COPYRIGHT",
					"oniguruma-COPYING",
					"zig-LICENSE",
					"1",
				]);

				// BMS MCP servers start through spawn(): same baseline on the same PATH.
				const proc = (await executor.spawn("jq", ["-n", "1+1"])) as unknown as {
					stdout: ReadableStream<Uint8Array>;
					ended: Promise<unknown>;
				};
				const spawned = await new Response(proc.stdout).text();
				await proc.ended;
				expect(spawned.trim()).toBe("2");
				expect(executor.bootCount).toBe(1);
			} finally {
				await executor.dispose();
			}
		},
	);
}

// The executor's PATHs are unkernel's own default PATH, every entry in its
// order (minus the kw first-call shims on images), then the baseline.
for (const [label, distro] of specs) {
	test(
		`${label}: the executor PATH keeps unkernel's default PATH and order (#1030)`,
		{ skip: !live || !support.supported, timeout: 600_000 },
		async () => {
			const resolved = await resolveUnkernelDistro(distro, {
				fetchDistro: async () => (await import("unkernel/node")).fetchDistro,
			} as never);
			const image = resolved?.path;
			const kernel = await createKernel({
				kernel: loadUnkernelKernel(),
				...(image ? { distro: image } : {}),
				memoryMiB: 256,
				cpus: 1,
				jit: false,
				worker: true,
				log: () => {},
			} as never);
			try {
				const k = kernel as unknown as {
					exec(c: string, a: string[], o: object): Promise<{ stdout: string }>;
				};
				const r = await k.exec("sh", ["-c", 'printf %s "$PATH"'], {
					cwd: "/",
					...(image ? { user: "root" } : {}),
				});
				const defaults = r.stdout.trim();
				const expected = image
					? `${defaults
							.split(":")
							.filter((d) => d !== "/usr/lib/kw/bin")
							.join(":")}:${GUEST_TOOLS_DIR}`
					: `${defaults}:${GUEST_TOOLS_DIR}`;
				expect(image ? UNKERNEL_GUEST_PATH : UNKERNEL_BUILTIN_PATH).toBe(expected);
			} finally {
				(kernel as unknown as { stop(): void }).stop();
			}
		},
	);
}
