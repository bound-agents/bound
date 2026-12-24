import { expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { createClusterFs } from "../cluster-fs";
import { resolveUnkernelDistro } from "../unkernel/distro";
import { checkUnkernelSupport } from "../unkernel/executor";
import { createUnkernelPtySession, type UnkernelPtySession } from "../unkernel/pty-session";

// BOUND_LIVE_SANDBOX_NET=1 bun test packages/sandbox/src/__tests__/unkernel-terminal-runtime-persistence.integration.test.ts
// Only the test host downloads fixtures. All terminal guests boot offline.
const live = process.env.BOUND_LIVE_SANDBOX_NET === "1";
const support = checkUnkernelSupport();
const version = "1.3.5";
const archiveUrl = `https://registry.npmjs.org/@oven/bun-linux-aarch64-musl/-/bun-linux-aarch64-musl-${version}.tgz`;
const archiveSha512 =
	"HKBeUlJdNduRkzJKZ5DXM+pPqntfC50/Hu2X65jVX0Y7hu/6IC8RaUTqpr8FtCZqqmc9wDK0OTL+Mbi9UQIKYQ==";
const apkBase = "https://dl-cdn.alpinelinux.org/alpine/v3.22/main/aarch64";
const libgcc = "libgcc-14.2.0-r6.apk";
const libstdcxx = "libstdc++-14.2.0-r6.apk";
const offline = 'test "$(ls /sys/class/net)" = lo';
const runtime = "/usr/local/bin/bun";

async function download(url: string): Promise<Uint8Array> {
	const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
	if (!response.ok) throw new Error(`Fixture download failed: ${url} (HTTP ${response.status})`);
	return new Uint8Array(await response.arrayBuffer());
}

function driveTerminal(session: UnkernelPtySession) {
	const reader = session.output.getReader();
	const decoder = new TextDecoder();
	let pending = "";
	let sequence = 0;

	async function run(command: string): Promise<{ output: string; exitCode: number }> {
		const marker = `BOUND_PTY_${++sequence}`;
		// The shell may echo the command, but only printf emits the complete status line.
		const status = new RegExp(`(?:^|\\n)${marker}:(\\d+)\\r?\\n`);
		const done = async () => {
			await session.write(`(${command}); printf '\\n${marker}:%s\\n' "$?"\n`);
			while (true) {
				const match = status.exec(pending);
				if (match) {
					const output = pending.slice(0, match.index).replaceAll("\r", "");
					pending = pending.slice(match.index + match[0].length);
					return { output, exitCode: Number(match[1]) };
				}
				const chunk = await reader.read();
				if (chunk.done) throw new Error(`Terminal exited running ${command}: ${pending}`);
				pending += decoder.decode(chunk.value, { stream: true });
			}
		};
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				done(),
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new Error(`Terminal timed out running ${command}: ${pending}`)),
						120_000,
					);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}

	return {
		session,
		run,
		async check(command: string, expectedLine?: string) {
			const { output, exitCode } = await run(command);
			expect(exitCode, `${command}\n${output}`).toBe(0);
			if (expectedLine !== undefined) expect(output.split("\n")).toContain(expectedLine);
		},
		async close() {
			await session.close();
			await reader.cancel().catch(() => {});
		},
	};
}

test(
	"an offline web terminal keeps a staged Bun install; a concurrent terminal uses a disposable overlay (#828)",
	{ skip: !live || !support.supported, timeout: 900_000 },
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "unkernel-terminal-runtime-"));
		const terminals = new Set<ReturnType<typeof driveTerminal>>();
		try {
			const distro = await resolveUnkernelDistro(
				{ kind: "named", name: "alpine", cacheDir: join(dir, "distro") },
				{
					fetchDistro: async () => (await import("unkernel/node")).fetchDistro,
					signal: AbortSignal.timeout(120_000),
				},
			);
			if (!distro) throw new Error("Expected a downloaded Alpine image");
			const [archive, gcc, stdcxx] = await Promise.all([
				download(archiveUrl),
				download(`${apkBase}/${libgcc}`),
				download(`${apkBase}/${libstdcxx}`),
			]);
			expect(new Bun.CryptoHasher("sha512").update(archive).digest("base64")).toBe(archiveSha512);
			const clusterFs = createClusterFs({ hostName: "test", syncEnabled: false });
			// Stage the local archive on the workspace mount, as an operator could do
			// by placing an artifact in the shared workspace before opening the tab.
			await clusterFs.writeFile("/home/user/bun.tgz", archive);
			await clusterFs.writeFile(`/home/user/${libgcc}`, gcc);
			await clusterFs.writeFile(`/home/user/${libstdcxx}`, stdcxx);
			const distroPath = distro.path;
			const dataDisk = { path: join(dir, "terminal.kwdata") };
			async function open() {
				const terminal = driveTerminal(
					await createUnkernelPtySession({ clusterFs, distroPath, dataDisk }),
				);
				terminals.add(terminal);
				return terminal;
			}
			async function close(terminal: ReturnType<typeof driveTerminal>) {
				await terminal.close();
				terminals.delete(terminal);
			}

			const first = await open();
			expect(first.session.dataDisk?.path).toBe(dataDisk.path);
			await first.check(`${offline} && test ! -e ${runtime} && test -x /usr/lib/kw/bin/bun`);
			const shim = await first.run("/usr/lib/kw/bin/bun --version");
			expect(shim.exitCode, shim.output).toBe(127);
			expect(shim.output).toContain("installing it needs a network");
			console.info(`Offline Bun shim exited ${shim.exitCode}:\n${shim.output}`);
			await first.check(`apk --no-network add ./${libgcc} ./${libstdcxx}`);
			await first.check(
				`mkdir -p /usr/local/bin && tar -xOzf bun.tgz package/bin/bun > ${runtime} && chmod +x ${runtime} && ${runtime} --version`,
				version,
			);

			const second = await open();
			expect(second.session.dataDisk).toBeNull();
			await second.check(
				`${offline} && test ! -e ${runtime} && mkdir -p /usr/local/bin && printf '%s\\n' disposable > ${runtime} && cat ${runtime}`,
				"disposable",
			);
			await first.check(`${runtime} --version`, version);
			await close(second);
			await close(first);

			await clusterFs.rm("/home/user/bun.tgz");
			await clusterFs.rm(`/home/user/${libgcc}`);
			await clusterFs.rm(`/home/user/${libstdcxx}`);
			const reopened = await open();
			expect(reopened.session.dataDisk?.path).toBe(dataDisk.path);
			expect(reopened.session.dataDisk?.created).toBe(false);
			await reopened.check(
				`${offline} && test ! -e bun.tgz && test ! -e ${libgcc} && test ! -e ${libstdcxx} && ${runtime} --version`,
				version,
			);
			await reopened.check(`NO_COLOR=1 ${runtime} -e 'console.log(6 * 7)'`, "42");
		} finally {
			try {
				await Promise.all([...terminals].map((terminal) => terminal.close()));
			} finally {
				cleanupTmpDirSync(dir);
			}
		}
	},
);
