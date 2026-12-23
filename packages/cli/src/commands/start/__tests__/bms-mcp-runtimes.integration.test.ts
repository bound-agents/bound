import { expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkUnkernelSupport, createClusterFs, createUnkernelExecutor } from "@bound/sandbox";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { createBmsMcpHost } from "../bms-mcp-host";

// #817 acceptance: a booth-style BMS MCP server (`bun server.js`, network
// deny) boots from its installed state with no runtime download. The first
// spawn installs bun once under the host policy; a fresh host over the same
// data disk then spawns with every VM jailed.
// Run with BOUND_LIVE_SANDBOX_NET=1 bun test packages/cli/src/commands/start/__tests__/bms-mcp-runtimes.integration.test.ts
const live = process.env.BOUND_LIVE_SANDBOX_NET === "1";

test(
	"a bun MCP server boots offline from its installed runtime (#817)",
	{ skip: !live || !checkUnkernelSupport().supported, timeout: 900_000 },
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "bms-runtime-"));
		const clusterFs = createClusterFs({ hostName: "test", syncEnabled: false });
		await clusterFs.writeFile(
			"/home/user/mcp-servers/booth/server.js",
			"process.stdout.write(`ready ${Bun.version}\\n`);\n",
		);
		const booth = {
			name: "booth",
			transport: "bms" as const,
			command: "bun",
			args: ["server.js"],
			cwd: "/home/user/mcp-servers/booth",
		};
		const read = async (spawn: () => Promise<unknown>) => {
			const proc = (await spawn()) as {
				stdout: ReadableStream<Uint8Array>;
				ended: Promise<unknown>;
			};
			const text = await new Response(proc.stdout).text();
			await proc.ended;
			return text;
		};
		const logger = { warn() {}, info() {}, debug() {} };
		const distro = { kind: "named", name: "alpine" } as const;
		try {
			const first = createBmsMcpHost({ clusterFs, logger, distro, dataDiskDir: dir });
			expect(await read(first.spawnerFor(booth))).toMatch(/^ready \d+\.\d+\.\d+/);
			await first.dispose();

			// Every boot jailed: an install attempt would fail with "needs a network".
			const policies: string[] = [];
			const second = createBmsMcpHost({
				clusterFs,
				logger,
				distro,
				dataDiskDir: dir,
				networkPolicy: () => "deny",
				createExecutor: (options) => {
					policies.push(String(options.network));
					return createUnkernelExecutor(options);
				},
			});
			expect(await read(second.spawnerFor(booth))).toMatch(/^ready \d+\.\d+\.\d+/);
			expect(policies).toEqual(["deny"]);
			await second.dispose();
		} finally {
			cleanupTmpDirSync(dir);
		}
	},
);
